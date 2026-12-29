import { publicOrderVerifier } from "./public-order-verifier.js";
import { AbstractSimplePool } from "nostr-tools/abstract-pool";
import { verifyEvent, type Event, type VerifiedEvent } from "nostr-tools/pure";
import { withDeadline } from "../core/deadline.js";
import { ResourceLimitError } from "../core/resource-limits.js";
import type { NostrEvent } from "../order/events.js";
import type { RelayPoolPort } from "./relay.js";
import { boundedWebSocketImplementation } from "./bounded-websocket.js";
import { EventCollectionBudget, withinEventBudget } from "./event-budget.js";

export function verifyBoundedEvent(event: Event): event is VerifiedEvent {
  return withinEventBudget(event) && verifyEvent(event);
}

export interface PublicRelayConnection {
  publish(event: NostrEvent): Promise<string>;
  /** Same contract as nostr-tools: onevent receives signature-verified events. */
  subscribe(filters: Record<string, unknown>[], callbacks: {
    onevent(event: NostrEvent): void; oneose(): void; onclose(reason: string): void;
  }): { close(reason?: string): void };
}
export interface PublicRelayPool {
  ensureRelay(url: string, options: { connectionTimeout?: number }): Promise<PublicRelayConnection>;
  destroy(): void;
}
let activeQueries = 0;

export class BoundedRelayPool implements RelayPoolPort {
  private readonly pool: PublicRelayPool;
  constructor(pool?: PublicRelayPool, socket?: typeof WebSocket) {
    this.pool = pool ?? new AbstractSimplePool({ verifyEvent: publicOrderVerifier(),
      websocketImplementation: boundedWebSocketImplementation(socket), enableReconnect: false, maxWaitForConnection: 5000 });
  }
  ensureRelay(url: string, options: { connectionTimeout?: number } = {}): Promise<PublicRelayConnection> {
    return this.pool.ensureRelay(url, options);
  }
  destroy(): void { this.pool.destroy(); }

  async querySync(relays: string[], filter: Record<string, unknown>, options: { maxWait: number }): Promise<NostrEvent[]> {
    if (relays.length > 8 || activeQueries >= 8 || !Number.isSafeInteger(options.maxWait) || options.maxWait < 1) throw new ResourceLimitError();
    const timeoutMs = Math.min(options.maxWait, 8000);
    activeQueries++;
    try {
      return await withDeadline(signal => new Promise<NostrEvent[]>((resolve, reject) => {
        const events: NostrEvent[] = [];
        const budget = new EventCollectionBudget();
        const subscriptions: Array<{ close(reason?: string): void }> = [];
        let remaining = relays.length;
        let complete = 0;
        let settled = false;
        const finish = (error?: unknown): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          for (const subscription of subscriptions) { try { subscription.close("granola public query complete"); } catch { /* Continue cleanup. */ } }
          if (error !== undefined) reject(error); else resolve(events);
        };
        const onAbort = () => finish(new Error("Relay query timed out"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (!remaining) { finish(); return; }
        for (const relay of relays) {
          void this.pool.ensureRelay(relay, { connectionTimeout: timeoutMs }).then(connection => {
            if (settled) return;
            let ended = false;
            let subscription: { close(reason?: string): void } | undefined;
            let closed = false;
            const cleanup = (): void => {
              if (!subscription || closed) return;
              closed = true;
              try { subscription.close("granola public query complete"); } catch { /* Continue cleanup. */ }
            };
            subscriptions.push({ close: cleanup });
            const end = (eose: boolean): void => {
              if (ended) return;
              ended = true;
              if (eose) complete++;
              cleanup();
              if (--remaining === 0) finish(complete ? undefined : new Error("Relay snapshot unavailable"));
            };
            try {
              // Direct per-relay subscriptions avoid the SDK pool's unbounded result array/ID set.
              subscription = connection.subscribe([filter], {
                onevent: event => {
                  if (settled || ended || !withinEventBudget(event)) return;
                  try { if (budget.add(event)) events.push(structuredClone(event)); }
                  catch (error) { finish(error); }
                }, oneose: () => end(true), onclose: () => end(false)
              });
              if (settled || ended) cleanup();
            } catch (error) { finish(error); }
          }, () => { if (!settled && --remaining === 0) finish(complete ? undefined : new Error("Relay snapshot unavailable")); });
        }
      }), timeoutMs, "Relay query timed out");
    } finally { activeQueries--; }
  }
}
