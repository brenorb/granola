import { RESOURCE_LIMITS, ResourceLimitError, boundedTextBytes } from "./resource-limits.js";

export const HTTP_LIMITS = Object.freeze({ active: 16, mintBytes: 2 * 1024 * 1024,
  infoBytes: 256 * 1024, chunks: 4096 });
let active = 0;

/** Admission fails immediately: queueing a financial POST could cross its checked cutoff. */
export async function withHttpSlot<T>(action: () => Promise<T>): Promise<T> {
  if (active >= HTTP_LIMITS.active) throw new ResourceLimitError();
  active++;
  try { return await action(); } finally { active--; }
}

/** Read only a bounded body; cancel before collecting another chunk on overflow or abort. */
export async function readBoundedResponseText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const length = response.headers?.get("Content-Length");
  if (length && /^\d+$/.test(length) && (length.length > 16 || Number(length) > maxBytes)) {
    void response.body?.cancel().catch(() => undefined);
    throw new ResourceLimitError();
  }
  if (!response.body) {
    // Empty native responses and injected HTTP test ports have no stream.
    const value = await response.text();
    boundedTextBytes(value, maxBytes);
    return value;
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let bytes = 0;
  let chunks = 0;
  try {
    if (signal.aborted) throw new ResourceLimitError();
    while (true) {
      const result = await reader.read();
      if (signal.aborted) throw new ResourceLimitError();
      if (result.done) break;
      bytes += result.value.byteLength;
      if (bytes > maxBytes || ++chunks > HTTP_LIMITS.chunks) throw new ResourceLimitError();
      parts.push(decoder.decode(result.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } catch (error) { cancel(); throw error; }
  finally { signal.removeEventListener("abort", cancel); reader.releaseLock(); }
}

/** JSONInt constructs BigInts while parsing. Bound literals and depth before invoking it. */
export function checkJsonWork(text: string): void {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let digits = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; digits = 0; }
    else if (char === "[" || char === "{") {
      if (++depth > RESOURCE_LIMITS.jsonDepth) throw new ResourceLimitError();
      digits = 0;
    } else if (char === "]" || char === "}") { depth--; digits = 0; }
    else if (char >= "0" && char <= "9") {
      if (++digits > RESOURCE_LIMITS.integerDigits) throw new ResourceLimitError();
    } else if (char !== "." && char !== "e" && char !== "E" && char !== "+" && char !== "-") digits = 0;
  }
}
