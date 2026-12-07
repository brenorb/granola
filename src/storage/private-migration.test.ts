import { describe, expect, it, vi } from "vitest";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { loadPrivateValue } from "./private-migration.js";
import { MemoryStorageDriver } from "./wallet-repository.js";

const value = { bearer: "synthetic-private-migration-marker" };
const validate = (candidate: unknown) => { if (!candidate || typeof candidate !== "object") throw new Error("corrupt private state"); };

describe("private storage migration", () => {
  it("verifies the JSON representation of optional undefined fields before deleting plaintext", async () => {
    const raw = new MemoryStorageDriver();
    const encrypted = new EncryptedStorageDriver(raw, "migration-test");
    await raw.set("legacy", { ...value, optional: undefined });
    const loaded = await loadPrivateValue(encrypted, raw, "legacy", validate);
    expect(loaded).toEqual(value);
    expect(await raw.get("legacy")).toBeUndefined();
  });

  it.each(["write", "verify", "cleanup"])("retains recovery data across an interrupted %s", async interruption => {
    const raw = new MemoryStorageDriver();
    const encrypted = new EncryptedStorageDriver(raw, "migration-test");
    await raw.set("legacy", value);
    const interrupted = new Error("simulated storage interruption");
    if (interruption === "write") vi.spyOn(encrypted, "set").mockRejectedValueOnce(interrupted);
    if (interruption === "verify") vi.spyOn(encrypted, "get").mockResolvedValueOnce(undefined).mockRejectedValueOnce(interrupted);
    if (interruption === "cleanup") vi.spyOn(raw, "deleteIfUnchanged").mockRejectedValueOnce(interrupted);
    await expect(loadPrivateValue(encrypted, raw, "legacy", validate)).rejects.toThrow("simulated storage interruption");
    expect(await raw.get("legacy")).toEqual(value);
    const reloaded = new EncryptedStorageDriver(raw, "migration-test");
    expect(await loadPrivateValue(reloaded, raw, "legacy", validate)).toEqual(value);
    expect(await raw.get("legacy")).toBeUndefined();
    expect(JSON.stringify(await raw.get("migration-test.data.legacy"))).not.toContain(value.bearer);
  });

  it("refuses to delete plaintext when durable readback differs", async () => {
    const raw = new MemoryStorageDriver();
    const encrypted = new EncryptedStorageDriver(raw, "migration-test");
    await raw.set("legacy", value);
    vi.spyOn(encrypted, "get").mockResolvedValueOnce(undefined).mockResolvedValueOnce({ bearer: "wrong copy" });
    await expect(loadPrivateValue(encrypted, raw, "legacy", validate)).rejects.toThrow("verification failed");
    expect(await raw.get("legacy")).toEqual(value);
  });

  it("preserves both copies when an old client writes after migration", async () => {
    const raw = new MemoryStorageDriver();
    const encrypted = new EncryptedStorageDriver(raw, "migration-test");
    await encrypted.set("legacy", value);
    const divergent = { bearer: "synthetic-new-credit-marker" };
    await raw.set("legacy", divergent);
    await expect(loadPrivateValue(encrypted, raw, "legacy", validate)).rejects.toThrow("migration conflict");
    expect(await raw.get("legacy")).toEqual(divergent);
    expect(await encrypted.get("legacy")).toEqual(value);
  });

  it("checks the plaintext again inside atomic cleanup", async () => {
    const raw = new MemoryStorageDriver();
    const encrypted = new EncryptedStorageDriver(raw, "migration-test");
    await raw.set("legacy", value);
    const remove = raw.deleteIfUnchanged.bind(raw);
    vi.spyOn(raw, "deleteIfUnchanged").mockImplementationOnce(async (key, expected) => {
      await raw.set(key, { bearer: "synthetic-racing-credit-marker" });
      return remove(key, expected);
    });
    await expect(loadPrivateValue(encrypted, raw, "legacy", validate)).rejects.toThrow("migration conflict");
    expect(await raw.get("legacy")).toEqual({ bearer: "synthetic-racing-credit-marker" });
    expect(await encrypted.get("legacy")).toEqual(value);
  });

  it("requires atomic cleanup from custom legacy drivers", async () => {
    const raw = new MemoryStorageDriver();
    await raw.set("legacy", value);
    const legacy = { get: raw.get.bind(raw), set: raw.set.bind(raw), delete: vi.fn() };
    const encrypted = new EncryptedStorageDriver(raw, "migration-test");
    await expect(loadPrivateValue(encrypted, legacy, "legacy", validate)).rejects.toThrow("requires atomic cleanup");
    expect(legacy.delete).not.toHaveBeenCalled();
    expect(await raw.get("legacy")).toEqual(value);
    expect(await encrypted.get("legacy")).toEqual(value);
  });
});
