import { Amount, blindMessage, createBlindSignature, createDLEQProof,
  getPubKeyFromPrivKey, pointFromHex, unblindSignature, type Proof } from "@cashu/cashu-ts";
import { generateSecretKey } from "nostr-tools/pure";

// A memory-only fake issuer. Neither its key nor proof/blinding secrets are logged.
const signingKey = generateSecretKey();
const hex = (bytes: Uint8Array) => [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
const publicKey = hex(getPubKeyFromPrivKey(signingKey));
export const mintPublicKeys = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [index + 1, publicKey]));

export function mintTestProof(secret: string, amount: number, id: string): Proof {
  const { B_, r } = blindMessage(new TextEncoder().encode(secret));
  const signature = createBlindSignature(B_, signingKey, id);
  const dleq = createDLEQProof(B_, signingKey);
  return { amount: Amount.from(amount), id, secret,
    C: unblindSignature(signature.C_, r, pointFromHex(publicKey)).toHex(true),
    dleq: { e: hex(dleq.e), s: hex(dleq.s), r: r.toString(16).padStart(64, "0") } };
}
