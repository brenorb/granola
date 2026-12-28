import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

import { EncryptedStorageDriver } from "../storage/encrypted-storage.js";
import type { StorageDriver } from "../storage/wallet-repository.js";
import type { ExclusiveRunner } from "./identity.js";

const NAMESPACE = "granola.profile-identity.v1";
const KEY = "identity";

function decodeSecret(value: unknown): Uint8Array {
  if (!value || typeof value !== "object") throw new Error("Profile identity storage is corrupt");
  const stored = value as { version?: unknown; secret?: unknown };
  if (stored.version !== 1 || typeof stored.secret !== "string" || !/^[0-9a-f]{64}$/.test(stored.secret)) {
    throw new Error("Profile identity storage is corrupt");
  }
  return Uint8Array.from(stored.secret.match(/.{2}/g) ?? [], byte => Number.parseInt(byte, 16));
}

function publicKey(secret: Uint8Array): string {
  try { return getPublicKey(secret); }
  catch { throw new Error("Profile identity storage is corrupt"); }
}

/** Local profile identification only; never used by order or reservation signers. */
export class ProfileIdentity {
  private readonly storage: EncryptedStorageDriver;

  constructor(
    driver: StorageDriver,
    private readonly runExclusive: ExclusiveRunner,
    private readonly generate: () => Uint8Array = generateSecretKey
  ) {
    // The outer profile lock covers encryption-key creation and the identity
    // write. An inner lock on the same Web Lock would deadlock.
    this.storage = new EncryptedStorageDriver(driver, NAMESPACE);
  }

  async publicKey(): Promise<string> {
    return this.runExclusive(async () => {
      const stored = await this.storage.get(KEY);
      const secret = stored === undefined ? this.generate() : decodeSecret(stored);
      try {
        const result = publicKey(secret);
        if (stored === undefined) {
          await this.storage.set(KEY, {
            version: 1,
            secret: Array.from(secret, byte => byte.toString(16).padStart(2, "0")).join("")
          });
        }
        return result;
      } finally { secret.fill(0); }
    });
  }
}
