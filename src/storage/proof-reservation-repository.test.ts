import { describe, expect, it } from "vitest";

import { MemoryStorageDriver } from "./wallet-repository.js";
import { ProofReservationRepository } from "./proof-reservation-repository.js";
import { TokenImportRepository } from "./token-import-repository.js";
import type { PreparedTokenReceive } from "../cashu/client.js";

const sessionA = "11".repeat(32);
const sessionB = "22".repeat(32);

describe("proof reservation repository", () => {
  const prepared = (id = sessionA): PreparedTokenReceive => ({
    version: 1, tokenHash: id, mintUrl: "https://mint.example", unit: "sat",
    preview: { amount: "1", fees: "0", keysetId: "00deadbeefcafeee", inputs: [JSON.stringify({
      amount: "1", id: "00deadbeefcafeee", secret: "synthetic-import-allocation", C: "synthetic-point"
    })] }
  });
  const allocation = {
    sessionId: sessionA, mintUrl: "https://mint.example", unit: "sat",
    proofSecrets: ["synthetic-import-allocation"], reservedAt: 1_800_000_000
  };

  it("keeps same-secret reservations independent through reload and repeated release", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new ProofReservationRepository(driver);
    const other = { ...allocation, mintUrl: "https://other.example" };
    await repository.reserve(0, allocation);
    await repository.reserve(1, other);
    const reopened = new ProofReservationRepository(driver);
    expect((await reopened.load()).reservations).toHaveLength(2);
    await reopened.release(2, allocation);
    await reopened.release(3, allocation);
    expect((await reopened.load()).reservations.map(item => item.mintUrl)).toEqual([other.mintUrl]);
    await new TokenImportRepository(driver).savePrepared(sessionA, "synthetic-import-token", prepared());
    expect((await reopened.load()).reservations).toHaveLength(2);
  });

  it("retains pending-import allocations across reload and cannot release or impersonate them", async () => {
    const driver = new MemoryStorageDriver();
    await new TokenImportRepository(driver).savePrepared(sessionA, "synthetic-import-token", prepared());
    const repository = new ProofReservationRepository(driver);
    expect((await repository.load()).reservations).toHaveLength(1);
    await expect(repository.reserve(0, allocation)).rejects.toThrow("already reserved");
    await repository.release(0, { mintUrl: "https://mint.example", sessionId: sessionA, proofSecrets: allocation.proofSecrets });
    expect((await new ProofReservationRepository(driver).load()).reservations).toHaveLength(1);
    await new TokenImportRepository(driver).savePrepared(sessionA, "synthetic-import-token", prepared());
    await expect(new TokenImportRepository(driver).savePrepared(sessionB, "other-import-token", prepared(sessionB)))
      .rejects.toThrow("already reserved");
    expect(await driver.get("granola.proof-reservations.v1")).toBeUndefined();
  });

  it.each([false, true])("serializes direct import/trade allocation races (import first: %s)", async importFirst => {
    const driver = new MemoryStorageDriver();
    const importer = () => new TokenImportRepository(driver).savePrepared(sessionA, "synthetic-import-token", prepared());
    const trader = () => new ProofReservationRepository(driver).reserve(0, allocation);
    const operations = importFirst ? [importer, trader] : [trader, importer];
    const results = await Promise.allSettled(operations.map(operation => operation()));
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((await new ProofReservationRepository(driver).load()).reservations).toHaveLength(1);
    expect(await new TokenImportRepository(driver).pending()).toHaveLength(importFirst ? 1 : 0);
  });

  it("encrypts reservation secrets and removes migrated plaintext", async () => {
    const driver = new MemoryStorageDriver();
    const initial = { version: 1, revision: 1, reservations: [{ sessionId: sessionA,
      mintUrl: "https://mint.example", unit: "sat", proofSecret: "offline-reservation-marker", reservedAt: 1_800_000_000 }] };
    await driver.set("granola.proof-reservations.v1", initial);
    expect(await new ProofReservationRepository(driver).load()).toEqual(initial);
    expect(await driver.get("granola.proof-reservations.v1")).toBeUndefined();
    expect(JSON.stringify(await driver.get("granola-proof-reservations.data.granola.proof-reservations.v1")))
      .not.toContain("offline-reservation-marker");
  });

  it("serializes direct competing reservations across repository instances", async () => {
    const driver = new MemoryStorageDriver();
    const repositories = [new ProofReservationRepository(driver), new ProofReservationRepository(driver)];
    const results = await Promise.allSettled(repositories.map((repository, index) => repository.reserve(0, {
      sessionId: index === 0 ? sessionA : sessionB,
      mintUrl: "https://mint.example", unit: "sat", proofSecrets: [`synthetic-${index}`], reservedAt: 1_800_000_000
    })));
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((await repositories[0]!.load()).reservations).toHaveLength(1);
    expect((results[1] as PromiseRejectedResult).reason.message).toMatch(/revision changed/i);
  });

  it("persists reservations and rejects a stale CAS revision under the wallet lock", async () => {
    const repository = new ProofReservationRepository(new MemoryStorageDriver());
    const firstRead = await repository.load();
    const staleRead = await repository.load();
    const reserved = await repository.reserve(firstRead.revision, {
      sessionId: sessionA,
      mintUrl: "https://mint.example",
      unit: "sat",
      proofSecrets: ["synthetic-proof-a"],
      reservedAt: 1_800_000_000
    });

    expect(reserved.revision).toBe(1);
    await expect(repository.reserve(staleRead.revision, {
      sessionId: sessionB,
      mintUrl: "https://mint.example",
      unit: "sat",
      proofSecrets: ["synthetic-proof-b"],
      reservedAt: 1_800_000_001
    })).rejects.toThrow(/revision changed/i);
    expect((await repository.load()).reservations).toHaveLength(1);
  });

  it("supports exact reserve and release retries without advancing revision", async () => {
    const repository = new ProofReservationRepository(new MemoryStorageDriver());
    const reserved = await repository.reserve(0, {
      sessionId: sessionA,
      mintUrl: "https://mint.example",
      unit: "sat",
      proofSecrets: ["synthetic-proof-a"],
      reservedAt: 1_800_000_000
    });
    const replayed = await repository.reserve(reserved.revision, {
      sessionId: sessionA,
      mintUrl: "https://mint.example",
      unit: "sat",
      proofSecrets: ["synthetic-proof-a"],
      reservedAt: 1_800_000_000
    });
    const released = await repository.release(replayed.revision, {
      mintUrl: "https://mint.example", sessionId: sessionA,
      proofSecrets: ["synthetic-proof-a"]
    });
    const releaseReplay = await repository.release(released.revision, {
      mintUrl: "https://mint.example", sessionId: sessionA,
      proofSecrets: ["synthetic-proof-a"]
    });

    expect(replayed.revision).toBe(1);
    expect(released.revision).toBe(2);
    expect(releaseReplay.revision).toBe(2);
  });

  it("fails closed on corrupt durable reservation state", async () => {
    const driver = new MemoryStorageDriver();
    await driver.set("granola.proof-reservations.v1", {
      version: 1,
      revision: 1,
      reservations: [{
        proofSecret: "",
        sessionId: "not-a-session",
        mintUrl: "http://mint.example",
        unit: "",
        reservedAt: -1
      }]
    });
    await expect(new ProofReservationRepository(driver).load())
      .rejects.toThrow(/corrupt/i);
  });
});
