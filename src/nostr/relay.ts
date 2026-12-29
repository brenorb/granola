import { publicRelayFailure } from "../core/public-error.js";
import type { Filter } from "nostr-tools/filter";
import { BoundedRelayPool } from "./bounded-pool.js";
import { withDeadline } from "../core/deadline.js";
import { EventCollectionBudget, withinEventBudget } from "./event-budget.js";
import { RESOURCE_LIMITS, ResourceLimitError, boundedUrlText } from "../core/resource-limits.js";

import type { NostrEvent } from "../order/events.js";

export const LOCAL_MESH_RELAY = "ws://localhost:4870";
export const PUBLIC_RELAYS = [
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://offchain.pub",
  LOCAL_MESH_RELAY
] as const;

export interface RelayReceipt {
  relay: string;
  ok: boolean;
  message: string;
}

export interface RelayReadback {
  relay: string;
  found: boolean;
}

export interface RelayPoolPort {
  ensureRelay(
    url: string,
    options?: { connectionTimeout?: number }
  ): Promise<{ publish(event: NostrEvent): Promise<string> }>;
  querySync(
    relays: string[],
    filter: Record<string, unknown>,
    options: { maxWait: number }
  ): Promise<NostrEvent[]>;
  destroy(): void;
}

interface RelayClientOptions {
  relays?: readonly string[];
  pool?: RelayPoolPort;
  maxWait?: number;
}

function relayError(error: unknown): string {
  return publicRelayFailure(error);
}

function uniqueEvents(events: NostrEvent[]): NostrEvent[] {
  if (events.length > RESOURCE_LIMITS.queryEvents * 4) throw new ResourceLimitError();
  const byId = new Map<string, NostrEvent>();
  const budget = new EventCollectionBudget();
  for (const event of events) if (withinEventBudget(event) && budget.add(event)) byId.set(event.id, event);
  return [...byId.values()];
}

export function normalizePublicRelay(value: string): string {
  boundedUrlText(value);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Nostr relay must be a valid URL");
  }
  const localMeshRelay =
    url.protocol === "ws:" &&
    url.hostname === "localhost" &&
    url.port === "4870";
  if (url.protocol !== "wss:" && !localMeshRelay) {
    throw new Error("Nostr relays must use wss://, except ws://localhost:4870");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (localMeshRelay && url.pathname !== "/")
  ) {
    throw new Error("Nostr relay must be credential-free and have no query or fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  return boundedUrlText(url.toString().replace(/\/$/, ""));
}

function validateRelays(relays: readonly string[]): string[] {
  if (relays.length === 0) throw new Error("At least one Nostr relay is required");
  if (relays.length > 8) throw new ResourceLimitError();
  const normalized = relays.map(normalizePublicRelay);
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("Nostr relay URLs must be unique");
  }
  return normalized;
}

const ORDER_ADDRESS = /^30078:[0-9a-f]{64}:granola:order:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class RelayClient {
  readonly relays: string[];
  private readonly pool: RelayPoolPort;
  private readonly maxWait: number;

  constructor(options: RelayClientOptions = {}) {
    this.relays = validateRelays(options.relays ?? PUBLIC_RELAYS);
    this.pool = options.pool ?? new BoundedRelayPool();
    this.maxWait = options.maxWait ?? 5_000;
  }

  async publish(event: NostrEvent, beforeSend?: () => void): Promise<RelayReceipt[]> {
    return Promise.all(this.relays.map(async (relay): Promise<RelayReceipt> => {
      try {
        await withDeadline(async signal => {
          const connection = await this.pool.ensureRelay(relay, { connectionTimeout: this.maxWait });
          signal.throwIfAborted();
          beforeSend?.();
          return connection.publish(event);
        }, this.maxWait, "Relay publication timed out");
        return { relay, ok: true, message: "Relay acknowledged event" };
      } catch (error) {
        return { relay, ok: false, message: relayError(error) };
      }
    }));
  }

  async queryProjections(market: string, since: number): Promise<NostrEvent[]> {
    if (!/^[0-9a-f]{64}$/.test(market)) throw new Error("Market ID must be lowercase hex");
    if (!Number.isSafeInteger(since) || since < 0) throw new Error("Query start must be a Unix timestamp");
    const filter: Filter = {
      kinds: [30078],
      "#t": ["granola-order"],
      "#m": [market],
      since,
      limit: 500
    };
    const events = await this.pool.querySync(
      this.relays,
      filter as Record<string, unknown>,
      { maxWait: this.maxWait }
    );
    return uniqueEvents(events);
  }

  async queryOrder(address: string): Promise<NostrEvent[]> {
    if (!ORDER_ADDRESS.test(address)) {
      throw new Error("Order query requires a canonical order address");
    }
    const [, author, ...dParts] = address.split(":");
    const dTag = dParts.join(":");
    const filter: Filter = {
      kinds: [30078],
      authors: [author!],
      "#d": [dTag!],
      limit: 10
    };
    const events = await this.pool.querySync(
      this.relays,
      filter as Record<string, unknown>,
      { maxWait: this.maxWait }
    );
    return uniqueEvents(events);
  }

  async readback(event: Pick<NostrEvent, "id" | "pubkey" | "kind">): Promise<RelayReadback[]> {
    const filter: Filter = {
      ids: [event.id],
      authors: [event.pubkey],
      kinds: [event.kind],
      limit: 1
    };
    return Promise.all(this.relays.map(async (relay): Promise<RelayReadback> => {
      try {
        const events = uniqueEvents(await this.pool.querySync(
          [relay],
          filter as Record<string, unknown>,
          { maxWait: this.maxWait }
        ));
        return { relay, found: events.some((candidate) => candidate.id === event.id) };
      } catch {
        return { relay, found: false };
      }
    }));
  }

  dispose(): void {
    this.pool.destroy();
  }
}
