import { checkJsonWork } from "../core/http-budget.js";
import { RESOURCE_LIMITS, ResourceLimitError, boundedJsonBytes, boundedTextBytes } from "../core/resource-limits.js";

export const TOKEN_DECODE_LIMIT = 1024 * 1024;

/** Resource framing only: semantic token validation remains with the pinned SDK. */
function checkCborWork(bytes: Uint8Array): void {
  const frames = [{ remaining: 1, depth: 0 }];
  let cursor = 0;
  let nodes = 0;
  while (frames.length) {
    const frame = frames[frames.length - 1]!;
    if (frame.remaining === 0) { frames.pop(); continue; }
    frame.remaining--;
    if (++nodes > RESOURCE_LIMITS.jsonNodes || frame.depth > RESOURCE_LIMITS.jsonDepth || cursor >= bytes.length) {
      throw new ResourceLimitError();
    }
    const header = bytes[cursor++]!;
    const major = header >> 5;
    const extra = header & 31;
    if (extra >= 28) throw new ResourceLimitError(); // Indefinite/truncated frames are not emitted by the SDK.
    const width = extra < 24 ? 0 : 2 ** (extra - 24);
    if (cursor + width > bytes.length) throw new ResourceLimitError();
    let value = BigInt(extra);
    if (width) {
      value = 0n;
      for (let index = 0; index < width; index++) value = (value << 8n) | BigInt(bytes[cursor++]!);
    }
    if (major === 2 || major === 3) {
      if (value > BigInt(RESOURCE_LIMITS.stringBytes) || value > BigInt(bytes.length - cursor)) throw new ResourceLimitError();
      cursor += Number(value);
    } else if (major === 4 || major === 5 || major === 6) {
      if (major !== 6 && value > BigInt(RESOURCE_LIMITS.containerItems)) throw new ResourceLimitError();
      const remaining = major === 6 ? 1 : Number(value) * (major === 5 ? 2 : 1);
      if (remaining) frames.push({ remaining, depth: frame.depth + 1 });
    }
  }
  if (cursor !== bytes.length) throw new ResourceLimitError();
}

/** Gate before SDK base64/JSONInt/recursive CBOR decoding, signature work or mint I/O. */
export function assertTokenDecodeBudget(token: string): void {
  boundedTextBytes(token, TOKEN_DECODE_LIMIT);
  let value = token.trim();
  for (const prefix of ["web+cashu://", "cashu://", "cashu:"]) {
    if (value.startsWith(prefix)) { value = value.slice(prefix.length); break; }
  }
  if (value.startsWith("cashu")) value = value.slice(5);
  const version = value[0];
  const payload = value.slice(1);
  if ((version !== "A" && version !== "B") || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(payload)) throw new ResourceLimitError();
  let raw: string;
  try { raw = atob(payload.replace(/-/g, "+").replace(/_/g, "/")); }
  catch { throw new ResourceLimitError(); }
  const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
  if (version === "B") checkCborWork(bytes);
  else {
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new ResourceLimitError(); }
    checkJsonWork(text);
    try { boundedJsonBytes(JSON.parse(text), TOKEN_DECODE_LIMIT); }
    catch { throw new ResourceLimitError(); }
  }
}
