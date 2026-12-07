import {
  Amount,
  CheckStateEnum,
  OutputData,
  createHTLCsecret,
  hashToCurve,
  serializeProofs,
  type P2PKOptions,
  type Proof,
  type ProofState,
  type SwapPreview,
  type Wallet
} from "@cashu/cashu-ts";
import { describe, expect, it, vi } from "vitest";
import { nonRegressingUnixClock } from "../core/clock.js";
import { RESOURCE_LIMITS } from "../core/resource-limits.js";
import { offlineMintClock } from "../../tests/helpers/mint-clock.js";
import { mintTestProof, mintPublicKeys } from "../../tests/helpers/mint-proofs.js";

import type { WalletPocket } from "../core/wallet.js";
import { createHtlcMaterial, type ExpectedHtlcLock } from "./htlc.js";
import {
  CashuTradeClient,
  type CashuTradeDependencies,
  type TradeMintSnapshot
} from "./trade-client.js";

const mintUrl = "https://mint-trade.invalid";
const keysetId = "00deadbeefcafeee";
const receiverPubkey =
  "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const refundPubkey =
  "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

function lockedProof(hash: string, amount: number, nonce: number): Proof {
  return mintTestProof(createHTLCsecret(hash, [
      ["locktime", "2200"],
      ["refund", refundPubkey],
      ["pubkeys", receiverPubkey]
    ]), amount, keysetId);
}

function ordinaryProof(amount: number, nonce: number): Proof {
  return {
    amount: Amount.from(amount),
    id: keysetId,
    secret: `synthetic-secret-${nonce}`,
    C: `03${String(nonce).padStart(64, "0")}`
  };
}

function point(proof: Pick<Proof, "secret">): string {
  return hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true);
}

function expected(hash: string): ExpectedHtlcLock {
  return {
    mintUrl,
    unit: "sat",
    binding: {
      protocolVersion: "granola/1",
      network: "cashu-testnet",
      orderId: "order-test",
      reservationId: "reservation-test",
      sessionId: "session-test",
      direction: "base",
      transcriptHash: "ab".repeat(32)
    },
    amount: "10",
    hash,
    receiverPubkey,
    refundPubkey,
    locktime: 2200,
    leg: "base",
    refundHorizon: 2800,
    deadlines: { short: 1600, long: 2200, minimumGap: 600 }
  };
}

function snapshot(proofs: Proof[], states?: ProofState[]): TradeMintSnapshot {
  return {
    capabilities: {
      nut07: true,
      nut10: true,
      nut11: true,
      nut12: true,
      nut14: true
    },
    keyset: {
      id: keysetId,
      unit: "sat",
      active: true,
      finalExpiry: 3000,
      inputFeePpk: 100,
      keys: mintPublicKeys
    },
    states:
      states ??
      proofs.map((proof) => ({
        Y: point(proof),
        state: CheckStateEnum.UNSPENT,
        witness: null
      }))
  };
}

function harness(hash: string, withUnselected = false) {
  const locked = [lockedProof(hash, 6, 1), lockedProof(hash, 5, 2)];
  const change = [ordinaryProof(3, 3)];
  const claimed = [ordinaryProof(10, 4)];
  const calls: {
    sentProofs?: Proof[];
    options?: P2PKOptions;
    receiveInputs?: Proof[];
    receiveConfig?: unknown;
  } = {};
  const prepared = {
    amount: Amount.from(10),
    fees: Amount.from(1),
    keysetId,
    inputs: [ordinaryProof(14, 9)]
  } as SwapPreview;
  const builder = {
    asP2PK(options: P2PKOptions) {
      calls.options = options;
      return this;
    },
    keepAsRandom() {
      return this;
    },
    includeFees() {
      return this;
    },
    prepare: vi.fn(async () => {
      if (calls.options) {
        prepared.sendOutputs = [OutputData.createSingleP2PKData(calls.options, 11, keysetId)];
      }
      return prepared;
    })
  };
  const completeSwap = vi
    .fn()
    .mockResolvedValueOnce({ keep: change, send: locked })
    .mockResolvedValue({ keep: claimed, send: [] });
  const wallet = {
    ops: {
      send(_amount: unknown, proofs: Proof[]) {
        calls.sentProofs = proofs;
        prepared.inputs = withUnselected ? proofs.slice(0, 1) : proofs;
        if (withUnselected) prepared.unselectedProofs = proofs.slice(1);
        return builder;
      }
    },
    prepareSwapToReceive: vi.fn(async (proofs: Proof[], config: unknown) => {
      calls.receiveInputs = proofs;
      calls.receiveConfig = config;
      return { ...prepared, inputs: proofs };
    }),
    completeSwap,
    getFeesForKeyset: vi.fn(() => Amount.from(1)),
    decodeToken: vi.fn(() => ({ mint: mintUrl, unit: "sat", proofs: locked })),
    checkProofsStates: vi.fn(async (proofs: Proof[]) => snapshot(proofs).states)
  } as unknown as Wallet;

  let currentSnapshot = snapshot(locked);
  let currentTime = 1000;
  const dependencies: CashuTradeDependencies & { sampleMintClock: NonNullable<CashuTradeDependencies["sampleMintClock"]> } = {
    wallet: vi.fn(async () => wallet),
    inspectToken: vi.fn(() => ({ mintUrl, unit: "sat", amount: "11" })),
    encodeToken: vi.fn(() => "synthetic-encoded-lock"),
    snapshot: vi.fn(async () => currentSnapshot),
    commitment: vi.fn(async (value) =>
      value === "synthetic-encoded-lock" ? "cd".repeat(32) : value
    ),
    recover: vi.fn(async () => undefined),
    sampleMintClock: vi.fn(mint => offlineMintClock(mint, currentTime))
  };
  const setSnapshot = (next: TradeMintSnapshot) => {
    currentSnapshot = next;
  };
  return {
    client: new CashuTradeClient(dependencies, () => currentTime, "required"),
    setTime: (now: number) => { currentTime = now; },
    wallet,
    locked,
    change,
    claimed,
    prepared,
    calls,
    dependencies,
    setSnapshot
  };
}

function pocket(): WalletPocket {
  return {
    mintUrl,
    unit: "sat",
    proofs: [
      {
        amount: "14",
        id: keysetId,
        secret: "synthetic-wallet-secret",
        C: `02${"09".repeat(32)}`
      }
    ]
  };
}

describe("CashuTradeClient durable outgoing locks", () => {
  it("refuses a new oversized selected-input journal before commitment or mint submission", async () => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const funding = pocket();
    funding.proofs = Array.from({ length: 3 }, (_, index) => ({ ...funding.proofs[0]!,
      amount: index === 2 ? "4" : "5", secret: "x".repeat(60000) + index }));
    await expect(h.client.prepareOutgoingLock({ pocket: funding, expected: expected(material.hash), now: 1000 }))
      .rejects.toThrow("Resource limit");
    expect(h.dependencies.commitment).not.toHaveBeenCalled();
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("bounds direct funding inputs before SDK decoding and wallet acquisition", async () => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const funding = pocket();
    funding.proofs[0]!.amount = "9".repeat(33);
    await expect(h.client.prepareOutgoingLock({ pocket: funding, expected: expected(material.hash), now: 1000 }))
      .rejects.toThrow("stored-proof-amount");
    expect(h.dependencies.wallet).not.toHaveBeenCalled();
    funding.proofs[0]!.secret = "x".repeat(65537);
    await expect(h.client.prepareOutgoingLock({ pocket: funding, expected: expected(material.hash), now: 1000 }))
      .rejects.toThrow("Resource limit");
    expect(h.dependencies.wallet).not.toHaveBeenCalled();
  });
  it("rechecks spent funding after preparation and before submitting a new lock", async () => {
    const material = createHtlcMaterial();
    const { client, wallet } = harness(material.hash);
    const terms = expected(material.hash);
    const artifact = await client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 });
    vi.mocked(wallet.checkProofsStates).mockImplementationOnce(async proofs => proofs.map(proof => ({
      Y: point(proof), state: CheckStateEnum.SPENT, witness: null
    })));
    await expect(client.completeOutgoingLock(artifact, terms)).rejects.toThrow("proof-not-unspent");
    expect(wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("prepares from stored proofs and returns a recoverable preview plus exact spent references", async () => {
    const material = createHtlcMaterial();
    const { client, calls } = harness(material.hash);

    const result = await client.prepareOutgoingLock({
      pocket: pocket(),
      expected: expected(material.hash),
      now: 1000
    });

    expect(result.kind).toBe("outgoing-lock");
    expect(result.preview.inputs).toHaveLength(1);
    expect(result.spentSecrets).toEqual(["synthetic-wallet-secret"]);
    expect(calls.sentProofs?.[0]?.amount.toString()).toBe("14");
    expect(result).not.toHaveProperty("proofs");
  });

  it("completes to change, an internal locked token, and a redacted verified summary", async () => {
    const material = createHtlcMaterial();
    const { client } = harness(material.hash);
    const prepared = await client.prepareOutgoingLock({
      pocket: pocket(),
      expected: expected(material.hash),
      now: 1000
    });

    const restored = JSON.parse(JSON.stringify(prepared)) as typeof prepared;
    const result = await client.completeOutgoingLock(restored, expected(material.hash));
    expect(result.change).toMatchObject({ mintUrl, unit: "sat" });
    expect(result.change.proofs).toHaveLength(1);
    expect(result.lockedToken).toBe("synthetic-encoded-lock");
    expect(result.summary).toEqual({
      mintUrl,
      unit: "sat",
      amount: "10",
      fee: "1",
      proofCount: 2,
      keysetId,
      commitment: "cd".repeat(32)
    });
    expect(result.summary).not.toHaveProperty("preimage");
    expect(result.summary).not.toHaveProperty("proofs");
  });

  it("rejects changed protocol terms before calling the mint", async () => {
    const material = createHtlcMaterial();
    const { client, wallet } = harness(material.hash);
    const terms = expected(material.hash);
    const prepared = await client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 });
    const substituted = { ...terms, amount: "9" };

    await expect(client.completeOutgoingLock(prepared, substituted)).rejects.toThrow(/artifact-terms/);
    expect(wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("rejects a corrupted prepared output before calling the mint", async () => {
    const material = createHtlcMaterial();
    const { client, wallet } = harness(material.hash);
    const terms = expected(material.hash);
    const prepared = await client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 });
    const corrupted = JSON.parse(JSON.stringify(prepared)) as typeof prepared;
    corrupted.preview.keysetId = "substituted-keyset";

    await expect(client.completeOutgoingLock(corrupted, terms)).rejects.toThrow(/artifact-commitment/);
    expect(wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("fails closed when independent instances submit copied bearer proofs", async () => {
    const material = createHtlcMaterial();
    const left = harness(material.hash);
    const right = harness(material.hash);
    const terms = expected(material.hash);
    const prepared = await Promise.all([left.client, right.client].map(client =>
      client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 })));
    let spent = false;
    for (const h of [left, right]) {
      vi.mocked(h.dependencies.recover).mockReset().mockResolvedValue(undefined);
      vi.mocked(h.wallet.completeSwap).mockReset().mockImplementation(async () => {
        if (spent) throw new Error("mint-proof-already-spent");
        spent = true;
        return { keep: h.change, send: h.locked };
      });
    }
    const results = await Promise.allSettled([
      left.client.completeOutgoingLock(prepared[0]!, terms),
      right.client.completeOutgoingLock(prepared[1]!, terms)
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const failed = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(String(failed.reason)).toMatch(/already-spent/);
  });

  it("recovers exact outputs with NUT-09 after a response is lost", async () => {
    const material = createHtlcMaterial();
    const { client, dependencies, wallet, change, locked } = harness(material.hash);
    const terms = expected(material.hash);
    const prepared = await client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 });
    vi.mocked(dependencies.recover)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ keep: change, send: locked });
    vi.mocked(wallet.completeSwap).mockReset().mockRejectedValueOnce(new Error("response-lost"));

    await expect(client.completeOutgoingLock(prepared, terms)).rejects.toThrow("response-lost");
    const recovered = await client.completeOutgoingLock(prepared, terms);
    expect(recovered.lockedToken).toBe("synthetic-encoded-lock");
    expect(wallet.completeSwap).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("returns only newly minted change in normal/restored reconciliation (legacy preview: %s)", async legacy => {
    const material = createHtlcMaterial();
    const { client, dependencies, wallet, change, locked, prepared: sdkPreview } = harness(material.hash, true);
    const terms = expected(material.hash);
    const funding = pocket();
    funding.proofs.push({
      amount: "2",
      id: keysetId,
      secret: "synthetic-unselected-secret",
      C: `03${"08".repeat(32)}`
    });
    if (legacy) funding.proofs.push(...Array.from({ length: 3 }, (_, index) => ({
      ...funding.proofs[1]!, secret: "x".repeat(60000) + index
    })));
    const prepared = await client.prepareOutgoingLock({ pocket: funding, expected: terms, now: 1000 });
    if (legacy) {
      prepared.preview.unselectedProofs = serializeProofs(sdkPreview.unselectedProofs!);
      // This offline harness's commitment provider returns the canonical input
      // verbatim. Reconstruct an authentic historical artifact, including its
      // original unselected field, rather than editing an authenticated journal.
      prepared.operationCommitment = JSON.stringify({
        ...JSON.parse(prepared.operationCommitment), preview: prepared.preview
      });
      expect(JSON.stringify(prepared).length > RESOURCE_LIMITS.cashuPreparationBytes).toBe(true);
    }
    // Match pinned SDK completeSwap: untouched proofs are echoed only when
    // included in the supplied preview. New journals deliberately omit them.
    vi.mocked(wallet.completeSwap).mockReset().mockImplementation(async preview => ({
      keep: [...change, ...(preview.unselectedProofs ?? [])], send: locked
    }));
    vi.mocked(dependencies.recover)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ keep: change, send: locked });

    const normal = await client.completeOutgoingLock(prepared, terms);
    const recovered = await client.completeOutgoingLock(prepared, terms);
    expect(normal.change).toEqual(recovered.change);
    expect(normal.change.proofs.map((proof) => proof.secret)).toEqual(["synthetic-secret-3"]);
  });
});

describe("incoming lock validation and settlement", () => {
  it.each(["claim", "outgoing-lock", "refund"] as const)("submits a timely %s without optional mint-clock support by default", async kind => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const terms = expected(material.hash);
    const artifact = kind === "claim" ? await h.client.prepareClaim({
      token: "synthetic-encoded-lock", expected: terms, preimage: material.preimage,
      settlementPrivateKey: "synthetic-key-handle", now: 1400, claimCutoff: 1480
    }) : kind === "refund" ? await h.client.prepareRefund({ token: "synthetic-encoded-lock", expected: terms,
      refundPrivateKey: "synthetic-refund-handle", locktime: 2200, now: 2261, expiryGrace: 60 })
      : await h.client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 });
    const { sampleMintClock: sample, ...dependencies } = h.dependencies;
    const client = new CashuTradeClient(dependencies, () => kind === "refund" ? 2261 : kind === "claim" ? 1400 : 1000);
    if (kind !== "outgoing-lock") vi.mocked(h.wallet.completeSwap).mockResolvedValue({ keep: h.claimed, send: [] });
    const result = kind === "claim" ? client.completeClaim(artifact, "synthetic-key-handle", terms)
      : kind === "refund" ? client.completeRefund(artifact, "synthetic-refund-handle", terms) : client.completeOutgoingLock(artifact, terms);
    await expect(result).resolves.toBeDefined();
    expect(sample).not.toHaveBeenCalled();
    expect(h.wallet.completeSwap).toHaveBeenCalledOnce();
  });

  it("retains the local refund grace and fails closed when strict mode has no clock provider", async () => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const terms = expected(material.hash);
    const artifact = await h.client.prepareRefund({ token: "synthetic-encoded-lock", expected: terms,
      refundPrivateKey: "synthetic-refund-handle", locktime: 2200, now: 2261, expiryGrace: 60 });
    const { sampleMintClock: _sample, ...dependencies } = h.dependencies;
    await expect(new CashuTradeClient(dependencies, () => 2260).completeRefund(artifact, "synthetic-refund-handle", terms))
      .rejects.toThrow("refund-cutoff-not-reached");
    await expect(new CashuTradeClient(dependencies, () => 2261, "required").completeRefund(artifact, "synthetic-refund-handle", terms))
      .rejects.toThrow("valid NUT-06 server clock");
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("refreshes a shared scheduling clock from fresh mint evidence after an offline reset", async () => {
    const h = harness(createHtlcMaterial().hash);
    const clock = nonRegressingUnixClock(() => 1000, () => 0);
    const client = new CashuTradeClient(h.dependencies, clock, "required");
    vi.mocked(h.dependencies.sampleMintClock).mockImplementation(mint => offlineMintClock(mint, 2261));
    expect(await client.refreshClock(mintUrl)).toBe(2262);
    expect(clock()).toBe(2262);
    vi.mocked(h.dependencies.sampleMintClock).mockImplementation(mint => offlineMintClock(mint + "/wrong", 3000));
    await expect(client.refreshClock(mintUrl)).rejects.toThrow("another mint");
    expect(clock()).toBe(2262);
  });
  it.each(["claim", "outgoing-lock"] as const)("rejects a fresh %s submission after an offline clock reset using the mint's actual clock", async kind => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const terms = expected(material.hash);
    const artifact = kind === "claim" ? await h.client.prepareClaim({
      token: "synthetic-encoded-lock", expected: terms, preimage: material.preimage,
      settlementPrivateKey: "synthetic-key-handle", now: 1400, claimCutoff: 1480
    }) : await h.client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 });
    vi.mocked(h.dependencies.sampleMintClock).mockImplementation(mint => offlineMintClock(mint, 1480));
    const resumed = new CashuTradeClient(h.dependencies, () => 1000, "required");
    const complete = () => kind === "claim" ? resumed.completeClaim(artifact, "synthetic-key-handle", terms)
      : resumed.completeOutgoingLock(artifact, terms);
    await expect(complete()).rejects.toThrow("submission-cutoff-reached");
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
    vi.mocked(h.dependencies.recover).mockResolvedValue(kind === "claim"
      ? { keep: h.claimed, send: [] } : { keep: h.change, send: h.locked });
    vi.mocked(h.dependencies.sampleMintClock).mockRejectedValue(new Error("Mint does not report a valid NUT-06 server clock"));
    await expect(complete()).resolves.toBeDefined();
    expect(h.dependencies.sampleMintClock).toHaveBeenCalledTimes(1);
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("uses the mint's conservative lower bound for refund eligibility despite a fast local clock", async () => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const terms = expected(material.hash);
    const artifact = await h.client.prepareRefund({ token: "synthetic-encoded-lock", expected: terms,
      refundPrivateKey: "synthetic-refund-handle", locktime: 2200, now: 2261, expiryGrace: 60 });
    h.setTime(3000);
    vi.mocked(h.dependencies.sampleMintClock).mockImplementation(mint => offlineMintClock(mint, 2260));
    await expect(h.client.completeRefund(artifact, "synthetic-refund-handle", terms)).rejects.toThrow("refund-cutoff-not-reached");
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
    vi.mocked(h.dependencies.sampleMintClock).mockImplementation(mint => offlineMintClock(mint, 2261));
    await expect(h.client.completeRefund(artifact, "synthetic-refund-handle", terms)).resolves.toBeDefined();
    expect(h.wallet.completeSwap).toHaveBeenCalledOnce();
  });

  it.each(["unsupported", "wrong mint", "copied", "stale"] as const)("retains prepared claims when submission clock evidence is %s", async scenario => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const terms = expected(material.hash);
    const artifact = await h.client.prepareClaim({ token: "synthetic-encoded-lock", expected: terms,
      preimage: material.preimage, settlementPrivateKey: "synthetic-key-handle", now: 1400, claimCutoff: 1480 });
    vi.mocked(h.dependencies.sampleMintClock).mockImplementation(async mint => {
      if (scenario === "unsupported") throw new Error("Mint does not report a valid NUT-06 server clock");
      let tick = 0;
      const sample = await offlineMintClock(scenario === "wrong mint" ? "https://other.invalid" : mint, 1400, () => tick);
      if (scenario === "stale") tick = 5001;
      return scenario === "copied" ? { ...sample } : sample;
    });
    const saved = JSON.stringify(artifact);
    await expect(h.client.completeClaim(artifact, "synthetic-key-handle", terms)).rejects.toThrow(/Mint (clock|does not report)/);
    expect(JSON.stringify(artifact)).toBe(saved);
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
    vi.mocked(h.dependencies.recover).mockResolvedValue({ keep: h.claimed, send: [] });
    await expect(h.client.completeClaim(artifact, "synthetic-key-handle", terms)).resolves.toBeDefined();
    expect(h.dependencies.sampleMintClock).toHaveBeenCalledTimes(1);
  });

  it.each(["claim", "outgoing-lock"] as const)("does not reopen the %s submission window after wall-clock rollback", async kind => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const terms = expected(material.hash);
    let wall = kind === "claim" ? 1400 : 1000;
    let tick = 0;
    const clock = nonRegressingUnixClock(() => wall, () => tick);
    const client = new CashuTradeClient(h.dependencies, clock);
    const artifact = kind === "claim" ? await client.prepareClaim({
      token: "synthetic-encoded-lock", expected: terms, preimage: material.preimage,
      settlementPrivateKey: "synthetic-key-handle", now: wall, claimCutoff: 1480
    }) : await client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: wall });
    tick = (1480 - wall) * 1000;
    wall -= 3600;
    // Use a valid Unix sample while simulating a large local rollback.
    wall = Math.max(0, wall);
    const complete = () => kind === "claim" ? client.completeClaim(artifact, "synthetic-key-handle", terms)
      : client.completeOutgoingLock(artifact, terms);
    await expect(complete()).rejects.toThrow("submission-cutoff-reached");
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
    vi.mocked(h.dependencies.recover).mockResolvedValue(kind === "claim"
      ? { keep: h.claimed, send: [] } : { keep: h.change, send: h.locked });
    await expect(complete()).resolves.toBeDefined();
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
  });
  it("redeems and observes an old inactive input keyset while rejecting new admission", async () => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const rotated = snapshot(h.locked);
    rotated.keyset.active = false;
    h.setSnapshot(rotated);
    await expect(h.client.validateIncomingLock("synthetic-encoded-lock", expected(material.hash)))
      .rejects.toThrow(/keyset-inactive/);
    vi.mocked(h.wallet.prepareSwapToReceive).mockImplementation(async proofs => ({
      amount: Amount.from(10), fees: Amount.from(1), keysetId: "rotated-output-keyset",
      inputs: proofs as Proof[], keepOutputs: [OutputData.createSingleRandomData(10, "rotated-output-keyset")]
    }));
    const claim = await h.client.prepareClaim({
      token: "synthetic-encoded-lock", expected: expected(material.hash), preimage: material.preimage,
      settlementPrivateKey: "synthetic-key-handle", now: 1400, claimCutoff: 1480
    });
    expect(claim.preview.keysetId).toBe("rotated-output-keyset");
    expect(claim.expected).toMatchObject({ mintUrl, unit: "sat" });
    expect(claim.spentSecrets.every(secret => h.locked.some(proof => proof.secret === secret))).toBe(true);
    await expect(h.client.prepareRefund({
      token: "synthetic-encoded-lock", expected: expected(material.hash),
      refundPrivateKey: "synthetic-refund-handle", locktime: 2200, now: 2261, expiryGrace: 60
    })).resolves.toMatchObject({ kind: "refund" });
    await expect(h.client.observeSpentInternal("synthetic-encoded-lock", expected(material.hash), "cd".repeat(32)))
      .resolves.toMatchObject({ status: "UNSPENT" });
  });
  it.each(["claim", "outgoing-lock"] as const)("rechecks the %s cutoff after awaited restoration", async kind => {
    const material = createHtlcMaterial();
    const h = harness(material.hash);
    const terms = expected(material.hash);
    const cutoff = 1480;
    const prepared = kind === "claim" ? await h.client.prepareClaim({
      token: "synthetic-encoded-lock", expected: terms, preimage: material.preimage,
      settlementPrivateKey: "synthetic-key-handle", now: 1400, claimCutoff: cutoff
    }) : await h.client.prepareOutgoingLock({ pocket: pocket(), expected: terms, now: 1000 });
    vi.mocked(h.dependencies.recover).mockImplementation(async () => { h.setTime(cutoff); return undefined; });
    const complete = () => kind === "claim"
      ? h.client.completeClaim(prepared, "synthetic-key-handle", terms)
      : h.client.completeOutgoingLock(prepared, terms);
    await expect(complete()).rejects.toThrow(/submission-cutoff-reached/);
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
    vi.mocked(h.dependencies.recover).mockResolvedValue(kind === "claim"
      ? { keep: h.claimed, send: [] } : { keep: h.change, send: h.locked });
    await expect(complete()).resolves.toBeDefined();
    expect(h.wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("restores interrupted claims without ever submitting them again", async () => {
    const material = createHtlcMaterial();
    const { client, dependencies, wallet } = harness(material.hash);
    const prepared = await client.prepareClaim({
      token: "synthetic-encoded-lock", expected: expected(material.hash),
      preimage: material.preimage, settlementPrivateKey: "synthetic-key-handle",
      now: 1400, claimCutoff: 1480
    });
    await expect(client.recoverOperation(prepared)).resolves.toBeUndefined();
    expect(wallet.completeSwap).not.toHaveBeenCalled();
    vi.mocked(dependencies.recover).mockResolvedValue({ keep: [ordinaryProof(10, 4)], send: [] });
    await expect(client.recoverOperation(prepared)).resolves.toMatchObject({ summary: { amount: "10" } });
    expect(wallet.completeSwap).not.toHaveBeenCalled();
  });

  it("hashes the token while fresh mint validation is pending", async () => {
    const material = createHtlcMaterial();
    const { client, dependencies, locked } = harness(material.hash);
    let release!: (value: TradeMintSnapshot) => void;
    vi.mocked(dependencies.snapshot).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = client.validateIncomingLock("synthetic-encoded-lock", expected(material.hash));
    await vi.waitFor(() => expect(dependencies.snapshot).toHaveBeenCalledOnce());
    expect(dependencies.commitment).toHaveBeenCalledWith("synthetic-encoded-lock");
    release(snapshot(locked));
    await expect(pending).resolves.toMatchObject({ commitment: "cd".repeat(32), amount: "10" });
  });

  it("decodes and validates a token against live mint state without returning bearer proofs", async () => {
    const material = createHtlcMaterial();
    const { client, dependencies } = harness(material.hash);
    const result = await client.validateIncomingLock(
      "synthetic-encoded-lock",
      expected(material.hash)
    );
    expect(result).toMatchObject({
      mintUrl,
      unit: "sat",
      amount: "10",
      proofCount: 2,
      commitment: "cd".repeat(32)
    });
    expect(result).not.toHaveProperty("token");
    expect(result).not.toHaveProperty("proofs");
    expect(dependencies.snapshot).toHaveBeenCalled();
  });

  it("fails closed when the live mint reports a pending proof", async () => {
    const material = createHtlcMaterial();
    const { client, locked, setSnapshot } = harness(material.hash);
    const states = snapshot(locked).states;
    states[0] = { ...states[0]!, state: CheckStateEnum.PENDING };
    setSnapshot(snapshot(locked, states));
    await expect(
      client.validateIncomingLock("synthetic-encoded-lock", expected(material.hash))
    ).rejects.toThrow(/proof-not-unspent/);
  });

  it("requires the exact token commitment before observing a spent witness", async () => {
    const material = createHtlcMaterial();
    const { client, dependencies } = harness(material.hash);
    await expect(
      client.observeSpentInternal(
        "synthetic-encoded-lock",
        expected(material.hash),
        "ef".repeat(32)
      )
    ).rejects.toThrow(/token-commitment/);
    expect(dependencies.snapshot).not.toHaveBeenCalled();
  });

  it("waits through an in-flight mint spend without exposing a preimage", async () => {
    const material = createHtlcMaterial();
    const { client, locked, setSnapshot, dependencies } = harness(material.hash);
    dependencies.waitForSpent = vi.fn(async () => undefined);
    const states = snapshot(locked).states;
    states[0] = { ...states[0]!, state: CheckStateEnum.PENDING };
    setSnapshot(snapshot(locked, states));
    await expect(client.observeSpentInternal(
      "synthetic-encoded-lock", expected(material.hash), "cd".repeat(32)
    )).resolves.toEqual({ status: "PENDING", proofCount: locked.length });
    setSnapshot(snapshot(locked, states.map((state) => ({
      ...state, state: CheckStateEnum.SPENT,
      witness: JSON.stringify({ preimage: material.preimage, signatures: [] })
    }))));
    await expect(client.observeSpentInternal(
      "synthetic-encoded-lock", expected(material.hash), "cd".repeat(32)
    )).resolves.toEqual({ status: "SPENT", proofCount: locked.length, preimage: material.preimage });
    expect(dependencies.waitForSpent).toHaveBeenCalledTimes(1);
  });

  it("finishes an already-spent leg from verified NUT-07 evidence without waiting for another transition", async () => {
    const material = createHtlcMaterial();
    const { client, locked, setSnapshot, dependencies } = harness(material.hash);
    dependencies.waitForSpent = vi.fn(async () => undefined);
    setSnapshot(snapshot(locked, snapshot(locked).states.map(state => ({
      ...state, state: CheckStateEnum.SPENT,
      witness: JSON.stringify({ preimage: material.preimage, signatures: [] })
    }))));
    await expect(client.observeSpentInternal(
      "synthetic-encoded-lock", expected(material.hash), "cd".repeat(32)
    )).resolves.toMatchObject({ status: "SPENT", proofCount: locked.length });
    expect(dependencies.snapshot).toHaveBeenCalledTimes(1);
    expect(dependencies.waitForSpent).not.toHaveBeenCalled();
  });

  it("rechecks mint evidence after a subscription hint instead of trusting the notification", async () => {
    const material = createHtlcMaterial();
    const { client, dependencies } = harness(material.hash);
    dependencies.waitForSpent = vi.fn(async () => undefined);
    await expect(client.observeSpentInternal(
      "synthetic-encoded-lock", expected(material.hash), "cd".repeat(32)
    )).resolves.toMatchObject({ status: "UNSPENT" });
    expect(dependencies.snapshot).toHaveBeenCalledTimes(2);
    expect(dependencies.waitForSpent).toHaveBeenCalledTimes(1);
  });

  it("rejects already-spent proofs with missing or incorrect witnesses before waiting", async () => {
    const material = createHtlcMaterial();
    const { client, locked, setSnapshot, dependencies } = harness(material.hash);
    dependencies.waitForSpent = vi.fn(async () => undefined);
    for (const witness of [null, JSON.stringify({ preimage: "00".repeat(32), signatures: [] })]) {
      setSnapshot(snapshot(locked, snapshot(locked).states.map(state => ({
        ...state, state: CheckStateEnum.SPENT, witness
      }))));
      await expect(client.observeSpentInternal(
        "synthetic-encoded-lock", expected(material.hash), "cd".repeat(32)
      )).rejects.toThrow(/spent-witness/);
    }
    expect(dependencies.waitForSpent).not.toHaveBeenCalled();
  });

  it("propagates a mint outage before or after a wakeup without accepting settlement evidence", async () => {
    const material = createHtlcMaterial();
    for (const afterWakeup of [false, true]) {
      const { client, locked, dependencies } = harness(material.hash);
      dependencies.waitForSpent = vi.fn(async () => undefined);
      const live = vi.mocked(dependencies.snapshot);
      if (afterWakeup) live.mockResolvedValueOnce(snapshot(locked));
      live.mockRejectedValueOnce(new Error("synthetic mint outage"));
      await expect(client.observeSpentInternal(
        "synthetic-encoded-lock", expected(material.hash), "cd".repeat(32)
      )).rejects.toThrow("synthetic mint outage");
      expect(dependencies.waitForSpent).toHaveBeenCalledTimes(afterWakeup ? 1 : 0);
    }
  });

  it("enforces NUT-12 DLEQ before exposing a spent witness", async () => {
    const material = createHtlcMaterial();
    const { client, locked, setSnapshot } = harness(material.hash);
    const live = snapshot(locked);
    live.capabilities.nut12 = true;
    delete locked[0]!.dleq;
    setSnapshot(live);
    await expect(
      client.observeSpentInternal(
        "synthetic-encoded-lock",
        expected(material.hash),
        "cd".repeat(32)
      )
    ).rejects.toThrow(/dleq-missing/);
  });

  it("prepares and completes a claim while keeping the preimage and key out of redacted results", async () => {
    const material = createHtlcMaterial();
    const { client, calls } = harness(material.hash);
    const prepared = await client.prepareClaim({
      token: "synthetic-encoded-lock",
      expected: expected(material.hash),
      preimage: material.preimage,
      settlementPrivateKey: "synthetic-key-handle",
      now: 1400,
      claimCutoff: 1480
    });
    expect(prepared.kind).toBe("claim");
    expect(prepared).not.toHaveProperty("preimage");
    expect(prepared).not.toHaveProperty("privateKey");
    expect(calls.receiveInputs?.[0]?.witness).toEqual({ preimage: material.preimage });
    expect(calls.receiveConfig).toEqual({
      privkey: "synthetic-key-handle",
      requireDleq: true
    });

    const restored = JSON.parse(JSON.stringify(prepared)) as typeof prepared;
    const result = await client.completeClaim(
      restored,
      "synthetic-key-handle",
      expected(material.hash)
    );
    expect(result.pocket.proofs).toHaveLength(1);
    expect(result).not.toHaveProperty("preimage");
    expect(result).not.toHaveProperty("privateKey");
  });

  it("prepares refunds and observes a spent preimage only through the internal method", async () => {
    const material = createHtlcMaterial();
    const { client, locked, setSnapshot, setTime } = harness(material.hash);
    const prepared = await client.prepareRefund({
      token: "synthetic-encoded-lock",
      expected: expected(material.hash),
      refundPrivateKey: "synthetic-refund-key-handle",
      locktime: 2200,
      now: 2261,
      expiryGrace: 60
    });
    expect(prepared.kind).toBe("refund");
    setTime(2261);
    const refunded = await client.completeRefund(
      prepared,
      "synthetic-refund-key-handle",
      expected(material.hash)
    );
    expect(refunded.pocket.proofs).toHaveLength(1);

    const states = locked.map((proof) => ({
      Y: point(proof),
      state: CheckStateEnum.SPENT,
      witness: JSON.stringify({ preimage: material.preimage, signatures: [] })
    }));
    setSnapshot(snapshot(locked, states));
    const observation = await client.observeSpentInternal(
      "synthetic-encoded-lock",
      expected(material.hash),
      "cd".repeat(32)
    );
    expect(observation).toEqual({
      status: "SPENT",
      proofCount: 2,
      preimage: material.preimage
    });
  });
});
