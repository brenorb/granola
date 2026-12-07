import { OutputData } from "@cashu/cashu-ts";
import { getPublicKey } from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";
import { QuoteRepository } from "../api/granola-api.js";
import { tokenFingerprint } from "../cashu/client.js";
import { addProofs, createEmptyWallet } from "../core/wallet.js";
import { MakerIdentity } from "../nostr/identity.js";
import { createOrderState } from "../order/model.js";
import { createProjectionTemplate } from "../order/events.js";
import { createTakerSession } from "../trade/session-factory.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { ProfileRecoveryRepository } from "./profile-recovery.js";
import { ProofReservationRepository } from "./proof-reservation-repository.js";
import { TradeSessionRepository } from "./trade-session.js";
import { TokenImportRepository } from "./token-import-repository.js";
import { OrderOutboxRepository, canonicalOrderPublicationCompatibility } from "./order-outbox.js";
import { MemoryStorageDriver, WalletRepository } from "./wallet-repository.js";

const now = 1_800_000_000;
const orderId = "11111111-1111-4111-8111-111111111111";
const keysetId = "00deadbeefcafeee";
const mintUrl = "https://mint-recovery.invalid";
const quoteMint = "https://quote-recovery.invalid";

async function profile() {
  const raw = new MemoryStorageDriver();
  const identity = new MakerIdentity(raw);
  const maker = await identity.publicKey(orderId);
  const state = createOrderState({ orderId, createdAt: now - 100, expiresAt: now + 4000,
    side: "sell", baseUnit: "sat", quoteUnit: "usd", amount: "1000", priceCentsPerBtc: "2000000",
    offered: { mint: mintUrl, unit: "sat" }, requested: { unit: "usd", acceptableMints: [quoteMint] } });
  const projection = await identity.sign(await createProjectionTemplate(state, maker), orderId);
  await new OrderOutboxRepository(raw).ensureStaged({ operation: "create", orderId,
    address: `30078:${maker}:granola:order:v1:${orderId}`, expectedProjectionId: null, expectedRevision: null,
    compatibility: canonicalOrderPublicationCompatibility({ operation: "create", state }), state, evidence: null, createdAt: state.created_at
  }, async () => ({ schema: "granola/order-publication/v1", state, projection, receipts: [] }));
  const record = { address: `30078:${maker}:granola:order:v1:${orderId}`, eventId: projection.id,
    makerPubkey: maker, verified: true, state };
  const session = await createTakerSession({ order: record, expectedOrderProjectionId: record.eventId,
    expectedOrderRevision: "0", fillBaseAmount: "1000", clocks: { localNow: now, baseMintNow: now, quoteMintNow: now },
    market: { baseMint: mintUrl, baseUnit: "sat", baseKeyset: keysetId, quoteMint, quoteUnit: "usd", quoteKeyset: "00deadbeefcafeff" } });
  await new TradeSessionRepository(raw).createTakerForRequest({ requestId: "22222222-2222-4222-8222-222222222222",
    address: record.address, expectedProjectionId: record.eventId, expectedRevision: "0", fillBaseAmount: "1000" }, session);
  await new WalletRepository(raw).save(addProofs(createEmptyWallet(), { mintUrl, unit: "sat",
    proofs: [{ id: keysetId, amount: "1000", secret: "offline-recovery-wallet-marker", C: "offline-signature" }] }));
  await new ProofReservationRepository(raw).reserve(0, { sessionId: session.sessionId, mintUrl, unit: "sat",
    proofSecrets: ["offline-recovery-wallet-marker"], reservedAt: now });
  const output = OutputData.serialize(OutputData.createSingleRandomData(1000, keysetId));
  await new QuoteRepository(raw).save([{ ref: "local-ref", quote: { quoteId: "offline-funding-id", request: "offline-invoice",
    mintUrl, unit: "sat", amount: "1000", expiry: now + 300, state: "PAID" }, prepared: { keysetId, outputs: [output] } }]);
  const token = "cashuBoffline-pending-import-marker";
  const tokenHash = await tokenFingerprint(token);
  await new TokenImportRepository(raw).savePrepared(tokenHash, token, { version: 1, tokenHash, mintUrl, unit: "sat",
    preview: { amount: "1000", fees: "0", keysetId, inputs: [JSON.stringify({ amount: "1000", id: keysetId,
      secret: "offline-import-input-marker", C: "offline-signature" })], keepOutputs: [output] } });
  return { raw, session, maker, output, recovery: new ProfileRecoveryRepository(raw) };
}

describe("full profile recovery", () => {
  it("preserves divergent plaintext and ciphertext through load, backup and reset attempts", async () => {
    const raw = new MemoryStorageDriver();
    const wallet = new WalletRepository(raw);
    const state = (marker: string) => addProofs(createEmptyWallet(), { mintUrl, unit: "sat",
      proofs: [{ amount: "1", id: keysetId, secret: marker, C: "offline-signature" }] });
    const encryptedState = state("synthetic-encrypted-credit");
    const legacyState = state("synthetic-legacy-credit");
    await wallet.save(encryptedState);
    await raw.set("granola.wallet.v1", legacyState);
    const recovery = new ProfileRecoveryRepository(raw);
    for (const operation of [() => wallet.load(), () => wallet.save(legacyState), () => recovery.status(),
      () => recovery.createBackup(), () => recovery.clearWallet("DELETE TEST WALLET"),
      () => recovery.reset("RESET GRANOLA PROFILE")]) {
      await expect(operation()).rejects.toThrow("migration conflict");
      expect(await raw.get("granola.wallet.v1")).toEqual(legacyState);
      expect(await new EncryptedStorageDriver(raw, "granola-wallet").get("granola.wallet.v1")).toEqual(encryptedState);
      expect(raw.invalidationSignal.aborted).toBe(false);
    }
  });

  it("restores private keys, exact funding outputs, request bindings, wallet and reservations into an empty encrypted profile", async () => {
    const source = await profile();
    const backup = await source.recovery.createBackup();
    const restored = new MemoryStorageDriver();
    const recovery = new ProfileRecoveryRepository(restored);
    await recovery.restore(JSON.parse(JSON.stringify(backup)), "RESTORE GRANOLA RECOVERY BACKUP");
    expect((await recovery.createBackup()).fingerprint).toBe(backup.fingerprint);
    expect(await new MakerIdentity(restored).publicKey(orderId)).toBe(source.maker);
    const recovered = (await new TradeSessionRepository(restored).get(source.session.sessionId))!;
    expect(recovered.privateState.refundPrivateKey === source.session.privateState.refundPrivateKey).toBe(true);
    expect(getPublicKey(Uint8Array.from(recovered.privateState.nostrPrivateKey.match(/../g)!, part => parseInt(part, 16))))
      .toBe(getPublicKey(Uint8Array.from(source.session.privateState.nostrPrivateKey.match(/../g)!, part => parseInt(part, 16))));
    expect((await new QuoteRepository(restored).load())[0]!.prepared!.outputs[0]!.blindedMessage.B_).toBe(source.output.blindedMessage.B_);
    expect((await new OrderOutboxRepository(restored).list())[0]!.publication.projection.id).toBe(source.session.offeredProjectionId);
    expect((await recovery.status())).toMatchObject({ activeTrades: 1, reservedProofs: 2, orderKeys: 1, pendingFunding: 1,
      pendingImports: 1, pendingPublications: 1, walletProofs: 1, canErase: false });
    expect(await restored.get("granola.wallet.v1")).toBeUndefined();
    expect(JSON.stringify(await restored.entries())).not.toContain("offline-recovery-wallet-marker");
  });

  it.each(["granola.trade-sessions.v2", "granola.quotes.v1", "granola.proof-reservations.v1",
    "granola.nostr.order-keys.v1", "granola.token-imports.v1", "granola.order-outbox.v3"])("blocks deletion for %s even without any other obligation", async key => {
    const source = await profile();
    const archive = await source.recovery.createBackup();
    const value = archive.entries.find(([entryKey]) => entryKey === key)![1];
    const raw = new MemoryStorageDriver();
    await raw.set(key, value);
    const recovery = new ProfileRecoveryRepository(raw);
    expect((await recovery.status()).canErase).toBe(false);
    await expect(recovery.clearWallet("DELETE TEST WALLET")).rejects.toThrow("Recover pending");
    await expect(recovery.reset("RESET GRANOLA PROFILE")).rejects.toThrow("current full recovery backup");
    expect(raw.invalidationSignal.aborted).toBe(false);
  });

  it("blocks active profile deletion without the current archive and exact state-aware confirmation", async () => {
    const source = await profile();
    const archive = await source.recovery.createBackup();
    await expect(source.recovery.clearWallet("DELETE TEST WALLET")).rejects.toThrow("Recover pending");
    await expect(source.recovery.reset("RESET GRANOLA PROFILE")).rejects.toThrow("current full recovery backup");
    await expect(source.recovery.reset("RESET GRANOLA PROFILE", archive)).rejects.toThrow("profile-specific");
    expect((await source.recovery.status()).fingerprint).toBe(archive.fingerprint);
    await source.recovery.reset(`RESET GRANOLA PROFILE ${archive.fingerprint.slice(0, 12)}`, archive);
    expect(source.raw.invalidationSignal.aborted).toBe(true);
  });

  it("rejects a stale backup before deletion when state changed after download", async () => {
    const source = await profile();
    const archive = await source.recovery.createBackup();
    await new MakerIdentity(source.raw).publicKey("33333333-3333-4333-8333-333333333333");
    await expect(source.recovery.reset(`RESET GRANOLA PROFILE ${archive.fingerprint.slice(0, 12)}`, archive))
      .rejects.toThrow("current full recovery backup");
    expect(source.raw.invalidationSignal.aborted).toBe(false);
    expect((await new MakerIdentity(source.raw).listOrderIds()).length).toBe(2);
  });

  it("never merges an archive over an existing wallet and retries a failed atomic restore", async () => {
    const source = await profile();
    const archive = await source.recovery.createBackup();
    await expect(source.recovery.restore(archive, "RESTORE GRANOLA RECOVERY BACKUP")).rejects.toThrow("empty wallet profile");
    expect((await source.recovery.status()).fingerprint).toBe(archive.fingerprint);
    const target = new MemoryStorageDriver();
    const restore = new ProfileRecoveryRepository(target);
    const commit = vi.spyOn(target, "setManyIf").mockRejectedValueOnce(new Error("simulated commit failure"));
    await expect(restore.restore(archive, "RESTORE GRANOLA RECOVERY BACKUP")).rejects.toThrow("simulated commit failure");
    expect((await new WalletRepository(target).load()).pockets).toEqual([]);
    await restore.restore(archive, "RESTORE GRANOLA RECOVERY BACKUP");
    expect(commit).toHaveBeenCalledTimes(2);
    expect((await restore.createBackup()).fingerprint).toBe(archive.fingerprint);
  });

  it("rejects edited or corrupt archives and preserves unknown future profile data", async () => {
    const source = await profile();
    const archive = await source.recovery.createBackup();
    archive.entries.pop();
    await expect(new ProfileRecoveryRepository(new MemoryStorageDriver()).restore(archive, "RESTORE GRANOLA RECOVERY BACKUP"))
      .rejects.toThrow("integrity");
    await source.raw.set("future-private-recovery", { marker: "offline-unknown-marker" });
    await expect(source.recovery.createBackup()).rejects.toThrow("unsupported recovery data");
    await expect(source.recovery.reset("RESET GRANOLA PROFILE")).rejects.toThrow("unsupported recovery data");
    expect(source.raw.invalidationSignal.aborted).toBe(false);
  });

  it("exports legacy and encrypted profiles into the same portable logical format", async () => {
    const raw = new MemoryStorageDriver();
    const state = addProofs(createEmptyWallet(), { mintUrl, unit: "sat",
      proofs: [{ amount: "1", id: keysetId, secret: "offline-legacy-marker", C: "offline-signature" }] });
    state.pockets[0]!.proofs[0]!.dleq = undefined;
    await raw.set("granola.wallet.v1", state);
    const recovery = new ProfileRecoveryRepository(raw);
    const before = await recovery.createBackup();
    await new WalletRepository(raw).load();
    expect((await recovery.createBackup()).fingerprint).toBe(before.fingerprint);
    await raw.set("granola-wallet.data.granola.wallet.v1", { version: 1, iv: [], ciphertext: [] });
    await expect(recovery.createBackup()).rejects.toThrow("corrupt");
    expect(await new EncryptedStorageDriver(raw, "granola-wallet").get("nonexistent")).toBeUndefined();
  });
});
