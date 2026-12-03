import { OutputData } from "@cashu/cashu-ts";
import { describe, expect, it } from "vitest";
import type { PreparedTokenReceive } from "../cashu/client.js";
import { addProofs } from "../core/wallet.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { TokenImportRepository, TOKEN_IMPORT_RETENTION } from "./token-import-repository.js";
import { IMPORTS_KEY, loadTokenImports } from "./token-import-state.js";
import { MemoryStorageDriver, WalletRepository } from "./wallet-repository.js";

const mintUrl = "https://mint.example";
const keysetId = "00deadbeefcafeee";
const C = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const token = "synthetic-retention-token";
const id = (index: number) => index.toString(16).padStart(64, "0");
function prepared(index: number): PreparedTokenReceive {
  return { version: 1, tokenHash: id(index), mintUrl, unit: "sat", preview: {
    amount: "1", fees: "0", keysetId,
    inputs: [JSON.stringify({ amount: "1", id: keysetId, secret: `synthetic-retention-input-${index}`, C })],
    keepOutputs: [OutputData.serialize(OutputData.createSingleRandomData(1, keysetId))]
  } };
}

describe("token import admission retention", () => {
  it("retains every completion receipt at capacity while allowing exact retries and pending credit", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new TokenImportRepository(driver);
    const checkpoint = prepared(TOKEN_IMPORT_RETENTION.records);
    const records = Array.from({ length: TOKEN_IMPORT_RETENTION.records - 1 }, (_, index) => ({
      id: id(index + 1), status: "credited"
    }));
    await new EncryptedStorageDriver(driver, "granola-token-imports").set(IMPORTS_KEY, [
      ...records, { id: checkpoint.tokenHash, status: "prepared", token, prepared: checkpoint }
    ]);
    await expect(repository.savePrepared(id(10000), token, prepared(10000))).rejects.toThrow("Resource limit");
    await repository.savePrepared(checkpoint.tokenHash, token, checkpoint);
    const wallet = new WalletRepository(driver);
    await repository.credit(checkpoint.tokenHash, wallet, addProofs(await wallet.load(), {
      mintUrl, unit: "sat", proofs: [{ amount: "1", id: keysetId, secret: "synthetic-retention-output", C }]
    }));
    const stored = await loadTokenImports(driver);
    expect(stored).toHaveLength(TOKEN_IMPORT_RETENTION.records);
    expect(stored.every(record => record.status === "credited")).toBe(true);
    expect(stored.map(record => record.id)).toEqual([...records.map(record => record.id), checkpoint.tokenHash]);
  });

  it("limits unresolved imports while a completed journal frees a pending slot", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new TokenImportRepository(driver);
    for (let index = 1; index <= TOKEN_IMPORT_RETENTION.pending; index++) {
      await repository.savePrepared(id(index), token, prepared(index));
    }
    await expect(repository.savePrepared(id(100), token, prepared(100))).rejects.toThrow("Resource limit");
    expect(await repository.pending()).toHaveLength(TOKEN_IMPORT_RETENTION.pending);
    const wallet = new WalletRepository(driver);
    await repository.credit(id(1), wallet, await wallet.load());
    await repository.savePrepared(id(100), token, prepared(100));
    expect(await repository.pending()).toHaveLength(TOKEN_IMPORT_RETENTION.pending);
    expect((await repository.get(id(1)))?.status).toBe("credited");
  });

  it("rejects an oversized new manifest but keeps an identical historical checkpoint recoverable", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new TokenImportRepository(driver);
    const checkpoint = prepared(1);
    checkpoint.preview.inputs = Array.from({ length: 9 }, (_, index) => JSON.stringify({
      amount: "1", id: keysetId, secret: "x".repeat(60000) + index, C
    }));
    await expect(repository.savePrepared(id(1), token, checkpoint)).rejects.toThrow("Resource limit");
    expect(await repository.pending()).toHaveLength(0);
    await new EncryptedStorageDriver(driver, "granola-token-imports").set(IMPORTS_KEY, [
      { id: id(1), status: "prepared", token, prepared: checkpoint }
    ]);
    await repository.savePrepared(id(1), token, checkpoint);
    const wallet = new WalletRepository(driver);
    await repository.credit(id(1), wallet, await wallet.load());
    expect((await repository.get(id(1)))?.status).toBe("credited");
  });

  it("charges retained oversized legacy material against new admission without deleting it", async () => {
    const driver = new MemoryStorageDriver();
    const checkpoint = prepared(1);
    const oldToken = "x".repeat(TOKEN_IMPORT_RETENTION.bytes - 4096);
    await new EncryptedStorageDriver(driver, "granola-token-imports").set(IMPORTS_KEY, [
      { id: id(1), status: "prepared", token: oldToken, prepared: checkpoint }
    ]);
    const repository = new TokenImportRepository(driver);
    await expect(repository.savePrepared(id(2), token, prepared(2))).rejects.toThrow("Resource limit");
    expect((await repository.pending())[0]?.token.length).toBe(oldToken.length);
    await repository.savePrepared(id(1), oldToken, checkpoint);
  });
});
