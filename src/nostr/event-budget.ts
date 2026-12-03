import { RESOURCE_LIMITS, ResourceLimitError, boundedTextBytes } from "../core/resource-limits.js";
import type { NostrEvent } from "../order/events.js";

const fields = new Set(["id", "pubkey", "sig", "kind", "created_at", "tags", "content"]);

/** A cheap shape/byte gate; signature and protocol validation remain separate. */
export function eventBytes(value: unknown): number {
  if (!value || typeof value !== "object") throw new ResourceLimitError();
  const event = value as NostrEvent;
  if (Object.keys(event).some(key => !fields.has(key)) || typeof event.content !== "string" ||
    !Array.isArray(event.tags) || event.tags.length > RESOURCE_LIMITS.eventTags ||
    typeof event.id !== "string" || event.id.length > 128 ||
    typeof event.pubkey !== "string" || event.pubkey.length > 128 ||
    typeof event.sig !== "string" || event.sig.length > 256) throw new ResourceLimitError();
  let bytes = 512 + boundedTextBytes(event.content, RESOURCE_LIMITS.eventContentBytes);
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length > RESOURCE_LIMITS.tagItems) throw new ResourceLimitError();
    for (const item of tag) {
      if (typeof item !== "string") throw new ResourceLimitError();
      bytes += boundedTextBytes(item, RESOURCE_LIMITS.urlCharacters) + 4;
      if (bytes > RESOURCE_LIMITS.eventBytes) throw new ResourceLimitError();
    }
  }
  return bytes;
}

export function withinEventBudget(value: unknown): value is NostrEvent {
  try { eventBytes(value); return true; } catch { return false; }
}

export class EventCollectionBudget {
  private readonly ids = new Set<string>();
  private bytes = 0;
  private count = 0;
  constructor(private readonly maxEvents: number = RESOURCE_LIMITS.queryEvents, private readonly maxBytes: number = RESOURCE_LIMITS.queryBytes,
    private readonly deduplicate = true) {}
  add(event: NostrEvent): boolean {
    const bytes = eventBytes(event);
    if (this.deduplicate && this.ids.has(event.id)) return false;
    if (this.count >= this.maxEvents || this.bytes + bytes > this.maxBytes) throw new ResourceLimitError();
    if (this.deduplicate) this.ids.add(event.id);
    this.count++; this.bytes += bytes;
    return true;
  }
}
