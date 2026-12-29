import { samePublicEvent } from "../nostr/public-order-verifier.js";
import { PendingPublications } from "./pending-publications.js";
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
  /** Call beforeSend immediately before each write if dispatch is deferred. */
  publish(event: NostrEvent, beforeSend?: () => void): Promise<RelayReceipt[]>;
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

interface ValidatedProjection {
  event: NostrEvent;
  record: OrderRecord;
}

const verifySignature = (event: NostrEvent): boolean => verifyEvent(event);

function newest(a: ValidatedProjection, b: ValidatedProjection): ValidatedProjection {
  if (a === b) return a;
  const left = BigInt(a.record.state.revision);
  const right = BigInt(b.record.state.revision);
  if (left !== right) return left > right ? a : b;
  if (a.event.created_at !== b.event.created_at) return a.event.created_at > b.event.created_at ? a : b;
  return a.event.id.localeCompare(b.event.id) <= 0 ? a : b;
}

/** Reserve a maximum-size event per slot so newer cancellation heads always fit. */
export const ORDER_HEAD_RETENTION = Object.freeze({
  records: Math.floor(RESOURCE_LIMITS.queryBytes / RESOURCE_LIMITS.eventBytes),
  bytes: RESOURCE_LIMITS.queryBytes
});

export class NostrOrderService {
  private readonly pending = new PendingPublications();
  private readonly knownHeads = new Map<string, ValidatedProjection & { retireAt: number; bytes: number }>();
  private knownHeadBytes = 0;
  private cacheNow = 0;

  async rememberProjection(event: NostrEvent): Promise<void> {
    eventBytes(event);
    const snapshot = structuredClone(event);
    const record = await parseProjectionEvent(snapshot, this.verify);
    this.rememberValidatedProjection(snapshot, record);
  }

  private rememberValidatedProjection(event: NostrEvent, record: OrderRecord): void {
    this.pending.observe(event, record);
    const previous = this.knownHeads.get(record.address);
    const retireAt = Math.max(previous?.retireAt ?? 0, record.state.expires_at);
    if (retireAt <= this.cacheNow) return;
    if (previous && (previous.event === event || newest(previous, { event, record }) === previous)) {
      previous.retireAt = retireAt;
      return;
    }
    const bytes = eventBytes(event);
    if ((!previous && this.knownHeads.size >= ORDER_HEAD_RETENTION.records) ||
      this.knownHeadBytes - (previous?.bytes ?? 0) + bytes > ORDER_HEAD_RETENTION.bytes) {
      throw new ResourceLimitError();
    }
    this.knownHeadBytes += bytes - (previous?.bytes ?? 0);
    this.knownHeads.set(record.address, { ...structuredClone({ event, record }), retireAt, bytes });
  }

  private rememberActionHead(event: NostrEvent, record: OrderRecord): void {
    // A full public book must not interrupt recovery or prevent persisting
    // relay receipts. Existing addresses always have room for a replacement.
    if (this.knownHeads.has(record.address) || this.knownHeads.size < ORDER_HEAD_RETENTION.records) {
      this.rememberValidatedProjection(event, record);
    } else this.pending.observe(event, record);
  }

  private async parseProjections(
    events: NostrEvent[], retained?: Map<string, ValidatedProjection>
  ): Promise<Array<ValidatedProjection | null>> {
    const parsed: Array<ValidatedProjection | null> = [];
    if (!Array.isArray(events) || events.length > RESOURCE_LIMITS.queryEvents) throw new ResourceLimitError();
    const budget = new EventCollectionBudget(RESOURCE_LIMITS.queryEvents, RESOURCE_LIMITS.queryBytes, false);
    // Gate a custom relay's whole result before cloning or signature work.
    for (const event of events) budget.add(event);
    // Bound crypto work from untrusted relay snapshots; retain input order for ties.
    for (let offset = 0; offset < events.length; offset += 32) {
      parsed.push(...await Promise.all(events.slice(offset, offset + 32).map(async event => {
        try {
          const known = retained?.get(event.id);
          if (known && samePublicEvent(known.event, event)) return known;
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
    verify: (event: NostrEvent) => boolean = verifySignature,
    private readonly inboxRelays: readonly string[] = []
  ) {
    // A policy callback cannot retain or mutate the object we will use.
    this.verify = verify === verifySignature ? verify : event => verify(structuredClone(event)) === true;
  }

  private readonly verify: (event: NostrEvent) => boolean;

  // A custom verifier can change policy between reads. Check the winner after
  // reconciliation so rejecting a retained cancellation cannot revive a stale order.
  private acceptsPolicy(event: NostrEvent): boolean {
    if (this.verify === verifySignature) return true;
    try {
      return this.verify(event);
    } catch {
      return false;
    }
  }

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
    eventBytes(previous);
    previous = structuredClone(previous);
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

  async publishNextStage(entry: OrderOutboxEntry): Promise<OrderOutboxEntry> {
    // Detach before the first await, including any SDK verification flag.
    eventBytes(entry.publication.projection);
    entry = structuredClone(entry);
    const attempt = this.pending.begin(entry);
    try {
      const projection = await this.validateOutboxEntry(entry);
      if (entry.status === "acknowledged" || entry.status === "committed") {
        this.rememberActionHead(entry.publication.projection, projection);
        return entry;
      }
      // currentProjection observes the selected head before returning.
      await this.currentProjection(projection.address);
      const beforeSend = () => {
        if (!this.acceptsPolicy(entry.publication.projection)) throw new Error("Publication rejected by verifier");
        attempt.assertCurrent();
      };
      const event = structuredClone(entry.publication.projection);
      beforeSend();
      const receipts = await this.relays.publish(event, beforeSend);
      assertUniqueReceipts(receipts);
      entry.publication.receipts = mergeReceipts(entry.publication.receipts, receipts);
      if (accepted(entry.publication.receipts)) {
        entry.status = "acknowledged";
        this.rememberActionHead(entry.publication.projection, projection);
      }
      return entry;
    } finally {
      attempt.finish();
    }
  }

  private async currentProjection(
    address: string
  ): Promise<{ event: NostrEvent; record: OrderRecord } | undefined> {
    const candidates = await this.parseProjections(await this.relays.queryOrder(address));
    let current: ValidatedProjection | undefined = this.knownHeads.get(address);
    for (const candidate of candidates) {
      if (candidate?.record.address !== address) continue;
      current = current ? newest(current, candidate) : candidate;
    }
    // Publication treats absence as permission to proceed. Fail closed here.
    if (current) {
      if (!this.acceptsPolicy(current.event)) throw new Error("Order projection rejected by verifier");
      // Even a failed stale-order check has observed a newer head.
      this.rememberActionHead(current.event, current.record);
    }
    return current;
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
    const events = await this.relays.queryProjections(selectedMarket, 0);
    const retained = new Map(Array.from(this.knownHeads.values(), head => [head.event.id, head]));
    const parsed = await this.parseProjections(events, retained);
    const byAddress = new Map<string, ValidatedProjection>();
    let rejected = 0;
    // Include retained cancellations even when the relay omits them or returns an older event.
    for (const candidate of [...parsed, ...this.knownHeads.values()]) {
      if (!candidate) { rejected++; continue; }
      const address = candidate.record.address;
      const previous = byAddress.get(address);
      if (previous) rejected++;
      byAddress.set(address, previous ? newest(previous, candidate) : candidate);
    }
    const records: OrderRecord[] = [];
    for (const candidate of byAddress.values()) {
      if (!this.acceptsPolicy(candidate.event)) { rejected++; continue; }
      const { event, record } = candidate;
      this.rememberValidatedProjection(event, record);
      // Detach the public row without serializing every retained event again.
      const state = record.state;
      records.push({
        ...record,
        ...(record.inboxRelays ? { inboxRelays: [...record.inboxRelays] } : {}),
        state: {
          ...state,
          offered: { ...state.offered },
          requested: { ...state.requested, acceptable_mints: [...state.requested.acceptable_mints] },
          reservation: state.reservation && { ...state.reservation }
        }
      });
    }
    return {
      book: await buildOrderBook(records, market, this.cacheNow),
      rejected
    };
  }
}

export function projectionAddress(pubkey: string, state: OrderState): string {
  return orderAddress(pubkey, state.order_id);
}
