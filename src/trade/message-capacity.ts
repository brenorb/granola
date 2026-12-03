import { nip44 } from "nostr-tools";
import { canonicalJson } from "../core/canonical-json.js";
import type { GranolaTradeMessage, UnsignedRumor } from "./messages.js";
import { RESOURCE_LIMITS, boundedJsonBytes, boundedTextBytes } from "../core/resource-limits.js";

export const MAX_ENCODED_TRADE_BYTES = 32 * 1024;
export const MAX_LOCK_TOKEN_BYTES = 12 * 1024;
const utf8 = new TextEncoder();
const hex32 = "0".repeat(64);

function encryptedLength(plaintextBytes: number): number {
  if (plaintextBytes < 1 || plaintextBytes > 65_535) throw new Error("Trade message exceeds transport capacity");
  // NIP-44 v2: version, nonce, two-byte length, padded plaintext, MAC; base64.
  return 4 * Math.ceil((1 + 32 + 2 + nip44.v2.utils.calcPaddedLen(plaintextBytes) + 32) / 3);
}

export function assertRumorCapacity(rumor: UnsignedRumor): void {
  boundedJsonBytes(rumor, RESOURCE_LIMITS.eventBytes);
  const innerLength = encryptedLength(utf8.encode(canonicalJson(rumor)).length);
  const seal = { kind: 13, id: hex32, pubkey: hex32, sig: "0".repeat(128), tags: [],
    created_at: Number.MAX_SAFE_INTEGER, content: "A".repeat(innerLength) };
  if (encryptedLength(utf8.encode(canonicalJson(seal)).length) > MAX_ENCODED_TRADE_BYTES) {
    throw new Error("Trade message exceeds transport capacity");
  }
}

/** Conservative preview includes a predecessor tag and longest safe timestamps. */
export function assertTradeMessageCapacity(message: GranolaTradeMessage): void {
  boundedJsonBytes(message, RESOURCE_LIMITS.eventContentBytes);
  assertRumorCapacity({ id: hex32, pubkey: message.author_pubkey, kind: 14,
    created_at: Number.MAX_SAFE_INTEGER, tags: [["p", message.recipient_pubkey], ["e", hex32, "", "reply"]],
    content: canonicalJson({ ...message, sent_at: Number.MAX_SAFE_INTEGER, expires_at: Number.MAX_SAFE_INTEGER }) });
}

export function assertLockTokenCapacity(token: string): void {
  try { boundedTextBytes(token, MAX_LOCK_TOKEN_BYTES); }
  catch { throw new Error("Cashu lock token exceeds transport capacity"); }
}
