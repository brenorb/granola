import { CANONICAL_INTEGER_TEXT } from "../core/resource-limits.js";
import type { OrderOutboxEntry } from "../storage/order-outbox.js";
import type { NostrEvent } from "./events.js";
import type { OrderRecord } from "./model.js";

// Track only outstanding sends, independently of the public book's size or
// expiry. An observation invalidates older attempts even if it cannot be cached.
export class PendingPublications {
  private readonly active = new Map<string, Set<(event: NostrEvent, record: OrderRecord) => void>>();

  begin(entry: OrderOutboxEntry) {
    const { address, expectedRevision, expectedProjectionId } = entry.intent;
    const { id, created_at } = entry.publication.projection;
    if (!CANONICAL_INTEGER_TEXT.test(entry.publication.state.revision)) {
      throw new Error("Durable order revision is invalid");
    }
    const revision = BigInt(entry.publication.state.revision);
    const pending = this.active.get(address) ?? new Set();
    let stale = false;
    const observe = (event: NostrEvent, record: OrderRecord) => {
      if (event.id === id) return;
      if ((record.state.revision === expectedRevision && event.id !== expectedProjectionId) ||
          BigInt(record.state.revision) >= revision || event.created_at >= created_at) stale = true;
    };
    pending.add(observe);
    this.active.set(address, pending);
    return {
      assertCurrent() {
        if (stale) throw new Error("Staged order projection is stale");
      },
      finish: () => {
        // A transport that resumes after its timeout must not send either.
        stale = true;
        pending.delete(observe);
        if (!pending.size) this.active.delete(address);
      }
    };
  }

  observe(event: NostrEvent, record: OrderRecord): void {
    this.active.get(record.address)?.forEach(check => check(event, record));
  }
}
