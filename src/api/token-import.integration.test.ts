import { Amount, OutputData, getEncodedToken, type SwapPreview, type Proof } from "@cashu/cashu-ts";
import { describe, expect, it, vi } from "vitest";
import { CashuClient, tokenFingerprint, type TokenSummary } from "../cashu/client.js";
import { TOKEN_DECODE_LIMIT } from "../cashu/token-budget.js";
import { EncryptedStorageDriver } from "../storage/encrypted-storage.js";
import { addProofs, replaceProofs } from "../core/wallet.js";
import { TokenImportRepository } from "../storage/token-import-repository.js";
import { MemoryStorageDriver, WalletRepository } from "../storage/wallet-repository.js";
import { GranolaApi, QuoteRepository } from "./granola-api.js";
import { PublicOperationError } from "../core/public-error.js";
import { ProofReservationRepository } from "../storage/proof-reservation-repository.js";
import { unreservedPocket } from "../core/proof-reservations.js";

const mintUrl = "https://testnut.cashu.space";
const keysetId = "00deadbeefcafeee";
const generator = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const summary: TokenSummary = { mintUrl, unit: "sat", amount: "500" };
const token = "cashuBoffline-nonspendable-import-marker";
type Interruption = "checkpoint" | "before mint" | "after mint" | "local commit" | "after commit";

function setup(interruption?: Interruption) {
  const driver = new MemoryStorageDriver();
  const keyset = { id: keysetId, keys: { "250": generator } };
  let interrupted = false;
  let issued: NonNullable<SwapPreview["keepOutputs"]> | undefined;
  let badRestore: "partial" | "duplicate" | "wrong amount" | undefined;
  const savedOutputs: string[][] = [];
  const inputProof = { amount: Amount.from(500), id: keysetId, secret: crypto.randomUUID() as string, C: generator };
  const toProof = (output: NonNullable<SwapPreview["keepOutputs"]>[number]): Proof =>
    output.toProof({ id: keysetId, amount: output.blindedMessage.amount, C_: output.blindedMessage.B_ }, keyset);
  const originalSet = driver.set.bind(driver);
  vi.spyOn(driver, "set").mockImplementation(async (key, value) => {
    if (interruption === "checkpoint" && key.includes(".data.") && !interrupted) {
      interrupted = true;
      throw new Error("Simulated checkpoint interruption");
    }
    return originalSet(key, value);
  });
  const originalCommit = driver.setMany.bind(driver);
  vi.spyOn(driver, "setMany").mockImplementation(async entries => {
    if (!interrupted && entries.length === 2 && (interruption === "local commit" || interruption === "after commit")) {
      interrupted = true;
      if (interruption === "after commit") await originalCommit(entries);
      throw new Error("Simulated wallet commit interruption");
    }
    return originalCommit(entries);
  });
  const wallet = {
    getMintInfo: () => ({ isSupported: () => ({ supported: true }) }),
    prepareSwapToReceive: vi.fn(async () => ({
      amount: Amount.from(500), fees: Amount.from(0), keysetId,
      inputs: [inputProof],
      keepOutputs: [OutputData.createSingleRandomData(250, keysetId), OutputData.createSingleRandomData(250, keysetId)]
    })),
    completeSwap: vi.fn(async (preview: SwapPreview) => {
      const checkpoint = (await new TokenImportRepository(driver).pending())[0];
      // Compare only public blinded points; assertion failures cannot print secrets.
      const points = preview.keepOutputs!.map(output => output.blindedMessage.B_);
      expect(checkpoint?.prepared.preview.keepOutputs?.map(output => output.blindedMessage.B_)).toEqual(points);
      savedOutputs.push(points);
      if (issued) throw new Error("Input is already spent");
      if (!interrupted && interruption === "before mint") {
        interrupted = true;
        throw new Error("Simulated mint connection interruption");
      }
      issued = preview.keepOutputs;
      if (!interrupted && interruption === "after mint") {
        interrupted = true;
        throw new Error("Simulated lost mint response");
      }
      return { keep: issued!.map(toProof), send: [] };
    }),
    keyChain: { getKeyset: () => keyset },
    mint: {
      restore: vi.fn(async () => {
        if (!issued) return { outputs: [], signatures: [] };
        const restored = badRestore === "partial" ? issued.slice(0, 1)
          : badRestore === "duplicate" ? [issued[0]!, issued[0]!] : issued;
        return {
          outputs: restored.map(output => output.blindedMessage),
          signatures: restored.map(output => ({
            id: keysetId, amount: Amount.from(badRestore === "wrong amount" ? 1 : 250), C_: output.blindedMessage.B_
          }))
        };
      })
    }
  };
  const inspectToken = vi.fn(() => summary);
  const api = (storage = driver) => new GranolaApi(new WalletRepository(storage), new QuoteRepository(storage),
    Object.assign(new CashuClient(), { wallet: async () => wallet, inspectToken,
      inspectTokenInputs: () => ({ mintUrl, unit: "sat", proofs: [{ ...inputProof, amount: "500" }] }) }));
  return { driver, wallet, api, inspectToken, savedOutputs, didInterrupt: () => interrupted, setBadRestore: (value: typeof badRestore) => { badRestore = value; } };
}

describe("durable token imports", () => {
  it("rejects a newly oversized prepared manifest before mint submission", async () => {
    const h = setup();
    const preview = await h.wallet.prepareSwapToReceive();
    h.wallet.prepareSwapToReceive.mockResolvedValue({ ...preview,
      inputs: Array.from({ length: 9 }, (_, index) => ({
        amount: Amount.from(index === 8 ? 492 : 1), id: keysetId, secret: "x".repeat(60000) + index, C: generator
      })) });
    await expect(h.api().receiveToken(token)).rejects.toThrow("Resource limit");
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
    expect(await new TokenImportRepository(h.driver).pending()).toHaveLength(0);
  });

  it("recovers a legacy import larger than new admission limits from its exact checkpoint without decoding", async () => {
    const h = setup("after mint");
    await expect(h.api().receiveToken(token)).rejects.toBeInstanceOf(PublicOperationError);
    const record = (await new TokenImportRepository(h.driver).pending())[0]!;
    const oldToken = "cashuA" + "x".repeat(TOKEN_DECODE_LIMIT);
    const id = await tokenFingerprint(oldToken);
    await new EncryptedStorageDriver(h.driver, "granola-token-imports").set("granola.token-imports.v1", [{
      ...record, id, token: oldToken, prepared: { ...record.prepared, tokenHash: id }
    }]);
    h.inspectToken.mockClear();
    h.inspectToken.mockImplementation(() => { throw new Error("Legacy token must not be decoded again"); });
    const backup = await h.api().createRecoveryBackup();
    const target = new MemoryStorageDriver();
    await h.api(target).restoreRecoveryBackup(backup, "RESTORE GRANOLA RECOVERY BACKUP");
    await h.api(target).recoverTokenImports();
    expect((await h.api(target).getState()).wallet.balances[0]?.amount).toBe("500");
    expect(h.inspectToken).not.toHaveBeenCalled();
    expect(h.wallet.completeSwap).toHaveBeenCalledOnce();
    expect(h.wallet.prepareSwapToReceive).toHaveBeenCalledOnce();
  });

  it.each([false, true])("repairs legacy credited self-import inputs without calling the mint (outputs spent: %s)", async spent => {
    const h = setup();
    const preview = await h.wallet.prepareSwapToReceive();
    h.wallet.prepareSwapToReceive.mockResolvedValue(preview);
    await h.api().receiveToken(token);
    const repository = new WalletRepository(h.driver);
    const credited = await repository.load();
    // Reproduce the old add-only commit; outputs may have been spent elsewhere.
    const legacy = addProofs(credited, { mintUrl, unit: "sat",
      proofs: preview.inputs.map(proof => ({ ...proof, amount: proof.amount.toString() })) });
    await repository.save(legacy);
    if (spent) await repository.save(replaceProofs(legacy, { ...credited.pockets[0]!,
      spentSecrets: credited.pockets[0]!.proofs.map(proof => proof.secret), proofs: [] }));
    const calls = h.wallet.completeSwap.mock.calls.length;
    await h.api().receiveToken(token);
    expect((await h.api().getState()).wallet.balances.map(balance => balance.amount)).toEqual(spent ? [] : ["500"]);
    await h.api().receiveToken(token);
    expect(h.wallet.completeSwap).toHaveBeenCalledTimes(calls);
  });

  it.each([keysetId, "01" + "23".repeat(32)])("decodes legacy repair inputs offline with full or compact keyset IDs (%s)", id => {
    const client = new CashuClient();
    const encoded = getEncodedToken({ mint: mintUrl, unit: "sat", proofs: [
      { amount: Amount.from("9007199254740993"), id, secret: "synthetic-legacy-repair", C: generator }
    ] });
    const pocket = client.inspectTokenInputs(encoded, [{ amount: "9007199254740993", id,
      secret: "synthetic-legacy-repair", C: generator }]);
    expect(pocket.proofs[0]?.amount).toBe("9007199254740993");
    expect(pocket.proofs[0]?.id).toBe(id);
  });

  it("repairs only owned legacy inputs even when a mixed token has unknown compact keysets", () => {
    const owned = { amount: "1", id: keysetId, secret: "synthetic-owned-legacy", C: generator };
    const external = { ...owned, id: "01" + "45".repeat(32), secret: "synthetic-external-legacy" };
    const encoded = getEncodedToken({ mint: mintUrl, unit: "sat", proofs: [owned, external]
      .map(proof => ({ ...proof, amount: Amount.from(proof.amount) })) });
    const inputs = new CashuClient().inspectTokenInputs(encoded, [owned]);
    expect(inputs.proofs).toHaveLength(1);
    expect(inputs.proofs[0]?.secret === owned.secret).toBe(true);
  });

  it("rejects importing trade-reserved inputs before mint submission", async () => {
    const h = setup();
    const preview = await h.wallet.prepareSwapToReceive();
    h.wallet.prepareSwapToReceive.mockResolvedValue(preview);
    await new ProofReservationRepository(h.driver).reserve(0, {
      sessionId: "ab".repeat(32), mintUrl, unit: "sat",
      proofSecrets: preview.inputs.map(proof => proof.secret), reservedAt: 1_800_000_000
    });
    await expect(h.api().receiveToken(token)).rejects.toThrow("already reserved");
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
    expect(await new TokenImportRepository(h.driver).pending()).toHaveLength(0);
  });

  it("excludes a pending import's owned inputs from funding after reload, then releases them at credit", async () => {
    const h = setup("before mint");
    const preview = await h.wallet.prepareSwapToReceive();
    h.wallet.prepareSwapToReceive.mockResolvedValue(preview);
    const repository = new WalletRepository(h.driver);
    await repository.save(addProofs(await repository.load(), { mintUrl, unit: "sat",
      proofs: preview.inputs.map(proof => ({ ...proof, amount: proof.amount.toString() })) }));
    await expect(h.api().receiveToken(token)).rejects.toBeInstanceOf(PublicOperationError);
    const wallet = await repository.load();
    const reservations = await new ProofReservationRepository(h.driver).load();
    expect(() => unreservedPocket(wallet, reservations, mintUrl, "sat")).toThrow("no unreserved proofs");
    await h.api().recoverTokenImports();
    expect((await new ProofReservationRepository(h.driver).load()).reservations).toHaveLength(0);
    expect(unreservedPocket(await repository.load(), await new ProofReservationRepository(h.driver).load(), mintUrl, "sat").proofs)
      .toHaveLength(2);
  });

  it.each([undefined, "before mint", "after mint", "local commit", "after commit"] as const)(
    "replaces wallet-owned inputs in a mixed import after %s", async interruption => {
      const h = setup(interruption);
      const inputs = [
        { amount: Amount.from(250), id: keysetId, secret: "synthetic-owned-import", C: generator },
        { amount: Amount.from(250), id: keysetId, secret: "synthetic-external-import", C: generator }
      ];
      const prepare = h.wallet.prepareSwapToReceive.getMockImplementation()!;
      h.wallet.prepareSwapToReceive.mockImplementation(async () => ({ ...(await prepare()), inputs }));
      const repository = new WalletRepository(h.driver);
      await repository.save(addProofs(await repository.load(), {
        mintUrl, unit: "sat", proofs: [
          { ...inputs[0]!, amount: "250", dleq: { synthetic: true } },
          { ...inputs[0]!, amount: "10", secret: "synthetic-untouched-import" }
        ]
      }));
      if (interruption) {
        await expect(h.api().receiveToken(token)).rejects.toBeInstanceOf(PublicOperationError);
        await h.api().recoverTokenImports();
      } else await h.api().receiveToken(token);
      const state = await repository.load();
      expect(state.pockets.flatMap(pocket => pocket.proofs).some(proof => proof.secret === inputs[0]!.secret)).toBe(false);
      expect((await h.api().getState()).wallet.balances).toEqual([
        { unit: "sat", amount: "510", mintCount: 1, proofCount: 3 }
      ]);
      await h.api().receiveToken(token);
      expect((await h.api().getState()).wallet.balances[0]?.amount).toBe("510");
      expect(h.wallet.prepareSwapToReceive).toHaveBeenCalledOnce();
    }
  );

  it("recovers a lost mint response from a full backup after deleting the original profile", async () => {
    const h = setup("after mint");
    await expect(h.api().receiveToken(token)).rejects.toBeInstanceOf(PublicOperationError);
    expect(h.didInterrupt()).toBe(true);
    const points = (await new TokenImportRepository(h.driver).pending())[0]!.prepared.preview.keepOutputs!.map(output => output.blindedMessage.B_);
    const backup = await h.api().createRecoveryBackup();
    await h.api().resetProfile(`RESET GRANOLA PROFILE ${backup.fingerprint.slice(0, 12)}`, backup);
    const target = new MemoryStorageDriver();
    const restored = h.api(target);
    await restored.restoreRecoveryBackup(JSON.parse(JSON.stringify(backup)), "RESTORE GRANOLA RECOVERY BACKUP");
    expect((await new TokenImportRepository(target).pending())[0]!.prepared.preview.keepOutputs!.map(output => output.blindedMessage.B_)).toEqual(points);
    await restored.recoverTokenImports();
    expect((await restored.getState()).wallet.balances).toEqual([{ unit: "sat", amount: "500", mintCount: 1, proofCount: 2 }]);
    expect(h.wallet.prepareSwapToReceive).toHaveBeenCalledTimes(1);
    expect(h.wallet.completeSwap).toHaveBeenCalledTimes(1);
  });

  it.each(["checkpoint", "before mint", "after mint", "local commit", "after commit"] as const)(
    "recovers exact outputs after an interruption at %s", async interruption => {
      const h = setup(interruption);
      await expect(h.api().receiveToken(token)).rejects.toBeInstanceOf(PublicOperationError);
      expect(h.didInterrupt()).toBe(true);
      if (interruption !== "after commit") expect((await h.api().getState()).wallet.balances).toEqual([]);
      if (interruption === "checkpoint") {
        expect(h.wallet.completeSwap).not.toHaveBeenCalled();
        await h.api().receiveToken(token);
      } else {
        await h.api().recoverTokenImports();
      }
      expect((await h.api().getState()).wallet.balances).toEqual([
        { unit: "sat", amount: "500", mintCount: 1, proofCount: 2 }
      ]);
      expect(await new TokenImportRepository(h.driver).pending()).toEqual([]);
      if (interruption === "before mint") expect(h.savedOutputs[0]).toEqual(h.savedOutputs[1]);
      expect(h.wallet.prepareSwapToReceive).toHaveBeenCalledTimes(interruption === "checkpoint" ? 2 : 1);
      expect(h.wallet.completeSwap).toHaveBeenCalledTimes(interruption === "before mint" ? 2 : 1);
      const before = h.wallet.completeSwap.mock.calls.length;
      await h.api().receiveToken(token);
      expect(h.wallet.completeSwap).toHaveBeenCalledTimes(before);
      const repository = new WalletRepository(h.driver);
      const funded = await repository.load();
      await repository.save(replaceProofs(funded, {
        ...funded.pockets[0]!, spentSecrets: funded.pockets[0]!.proofs.map(proof => proof.secret), proofs: []
      }));
      expect((await h.api().receiveToken(token)).wallet.balances).toEqual([]);
    }
  );

  it.each(["partial", "duplicate", "wrong amount"] as const)("keeps a %s restore pending without resubmitting spent inputs", async bad => {
    const h = setup("after mint");
    await expect(h.api().receiveToken(token)).rejects.toBeInstanceOf(PublicOperationError);
    expect(h.didInterrupt()).toBe(true);
    h.setBadRestore(bad);
    await expect(h.api().recoverTokenImports()).rejects.toThrow("still pending");
    expect((await h.api().getState()).wallet.balances).toEqual([]);
    expect(h.wallet.completeSwap).toHaveBeenCalledOnce();
    expect(await new TokenImportRepository(h.driver).pending()).toHaveLength(1);
    h.setBadRestore(undefined);
    await h.api().recoverTokenImports();
    expect((await h.api().getState()).wallet.balances[0]?.amount).toBe("500");
  });

  it("serializes duplicate requests across API instances and credits once", async () => {
    const h = setup();
    await Promise.all([h.api().receiveToken(token), h.api().receiveToken(token)]);
    expect(h.wallet.completeSwap).toHaveBeenCalledOnce();
    expect((await h.api().getState()).wallet.balances[0]?.amount).toBe("500");
  });

  it("encrypts pending token/output material and prevents wallet clearing while it is needed", async () => {
    const h = setup("after mint");
    await expect(h.api().receiveToken(token)).rejects.toBeInstanceOf(PublicOperationError);
    expect(h.didInterrupt()).toBe(true);
    const raw = await h.driver.get("granola-token-imports.data.granola.token-imports.v1");
    expect(JSON.stringify(raw).includes(token)).toBe(false);
    expect(raw).toHaveProperty("ciphertext");
    await expect(h.api().clearWallet("DELETE TEST WALLET")).rejects.toThrow("Recover pending token imports");
    expect(await new TokenImportRepository(h.driver).pending()).toHaveLength(1);
  });
});
