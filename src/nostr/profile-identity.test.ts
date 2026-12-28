import { describe, expect, it, vi } from "vitest";
import { generateSecretKey } from "nostr-tools/pure";

import { EncryptedStorageDriver } from "../storage/encrypted-storage.js";
import { MemoryStorageDriver } from "../storage/wallet-repository.js";
import type { ExclusiveRunner } from "./identity.js";
import { MakerIdentity } from "./identity.js";
import { ProfileIdentity } from "./profile-identity.js";

function serial(): ExclusiveRunner {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(action: () => Promise<T>) => {
    const result = tail.then(action);
    tail = result.catch(() => undefined);
    return result;
  };
}

describe("local wallet profile identity", () => {
  it("persists one identity across instances and concurrent profile reads", async () => {
    const raw = new MemoryStorageDriver();
    const lock = serial();
    const generate = vi.fn(generateSecretKey);
    const first = new ProfileIdentity(raw, lock, generate);
    const second = new ProfileIdentity(raw, lock, generate);
    const publicKeys = await Promise.all([first.publicKey(), second.publicKey(), first.publicKey()]);
    expect(new Set(publicKeys).size).toBe(1);
    expect(await new ProfileIdentity(raw, lock, generate).publicKey()).toBe(publicKeys[0]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("isolates profiles and never substitutes an order's identity", async () => {
    const maker = new MemoryStorageDriver();
    const taker = new MemoryStorageDriver();
    const profileKey = await new ProfileIdentity(maker, serial()).publicKey();
    expect(await new ProfileIdentity(taker, serial()).publicKey()).not.toBe(profileKey);
    const orders = new MakerIdentity(maker);
    expect(await orders.listOrderIds()).toEqual([]);
    const orderKey = await orders.publicKey("11111111-1111-4111-8111-111111111111");
    expect(orderKey).not.toBe(profileKey);
    expect(await new ProfileIdentity(maker, serial()).publicKey()).toBe(profileKey);
  });

  it("stores only an encrypted envelope and wipes the generated secret buffer", async () => {
    const raw = new MemoryStorageDriver();
    let generated: Uint8Array | undefined;
    const identity = new ProfileIdentity(raw, serial(), () => {
      generated = generateSecretKey();
      return generated;
    });
    const key = await identity.publicKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(generated?.every(byte => byte === 0)).toBe(true);
    const envelope = await raw.get("granola.profile-identity.v1.data.identity") as Record<string, unknown>;
    expect(typeof envelope["secret"]).toBe("undefined");
    expect(ArrayBuffer.isView(envelope["ciphertext"])).toBe(true);
    const encryptionKey = await raw.get("granola.profile-identity.v1.key") as CryptoKey;
    expect(encryptionKey.extractable).toBe(false);
  });

  it("refuses corrupt persisted identity instead of silently rotating", async () => {
    const raw = new MemoryStorageDriver();
    const generate = vi.fn(generateSecretKey);
    const identity = new ProfileIdentity(raw, serial(), generate);
    await identity.publicKey();
    await raw.set("granola.profile-identity.v1.data.identity", { version: 99 });
    await expect(identity.publicKey()).rejects.toThrow("Encrypted storage envelope is corrupt");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("refuses malformed decrypted records without creating a replacement", async () => {
    const raw = new MemoryStorageDriver();
    const generate = vi.fn(generateSecretKey);
    const identity = new ProfileIdentity(raw, serial(), generate);
    await identity.publicKey();
    const encrypted = new EncryptedStorageDriver(raw, "granola.profile-identity.v1");
    for (const malformed of [null, { version: 99 }, { version: 1, secret: "invalid" }]) {
      await encrypted.set("identity", malformed);
      await expect(identity.publicKey()).rejects.toThrow("Profile identity storage is corrupt");
    }
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not return an unpersisted identity and wipes the buffer on storage failure", async () => {
    const raw = new MemoryStorageDriver();
    vi.spyOn(raw, "set").mockRejectedValueOnce(new Error("fixture storage failure"));
    let generated: Uint8Array | undefined;
    const identity = new ProfileIdentity(raw, serial(), () => {
      generated = generateSecretKey();
      return generated;
    });
    await expect(identity.publicKey()).rejects.toThrow("fixture storage failure");
    expect(generated?.every(byte => byte === 0)).toBe(true);
  });
});
