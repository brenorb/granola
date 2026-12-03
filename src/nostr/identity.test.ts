import { describe, expect, it, vi } from "vitest";

import { MemoryStorageDriver } from "../storage/wallet-repository.js";
import { MakerIdentity, ORDER_KEY_RETENTION } from "./identity.js";
import { EncryptedStorageDriver } from "../storage/encrypted-storage.js";

const ORDER_A = "11111111-1111-4111-8111-111111111111";
const ORDER_B = "22222222-2222-4222-8222-222222222222";

describe("ephemeral maker order identity", () => {
  it("refuses new keys at capacity while retaining legacy keys for retries, signing and explicit retirement", async () => {
    const driver = new MemoryStorageDriver();
    const keys = Object.fromEntries(Array.from({ length: ORDER_KEY_RETENTION + 1 }, (_, index) => [
      `${(index + 1).toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`,
      (index + 1).toString(16).padStart(64, "0") // Deterministic offline test scalars only.
    ]));
    await new EncryptedStorageDriver(driver, "granola-order-keys").set("granola.nostr.order-keys.v1", { version: 1, keys });
    const generate = vi.fn(() => new Uint8Array(32).fill(127));
    const identity = new MakerIdentity(driver, undefined, generate);
    const fresh = "ffffffff-1111-4111-8111-111111111111";
    await expect(identity.publicKey(fresh)).rejects.toThrow("Resource limit");
    expect(generate).not.toHaveBeenCalled();
    const existing = Object.keys(keys)[0]!;
    const publicKey = await identity.publicKey(existing);
    expect((await identity.sign({ kind: 30078, created_at: 1_700_000_000, tags: [], content: "{}" }, existing)).pubkey)
      .toBe(publicKey);
    expect(await identity.listOrderIds()).toHaveLength(ORDER_KEY_RETENTION + 1);
    await identity.destroy(existing);
    await identity.destroy(Object.keys(keys)[1]!);
    await identity.publicKey(fresh);
    expect(generate).toHaveBeenCalledOnce();
    expect(await identity.listOrderIds()).toHaveLength(ORDER_KEY_RETENTION);
  });

  it("migrates existing order keys without changing authority or keeping plaintext", async () => {
    const driver = new MemoryStorageDriver();
    const scalar = "01".repeat(32); // Offline test key only.
    await driver.set("granola.nostr.order-keys.v1", { version: 1, keys: { [ORDER_A]: scalar } });
    const before = await new MakerIdentity(driver).existingPublicKey(ORDER_A);
    expect(await new MakerIdentity(driver).publicKey(ORDER_A)).toBe(before);
    expect(await driver.get("granola.nostr.order-keys.v1")).toBeUndefined();
    expect(JSON.stringify(await driver.get("granola-order-keys.data.granola.nostr.order-keys.v1"))).not.toContain(scalar);
  });

  it("generates one stable key per active order and never shares keys", async () => {
    const driver = new MemoryStorageDriver();
    let next = 1;
    const identity = new MakerIdentity(driver, async (action) => action(), () =>
      new Uint8Array(32).fill(next++)
    );
    const first = await identity.publicKey(ORDER_A);
    expect(await identity.publicKey(ORDER_A)).toBe(first);
    expect(await identity.publicKey(ORDER_B)).not.toBe(first);
    expect(await identity.listOrderIds()).toEqual([ORDER_A, ORDER_B]);
    expect((await identity.listPublicKeys()).sort()).toEqual([first, await identity.publicKey(ORDER_B)].sort());
    expect(next).toBe(3);
  });

  it("signs with the exact order key and wipes borrowed bytes", async () => {
    const identity = new MakerIdentity(new MemoryStorageDriver(), async (action) => action(), () => new Uint8Array(32).fill(1));
    await identity.publicKey(ORDER_A);
    const signed = await identity.sign({ kind: 30078, created_at: 1_700_000_000, tags: [], content: "{}" }, ORDER_A);
    expect(signed.pubkey).toBe(await identity.publicKey(ORDER_A));
    const borrowed = await identity.useOrderSecretKey(ORDER_A, async (secret) => secret);
    expect([...borrowed]).toEqual(new Array(32).fill(0));
  });

  it("rejects corrupt order storage", async () => {
    const driver = new MemoryStorageDriver();
    await driver.set("granola.nostr.order-keys.v1", { version: 1, keys: { [ORDER_A]: "bad" } });
    await expect(new MakerIdentity(driver).listOrderIds()).rejects.toThrow("Order key storage is corrupt");
    await driver.set("granola.nostr.order-keys.v1", { version: 1, keys: {} });
    await new MakerIdentity(driver).listOrderIds();
  });

  it("erases a completed order key and generates a new key only on explicit reuse", async () => {
    let next = 1;
    const identity = new MakerIdentity(new MemoryStorageDriver(), async (action) => action(), () => new Uint8Array(32).fill(next++));
    const before = await identity.publicKey(ORDER_A);
    await identity.destroy(ORDER_A);
    expect(await identity.existingPublicKey(ORDER_A)).toBeUndefined();
    expect(await identity.publicKey(ORDER_A)).not.toBe(before);
  });
});
