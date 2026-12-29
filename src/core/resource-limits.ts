export const RESOURCE_LIMITS = Object.freeze({
  urlCharacters: 2048,
  integerDigits: 32,
  acceptableMints: 8,
  eventContentBytes: 32 * 1024,
  eventBytes: 48 * 1024,
  eventTags: 64,
  tagItems: 8,
  queryEvents: 512,
  queryBytes: 8 * 1024 * 1024,
  liveQueueEvents: 64,
  liveQueueBytes: 2 * 1024 * 1024,
  seenEventIds: 1024,
  jsonDepth: 64,
  jsonNodes: 200_000,
  containerItems: 4096,
  stringBytes: 64 * 1024,
  privateStoreBytes: 8 * 1024 * 1024,
  sessionBytes: 512 * 1024,
  cashuPreparationBytes: 128 * 1024,
  mintObservations: 8,
  activeTradeSessions: 8,
  transcriptEntries: 64
});

/** Financial integers and protocol counters only; private scalars/hashes have separate schemas. */
export const POSITIVE_INTEGER_TEXT = new RegExp(`^[1-9][0-9]{0,${RESOURCE_LIMITS.integerDigits - 1}}$`);
export const CANONICAL_INTEGER_TEXT = new RegExp(`^(0|[1-9][0-9]{0,${RESOURCE_LIMITS.integerDigits - 1}})$`);

export class ResourceLimitError extends Error {
  constructor() { super("Resource limit reached; retry after reducing the workload"); this.name = "ResourceLimitError"; }
}

const utf8 = new TextEncoder();
export function boundedTextBytes(value: string, maxBytes: number): number {
  if (value.length > maxBytes) throw new ResourceLimitError();
  // IDs, URLs and most protocol fields are ASCII. Avoid allocating a byte array for each.
  if (!/[^\x00-\x7f]/.test(value)) return value.length;
  const bytes = utf8.encode(value).length;
  if (bytes > maxBytes) throw new ResourceLimitError();
  return bytes;
}

/** Check both raw input (before trimming/parsing) and a URL's expanded canonical form. */
export function boundedUrlText(value: string): string {
  boundedTextBytes(value, RESOURCE_LIMITS.urlCharacters);
  return value;
}

/** Bound structure before serialization, crypto or deep cloning. Cycles exhaust a finite node/depth budget. */
export function boundedJsonBytes(value: unknown, maxBytes: number): number {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let bytes = 0;
  let nodes = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (++nodes > RESOURCE_LIMITS.jsonNodes || item.depth > RESOURCE_LIMITS.jsonDepth) throw new ResourceLimitError();
    const current = item.value;
    if (typeof current === "string") {
      boundedTextBytes(current, Math.min(maxBytes, RESOURCE_LIMITS.stringBytes));
      bytes += utf8.encode(JSON.stringify(current)).length;
    } else if (current === null || typeof current === "boolean" || typeof current === "number") {
      if (typeof current === "number" && !Number.isFinite(current)) throw new ResourceLimitError();
      bytes += String(current).length;
    } else if (typeof current === "bigint") {
      const digits = current.toString();
      if (digits.replace(/^-/, "").length > RESOURCE_LIMITS.integerDigits) throw new ResourceLimitError();
      bytes += digits.length;
    } else if (Array.isArray(current)) {
      if (current.length > RESOURCE_LIMITS.containerItems) throw new ResourceLimitError();
      bytes += 2 + Math.max(0, current.length - 1);
      for (let index = 0; index < current.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(current, index);
        if (!descriptor || !("value" in descriptor)) throw new ResourceLimitError();
        pending.push({ value: descriptor.value, depth: item.depth + 1 });
      }
    } else if (current && typeof current === "object") {
      const keys = Object.keys(current);
      if (keys.length > RESOURCE_LIMITS.containerItems) throw new ResourceLimitError();
      bytes += 2;
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor || !("value" in descriptor)) throw new ResourceLimitError();
        if (descriptor.value === undefined) continue; // JSON omits optional object fields.
        boundedTextBytes(key, RESOURCE_LIMITS.stringBytes);
        bytes += utf8.encode(JSON.stringify(key)).length + 2;
        pending.push({ value: descriptor.value, depth: item.depth + 1 });
      }
    } else { throw new ResourceLimitError(); }
    if (bytes > maxBytes || nodes + pending.length > RESOURCE_LIMITS.jsonNodes) throw new ResourceLimitError();
  }
  return bytes;
}
