import { canonicalJson } from "../core/canonical-json.js";
import type { StorageDriver } from "./wallet-repository.js";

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
    const jsonOptions = { omitUndefinedObjectProperties: true };
    if (canonicalJson(value, jsonOptions) !== canonicalJson(plaintext, jsonOptions)) throw new Error("Private storage migration verification failed");
  }
  validate(value);
  // Also finishes cleanup after a crash between durable ciphertext and deletion.
  if (legacy && await legacy.get(key) !== undefined) await legacy.delete(key);
  return value;
}
