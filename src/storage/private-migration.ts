import { canonicalJson } from "../core/canonical-json.js";
import type { StorageDriver } from "./wallet-repository.js";

/** Compare the persisted JSON representation, including omitted optional fields. */
export function samePrivateValue(left: unknown, right: unknown): boolean {
  try {
    const options = { omitUndefinedObjectProperties: true };
    return canonicalJson(left, options) === canonicalJson(right, options);
  } catch { return false; }
}

/** Caller holds the store mutation lock. Never delete the last readable copy. */
export async function loadPrivateValue(
  encrypted: StorageDriver,
  legacy: StorageDriver | null,
  key: string,
  validate: (value: unknown) => void
): Promise<unknown> {
  let value = await encrypted.get(key);
  if (value === undefined || value === null) {
    const plaintext = await legacy?.get(key);
    if (plaintext === undefined || plaintext === null) return undefined;
    validate(plaintext);
    await encrypted.set(key, plaintext);
    value = await encrypted.get(key);
    validate(value);
    if (!samePrivateValue(value, plaintext)) throw new Error("Private storage migration verification failed");
  }
  validate(value);
  // Also finishes cleanup after a crash between durable ciphertext and deletion.
  if (legacy && await legacy.get(key) !== undefined) {
    if (!legacy.deleteIfUnchanged) throw new Error("Private storage migration requires atomic cleanup");
    if (!await legacy.deleteIfUnchanged(key, value)) {
      throw new Error("Private storage migration conflict; preserve this profile");
    }
  }
  return value;
}
