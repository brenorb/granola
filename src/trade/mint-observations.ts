import { canonicalJson } from "../core/canonical-json.js";
import { RESOURCE_LIMITS } from "../core/resource-limits.js";
import type { PrivateLegJournal } from "./session.js";

type Observation = PrivateLegJournal["observations"][number];

/** Poll history is diagnostic, not financial authority. Keep the latest evidence and a bounded tail. */
export function appendMintObservation(previous: Observation[], observation: Observation): Observation[] {
  return [...previous.slice(-(RESOURCE_LIMITS.mintObservations - 1)), { ...observation }];
}

/** Compaction may discard only the oldest prefix while retaining the exact previous tail. */
export function extendsMintObservations(previous: Observation[], next: Observation[]): boolean {
  const same = (a: Observation[], b: Observation[]) => canonicalJson(a) === canonicalJson(b);
  if (next.length === previous.length && same(previous, next)) return true; // Unchanged legacy journals stay recoverable.
  if (next.length > RESOURCE_LIMITS.mintObservations) return false;
  if (previous.length < RESOURCE_LIMITS.mintObservations) return same(previous, next.slice(0, previous.length));
  return next.length === RESOURCE_LIMITS.mintObservations &&
    same(previous.slice(-(RESOURCE_LIMITS.mintObservations - 1)), next.slice(0, -1));
}
