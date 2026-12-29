import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type EventTemplate
} from "nostr-tools/pure";

import type { StorageDriver } from "../storage/wallet-repository.js";
import { EncryptedStorageDriver } from "../storage/encrypted-storage.js";
import { loadPrivateValue } from "../storage/private-migration.js";
import { withStorageLock } from "../storage/mutation-lock.js";

const ORDER_KEYS_KEY = "granola.nostr.order-keys.v1";
const HEX_SECRET = /^[0-9a-f]{64}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface StoredOrderKeys {
  version: 1;
  keys: Record<string, string>;
}

export type ExclusiveRunner = <T>(action: () => Promise<T>) => Promise<T>;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
}

function parseStored(value: unknown): StoredOrderKeys {
  if (!value || typeof value !== "object") {
    throw new Error("Order key storage is corrupt");
  }
  const stored = value as Partial<StoredOrderKeys>;
  if (stored.version !== 1 || !stored.keys || typeof stored.keys !== "object" || Array.isArray(stored.keys)) {
    throw new Error("Order key storage is corrupt");
  }
  for (const [orderId, secretKey] of Object.entries(stored.keys)) {
    if (!UUID_V4.test(orderId) || typeof secretKey !== "string" || !HEX_SECRET.test(secretKey)) {
      throw new Error("Order key storage is corrupt");
    }
  }
  return { version: 1, keys: { ...stored.keys } };
}

function derivePublicKey(secret: string): string {
  const bytes = hexToBytes(secret);
  try {
    return getPublicKey(bytes);
  } catch {
    throw new Error("Order key storage is corrupt");
  } finally {
    bytes.fill(0);
  }
}

export class MakerIdentity {
  private readonly encrypted: StorageDriver;
  private readonly legacy: StorageDriver | null;
  private authorities?: { digest: string; publicKeys: Map<string, string> };

  constructor(
    private readonly driver: StorageDriver,
    private readonly runExclusive: ExclusiveRunner = async (action) => action(),
    private readonly generate: () => Uint8Array = generateSecretKey
  ) {
    this.legacy = driver instanceof EncryptedStorageDriver ? null : driver;
    this.encrypted = driver instanceof EncryptedStorageDriver ? driver : new EncryptedStorageDriver(driver,
      "granola-order-keys", action => withStorageLock(driver, "order-encryption-key", action));
  }

  private async withStoredKeys<T>(
    action: (stored: StoredOrderKeys, publicKeys: ReadonlyMap<string, string>) => Promise<T>
  ): Promise<T> {
    return this.runExclusive(() => withStorageLock(this.driver, "order-keys", async () => {
      let stored: StoredOrderKeys = { version: 1, keys: {} };
      let publicKeys = new Map<string, string>();
      await loadPrivateValue(this.encrypted, this.legacy, ORDER_KEYS_KEY, async value => {
        stored = parseStored(value);
        // Re-read under lock on every operation. Cache only derived public data,
        // bound to the exact ID/key pairs, including changes from other tabs.
        const bytes = new TextEncoder().encode(JSON.stringify(stored.keys));
        try {
          const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
          if (this.authorities?.digest === digest) {
            publicKeys = this.authorities.publicKeys;
            return;
          }
          publicKeys = new Map(Object.entries(stored.keys).map(([id, secret]) => [id, derivePublicKey(secret)]));
          this.authorities = { digest, publicKeys };
        } finally {
          bytes.fill(0);
        }
      });
      return action(stored, publicKeys);
    }));
  }

  private async existingSecretKey(orderId: string): Promise<Uint8Array> {
    if (!UUID_V4.test(orderId)) throw new Error("Order ID must be a UUID v4");
    return this.withStoredKeys(async (stored) => {
      const secretKey = stored.keys[orderId];
      if (!secretKey) throw new Error("Nostr order key is no longer available");
      return hexToBytes(secretKey);
    });
  }

  async listOrderIds(): Promise<string[]> {
    return this.withStoredKeys(async (stored) => Object.keys(stored.keys).sort());
  }

  async listOrderAuthorities(): Promise<Map<string, string>> {
    return this.withStoredKeys(async (_, publicKeys) => new Map(publicKeys));
  }

  async listPublicKeys(): Promise<string[]> {
    return this.withStoredKeys(async (_, publicKeys) => [...publicKeys.values()].sort());
  }

  async publicKey(orderId?: string): Promise<string> {
    if (!orderId) throw new Error("Order ID is required for a Nostr order key");
    if (!UUID_V4.test(orderId)) throw new Error("Order ID must be a UUID v4");
    return this.withStoredKeys(async (stored, publicKeys) => {
      const existing = publicKeys.get(orderId);
      if (existing !== undefined) return existing;
      const secretKey = this.generate();
      try {
        const publicKey = getPublicKey(secretKey);
        stored.keys[orderId] = bytesToHex(secretKey);
        await this.encrypted.set(ORDER_KEYS_KEY, stored);
        return publicKey;
      } finally {
        secretKey.fill(0);
      }
    });
  }

  async existingPublicKey(orderId: string): Promise<string | undefined> {
    if (!UUID_V4.test(orderId)) throw new Error("Order ID must be a UUID v4");
    return this.withStoredKeys(async (_, publicKeys) => publicKeys.get(orderId));
  }

  async sign(template: EventTemplate, orderId: string): Promise<Event> {
    const freshTemplate: EventTemplate = {
      kind: template.kind,
      created_at: template.created_at,
      tags: template.tags.map((tag) => [...tag]),
      content: template.content
    };
    return this.useOrderSecretKey(orderId, async (secretKey) => finalizeEvent(freshTemplate, secretKey));
  }

  async useOrderSecretKey<T>(orderId: string, action: (secretKey: Uint8Array) => Promise<T>): Promise<T> {
    const stored = await this.existingSecretKey(orderId);
    const borrowed = stored.slice();
    stored.fill(0);
    try {
      return await action(borrowed);
    } finally {
      borrowed.fill(0);
    }
  }

  async destroy(orderId: string): Promise<void> {
    if (!UUID_V4.test(orderId)) throw new Error("Order ID must be a UUID v4");
    await this.withStoredKeys(async (stored) => {
      if (!Object.hasOwn(stored.keys, orderId)) return;
      const secretKey = stored.keys[orderId];
      delete stored.keys[orderId];
      await this.encrypted.set(ORDER_KEYS_KEY, stored);
      if (secretKey) {
        const bytes = hexToBytes(secretKey);
        bytes.fill(0);
      }
    });
  }
}
