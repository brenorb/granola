import { describe, expect, it, vi } from "vitest";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";

import { MemoryStorageDriver } from "../storage/wallet-repository.js";
import { MakerIdentity } from "./identity.js";
import { EncryptedStorageDriver } from "../storage/encrypted-storage.js";

const ORDER_A = "11111111-1111-4111-8111-111111111111";
const ORDER_B = "22222222-2222-4222-8222-222222222222";

describe("ephemeral maker order identity", () => {
  it("matches fresh authority reads through 1,024 encrypted replacements and restores", async () => {
    const raw = new MemoryStorageDriver();
    const warm = new MakerIdentity(raw);
    const writer = new EncryptedStorageDriver(raw, "granola-order-keys");
    const store = "granola.nostr.order-keys.v1";
    const read = (identity: MakerIdentity) => identity.listOrderAuthorities()
      .then(keys => [...keys], () => null);
    for (let i = 0; i < 128; i++) {
      const id = i.toString(16).padStart(8, "0") + "-1111-4111-8111-111111111111";
      const key = generateSecretKey();
      const pubkey = getPublicKey(key);
      const encoded = Array.from(key, b => b.toString(16).padStart(2, "0")).join("");
      key.fill(0);
      const valid = { version: 1, keys: { [id]: encoded } };
      await writer.set(store, valid);
      (await warm.listOrderAuthorities()).clear();
      const cases = [
        valid, { version: 1, keys: {} }, { version: 1, keys: { [ORDER_B]: encoded } },
        { version: 1, keys: { [id]: "invalid" } }, { version: 2, keys: valid.keys },
        { version: 1, keys: { ...valid.keys, invalid: encoded } },
        { version: 1, keys: { [id]: "0".repeat(64) } }, valid
      ];
      for (const [index, next] of cases.entries()) {
        await writer.set(store, next);
        const expected = index === 1 ? [] : index >= 3 && index <= 6 ? null :
          [[index === 2 ? ORDER_B : id, pubkey]];
        const label = `authority ${i}/${index}`;
        expect(await read(warm), label).toEqual(expected);
        expect(await read(new MakerIdentity(raw)), label).toEqual(expected);
      }
      const signed = await warm.sign({ kind: 30078, created_at: 1_700_000_000, tags: [], content: "{}" }, id);
      expect(signed.pubkey === pubkey && verifyEvent(structuredClone(signed))).toBe(true);
    }
  }, 60_000);

  it("creates fresh authorities beyond the former lifetime cap while retaining old signing keys", async () => {
    const driver = new MemoryStorageDriver();
    const keys = Object.fromEntries(Array.from({ length: 129 }, (_, index) => [
      `${(index + 1).toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`,
      (index + 1).toString(16).padStart(64, "0") // Deterministic offline test scalars only.
    ]));
    await new EncryptedStorageDriver(driver, "granola-order-keys").set("granola.nostr.order-keys.v1", { version: 1, keys });
    const generate = vi.fn(() => new Uint8Array(32).fill(127));
    const identity = new MakerIdentity(driver, undefined, generate);
    const fresh = "ffffffff-1111-4111-8111-111111111111";
    await identity.publicKey(fresh);
    expect(generate).toHaveBeenCalledOnce();
    const existing = Object.keys(keys)[0]!;
    const publicKey = await identity.publicKey(existing);
    expect((await identity.sign({ kind: 30078, created_at: 1_700_000_000, tags: [], content: "{}" }, existing)).pubkey)
      .toBe(publicKey);
    expect(await identity.listOrderIds()).toHaveLength(Object.keys(keys).length + 1);
    await identity.destroy(existing);
    await identity.destroy(Object.keys(keys)[1]!);
    await identity.publicKey(fresh);
    expect(generate).toHaveBeenCalledOnce();
    expect(await identity.listOrderIds()).toHaveLength(Object.keys(keys).length - 1);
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

  it("refreshes derived authorities after another tab replaces a key or corrupts the store", async () => {
    const raw = new MemoryStorageDriver();
    const first = new MakerIdentity(raw);
    const other = new MakerIdentity(raw);
    const old = await first.publicKey(ORDER_A);
    (await first.listOrderAuthorities()).clear();
    expect(await first.existingPublicKey(ORDER_A)).toBe(old);
    await other.destroy(ORDER_A);
    expect(await first.listPublicKeys()).toEqual([]);
    const next = await other.publicKey(ORDER_A);
    expect(next).not.toBe(old);
    expect(await first.listPublicKeys()).toEqual([next]);
    const encrypted = new EncryptedStorageDriver(raw, "granola-order-keys");
    await encrypted.set("granola.nostr.order-keys.v1", { version: 1, keys: { [ORDER_A]: "0".repeat(64) } });
    await expect(first.listOrderAuthorities()).rejects.toThrow("Order key storage is corrupt");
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
