import { verifyEvent } from "nostr-tools/pure";

import type { RelayReceipt } from "../nostr/relay.js";
import { canonicalJson } from "../core/canonical-json.js";
import { RESOURCE_LIMITS, ResourceLimitError } from "../core/resource-limits.js";
import { EventCollectionBudget, eventBytes } from "../nostr/event-budget.js";
import type { OrderOutboxEntry } from "../storage/order-outbox.js";
import {
  createProjectionTemplate,
  orderAddress,
  parseProjectionEvent,
  type NostrEvent,
  type UnsignedNostrEvent
} from "./events.js";
import {
  buildOrderBook,
  fillOrder,
  marketId,
  reserveOrder,
  isSupportedOrderTimestamp,
  type ExactMarket,
  type OrderBook,
  type OrderRecord,
  type OrderState
} from "./model.js";

export type SuccessorOperation = "reserve" | "release" | "fill" | "cancel" | "expire";

export interface OrderSigner {
  publicKey(orderId: string): Promise<string>;
  sign(template: UnsignedNostrEvent, orderId: string): Promise<NostrEvent>;
}

export interface OrderRelayPort {
  publish(event: NostrEvent): Promise<RelayReceipt[]>;
  queryProjections(market: string, since: number): Promise<NostrEvent[]>;
  queryOrder(address: string): Promise<NostrEvent[]>;
}

export interface StagedOrderPublication {
  schema: "granola/order-publication/v1";
  state: OrderState;
  projection: NostrEvent;
  receipts: RelayReceipt[];
}

export interface LoadedOrderBook {
  book: OrderBook;
  rejected: number;
}

export interface PublishedOrderProjection {
  eventId: string;
  revision: string;
  projection: NostrEvent;
  record: OrderRecord;
}

function assertMaker(event: NostrEvent, expected: string): void {
  if (event.pubkey !== expected) {
    throw new Error("Signer returned the wrong maker public key");
  }
}

function sameState(left: OrderState, right: OrderState): boolean {
  return canonicalJson(left, { omitUndefinedObjectProperties: true }) ===
    canonicalJson(right, { omitUndefinedObjectProperties: true });
}

function accepted(receipts: RelayReceipt[]): boolean {
  return new Set(
    receipts.filter((receipt) => receipt.ok).map((receipt) => receipt.relay)
  ).size >= 1;
}

function assertUniqueReceipts(receipts: RelayReceipt[]): void {
  const relays = receipts.map((receipt) => receipt.relay);
  if (new Set(relays).size !== relays.length) {
    throw new Error("Relay publication returned duplicate receipt URLs");
  }
}

function mergeReceipts(previous: RelayReceipt[], current: RelayReceipt[]): RelayReceipt[] {
  const byRelay = new Map(previous.map((receipt) => [receipt.relay, receipt]));
  for (const receipt of current) {
    const existing = byRelay.get(receipt.relay);
    if (!existing?.ok || receipt.ok) byRelay.set(receipt.relay, receipt);
  }
  return [...byRelay.values()];
}

function assertStaticTerms(previous: OrderState, next: OrderState): void {
  const mutable = new Set([
    "revision",
    "remaining_amount",
    "reserved_amount",
    "status",
    "reservation"
  ]);
  const stablePrevious = Object.fromEntries(
    Object.entries(previous).filter(([key]) => !mutable.has(key))
  );
  const stableNext = Object.fromEntries(
    Object.entries(next).filter(([key]) => !mutable.has(key))
  );
  if (
    canonicalJson(stablePrevious, { omitUndefinedObjectProperties: true }) !==
    canonicalJson(stableNext, { omitUndefinedObjectProperties: true })
  ) {
    throw new Error("Order projection changed immutable terms");
  }
}

function assertSuccessorState(
  previous: OrderState,
  operation: SuccessorOperation,
  next: OrderState,
  createdAt: number
): void {
  if (next.order_id !== previous.order_id) throw new Error("Successor order ID changed");
  if (BigInt(next.revision) !== BigInt(previous.revision) + 1n) {
    throw new Error("Successor revision is not monotonic");
  }
  assertStaticTerms(previous, next);
  let expected: OrderState | undefined;
  if (operation === "reserve") {
    const reservation = next.reservation;
    if (!reservation) throw new Error("Reserved projection is missing reservation state");
    expected = reserveOrder(previous, {
      reservationId: reservation.id,
      amount: reservation.amount,
      acceptedAt: reservation.accepted_at,
      expiresAt: reservation.expires_at,
      proposalEventId: reservation.proposal_event_id,
      takerCommitment: reservation.taker_commitment
    });
  } else if (operation === "fill") {
    const reservation = previous.reservation;
    if (!reservation) throw new Error("Fill requires a reserved projection");
    expected = fillOrder(previous, {
      reservationId: reservation.id,
      amount: reservation.amount
    });
  } else if (operation === "release") {
    const reservation = previous.reservation;
    if (!reservation) throw new Error("Release requires a reserved projection");
    if (
      next.reservation !== null ||
      next.reserved_amount !== "0" ||
      next.remaining_amount !== previous.remaining_amount ||
      !["open", "partially_filled"].includes(next.status)
    ) {
      throw new Error("Release projection is invalid");
    }
  } else if (operation === "cancel") {
    if (next.status !== "canceled" || next.reservation !== null) {
      throw new Error("Canceled projection is invalid");
    }
  } else if (operation === "expire") {
    if (createdAt < previous.expires_at || next.status !== "expired") {
      throw new Error("Expired projection is invalid");
    }
  }
  if (expected && !sameState(expected, next)) {
    throw new Error(`Invalid ${operation} order projection`);
  }
}

function replaceableOrder(events: NostrEvent[]): NostrEvent | undefined {
  // Callers pass validated projections; revision orders the book, timestamp breaks ties.
  return [...events].sort((left, right) => {
    const a = BigInt(JSON.parse(left.content).revision);
    const b = BigInt(JSON.parse(right.content).revision);
    return a === b ? right.created_at - left.created_at || left.id.localeCompare(right.id) : a > b ? -1 : 1;
  })[0];
}

/** Reserve a maximum-size event per slot so newer cancellation heads always fit. */
export const ORDER_HEAD_RETENTION = Object.freeze({
  records: Math.floor(RESOURCE_LIMITS.queryBytes / RESOURCE_LIMITS.eventBytes),
  bytes: RESOURCE_LIMITS.queryBytes
});

export class NostrOrderService {
  private readonly knownHeads = new Map<string, { event: NostrEvent; retireAt: number; bytes: number }>();
  private knownHeadBytes = 0;
  private cacheNow = 0;

  async rememberProjection(event: NostrEvent): Promise<void> {
    eventBytes(event);
    const snapshot = structuredClone(event);
    const record = await parseProjectionEvent(snapshot, this.verify);
    this.rememberValidatedProjection(snapshot, record);
  }

  private rememberValidatedProjection(event: NostrEvent, record: OrderRecord): void {
    const previous = this.knownHeads.get(record.address);
    const retireAt = Math.max(previous?.retireAt ?? 0, record.state.expires_at);
    if (retireAt <= this.cacheNow) return;
    const selected = replaceableOrder(previous ? [previous.event, event] : [event])!;
    const bytes = eventBytes(selected);
    if ((!previous && this.knownHeads.size >= ORDER_HEAD_RETENTION.records) ||
      this.knownHeadBytes - (previous?.bytes ?? 0) + bytes > ORDER_HEAD_RETENTION.bytes) {
      throw new ResourceLimitError();
    }
    this.knownHeadBytes += bytes - (previous?.bytes ?? 0);
    this.knownHeads.set(record.address, { event: structuredClone(selected), retireAt, bytes });
  }

  private async parseProjections(events: NostrEvent[], retained = false): Promise<Array<{
    event: NostrEvent;
    record: OrderRecord;
  } | null>> {
    const parsed: Array<{ event: NostrEvent; record: OrderRecord } | null> = [];
    const maxEvents = RESOURCE_LIMITS.queryEvents * (retained ? 2 : 1);
    if (!Array.isArray(events) || events.length > maxEvents) throw new ResourceLimitError();
    const budget = new EventCollectionBudget(maxEvents, RESOURCE_LIMITS.queryBytes * (retained ? 2 : 1), false);
    // Gate a custom relay's whole result before cloning or signature work.
    for (const event of events) budget.add(event);
    // Bound crypto work from untrusted relay snapshots; retain input order for ties.
    for (let offset = 0; offset < events.length; offset += 32) {
      parsed.push(...await Promise.all(events.slice(offset, offset + 32).map(async event => {
        try {
          const snapshot = structuredClone(event);
          return { event: snapshot, record: await parseProjectionEvent(snapshot, this.verify) };
        } catch {
          return null;
        }
      })));
    }
    return parsed;
  }

  constructor(
    private readonly signer: OrderSigner,
    private readonly relays: OrderRelayPort,
    private readonly verify: (event: NostrEvent) => boolean =
      (event) => verifyEvent(event),
    private readonly inboxRelays: readonly string[] = []
  ) {}

  async stage(state: OrderState): Promise<StagedOrderPublication> {
    const maker = await this.signer.publicKey(state.order_id);
    const projection = await this.signer.sign(
      await createProjectionTemplate(state, maker, state.created_at, this.inboxRelays),
      state.order_id
    );
    assertMaker(projection, maker);
    return {
      schema: "granola/order-publication/v1",
      state: structuredClone(state),
      projection,
      receipts: []
    };
  }

  async stageSuccessor(
    state: OrderState,
    operation: SuccessorOperation,
    previous: NostrEvent,
    createdAt: number
  ): Promise<StagedOrderPublication> {
    const maker = await this.signer.publicKey(state.order_id);
    const previousRecord = await parseProjectionEvent(previous, this.verify);
    if (previousRecord.makerPubkey !== maker) {
      throw new Error("Previous projection belongs to another maker");
    }
    if (createdAt <= previous.created_at) {
      throw new Error("Successor projection timestamp must advance");
    }
    assertSuccessorState(previousRecord.state, operation, state, createdAt);
    const projection = await this.signer.sign(
      await createProjectionTemplate(state, maker, createdAt, previousRecord.inboxRelays ?? this.inboxRelays),
      state.order_id
    );
    assertMaker(projection, maker);
    return {
      schema: "granola/order-publication/v1",
      state: structuredClone(state),
      projection,
      receipts: []
    };
  }

  private async validateOutboxEntry(entry: OrderOutboxEntry): Promise<OrderRecord> {
    const projection = await parseProjectionEvent(
      entry.publication.projection,
      this.verify
    );
    if (
      entry.schema !== "granola/order-outbox/v3" ||
      entry.publication.schema !== "granola/order-publication/v1" ||
      projection.address !== entry.intent.address ||
      projection.eventId !== entry.publication.projection.id ||
      projection.state.order_id !== entry.intent.orderId ||
      entry.publication.projection.created_at !== entry.intent.createdAt ||
      !sameState(projection.state, entry.intent.state) ||
      !sameState(entry.publication.state, entry.intent.state)
    ) {
      throw new Error("Durable order projection is inconsistent");
    }
    return projection;
  }

  private async assertPublishPosition(
    entry: OrderOutboxEntry,
    projection: OrderRecord
  ): Promise<void> {
    const current = await this.currentProjection(projection.address);
    if (current?.event.id === entry.publication.projection.id) return;
    // A projection is a complete snapshot. A durable successor may overtake an
    // unpublished reserve, but cannot overwrite a newer/equivocating public head.
    if (current && ((current.record.state.revision === entry.intent.expectedRevision &&
      current.event.id !== entry.intent.expectedProjectionId) ||
      BigInt(current.record.state.revision) >= BigInt(projection.state.revision) ||
      current.event.created_at >= entry.publication.projection.created_at)) {
      throw new Error("Staged order projection is stale");
    }
  }

  async publishNextStage(entry: OrderOutboxEntry): Promise<OrderOutboxEntry> {
    const projection = await this.validateOutboxEntry(entry);
    if (entry.status === "acknowledged" || entry.status === "committed") {
      return structuredClone(entry);
    }
    await this.assertPublishPosition(entry, projection);
    const receipts = await this.relays.publish(entry.publication.projection);
    assertUniqueReceipts(receipts);
    const publication = {
      ...structuredClone(entry.publication),
      receipts: mergeReceipts(entry.publication.receipts, receipts)
    };
    return {
      ...structuredClone(entry),
      status: accepted(publication.receipts) ? "acknowledged" : "staged",
      publication
    };
  }

  private async currentProjection(
    address: string
  ): Promise<{ event: NostrEvent; record: OrderRecord } | undefined> {
    const valid: Array<{ event: NostrEvent; record: OrderRecord }> = [];
    const known = this.knownHeads.get(address);
    const candidates = await this.parseProjections([
      ...this.boundedQuery(await this.relays.queryOrder(address)), ...(known ? [known.event] : [])
    ], true);
    for (const candidate of candidates) {
      if (candidate?.record.address === address) valid.push(candidate);
    }
    const current = replaceableOrder(valid.map(({ event }) => event));
    return current
      ? valid.find(({ event }) => event.id === current.id)
      : undefined;
  }

  async loadCurrentProjection(
    address: string,
    expectedProjectionId: string,
    expectedRevision: string
  ): Promise<NostrEvent> {
    const current = await this.currentProjection(address);
    if (
      !current ||
      current.event.id !== expectedProjectionId ||
      current.record.state.revision !== expectedRevision
    ) {
      throw new Error("Expected projection is not current");
    }
    return structuredClone(current.event);
  }

  async loadPublishedProjection(
    address: string,
    expectedProjectionId: string,
    expectedRevision: string
  ): Promise<PublishedOrderProjection> {
    const projection = await this.loadCurrentProjection(
      address,
      expectedProjectionId,
      expectedRevision
    );
    return {
      eventId: projection.id,
      revision: expectedRevision,
      projection,
      record: await parseProjectionEvent(projection, this.verify)
    };
  }

  async loadLatestPublishedProjection(
    address: string
  ): Promise<PublishedOrderProjection> {
    const current = await this.currentProjection(address);
    if (!current) throw new Error("Published order projection is unavailable");
    return {
      eventId: current.event.id,
      revision: current.record.state.revision,
      projection: structuredClone(current.event),
      record: structuredClone(current.record)
    };
  }

  async loadBook(market: ExactMarket, now: number): Promise<LoadedOrderBook> {
    if (!isSupportedOrderTimestamp(now)) throw new Error("Creation time must be a Unix timestamp");
    this.cacheNow = Math.max(this.cacheNow, now);
    for (const [address, head] of this.knownHeads) {
      if (head.retireAt > this.cacheNow) continue;
      this.knownHeads.delete(address); this.knownHeadBytes -= head.bytes;
    }
    const selectedMarket = await marketId(market);
    const events = [...this.boundedQuery(await this.relays.queryProjections(selectedMarket, 0)),
      ...Array.from(this.knownHeads.values(), head => head.event)];
    let rejected = 0;
    const byAddress = new Map<
      string,
      Array<{ event: NostrEvent; record: OrderRecord }>
    >();
    for (const candidate of await this.parseProjections(events, true)) {
      if (candidate) {
        const { event, record } = candidate;
        const candidates = byAddress.get(record.address) ?? [];
        candidates.push({ event, record });
        byAddress.set(record.address, candidates);
      } else {
        rejected += 1;
      }
    }

    const records: OrderRecord[] = [];
    for (const candidates of byAddress.values()) {
      const current = replaceableOrder(candidates.map(({ event }) => event));
      const selected = current
        ? candidates.find(({ event }) => event.id === current.id)
        : undefined;
      if (selected) {
        records.push(selected.record);
        this.rememberValidatedProjection(selected.event, selected.record);
      }
      rejected += Math.max(0, candidates.length - 1);
    }
    return {
      book: await buildOrderBook(records, market, this.cacheNow),
      rejected
    };
  }

  private boundedQuery(events: NostrEvent[]): NostrEvent[] {
    if (!Array.isArray(events) || events.length > RESOURCE_LIMITS.queryEvents) throw new ResourceLimitError();
    const budget = new EventCollectionBudget(RESOURCE_LIMITS.queryEvents, RESOURCE_LIMITS.queryBytes, false);
    for (const event of events) budget.add(event);
    return events;
  }
}

export function projectionAddress(pubkey: string, state: OrderState): string {
  return orderAddress(pubkey, state.order_id);
}
