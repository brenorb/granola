import { verifyEvent, type Event, type VerifiedEvent } from "nostr-tools/pure";
import { RESOURCE_LIMITS } from "../core/resource-limits.js";
import { withinEventBudget } from "./event-budget.js";

/** Compare every wire field, including tag order. An ID alone is untrusted. */
export function samePublicEvent(a: Event, b: Event): boolean {
  return a.id === b.id && a.kind === b.kind && a.created_at === b.created_at &&
    a.pubkey === b.pubkey && a.sig === b.sig && a.content === b.content &&
    a.tags.length === b.tags.length && a.tags.every((tag, i) => {
      const other = b.tags[i]!;
      return tag.length === other.length && tag.every((item, j) => item === other[j]);
    });
}

/** Per reader, retain only independently verified public projections, never inbox data. */
export function publicOrderVerifier(source: "relay" | "outbox" = "relay") {
  const checked = new Map<string, Event>();
  const capacity = Math.floor(RESOURCE_LIMITS.queryBytes / RESOURCE_LIMITS.eventBytes);
  return (event: Event): event is VerifiedEvent => {
    // Existing durable publications predate relay admission limits. Check
    // oversized legacy signatures without admitting them to the memory cache.
    if (!withinEventBudget(event)) return source === "outbox" && verifyEvent(structuredClone(event));
    if (event.kind !== 30078) return verifyEvent(structuredClone(event));
    const known = checked.get(event.id);
    if (known && samePublicEvent(known, event)) return true;
    // Drop any SDK verification flag attached to a previously mutated object.
    const snapshot = structuredClone(event);
    if (!verifyEvent(snapshot)) return false;
    if (checked.size >= capacity) checked.delete(checked.keys().next().value!);
    checked.set(snapshot.id, snapshot);
    return true;
  };
}
