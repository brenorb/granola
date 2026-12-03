import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class FakeAmount {
    private constructor(private readonly value: bigint) {}

    static from(value: string | number | bigint | FakeAmount): FakeAmount {
      return value instanceof FakeAmount ? value : new FakeAmount(BigInt(value));
    }

    toString(): string {
      return this.value.toString();
    }

    isZero(): boolean {
      return this.value === 0n;
    }

    lessThan(other: string | number | bigint | FakeAmount): boolean {
      return this.value < FakeAmount.from(other).value;
    }

    greaterThan(other: string | number | bigint | FakeAmount): boolean {
      return this.value > FakeAmount.from(other).value;
    }
  }
  const amount = (value: string) => FakeAmount.from(value);
  const wallet = {
    loadMint: vi.fn(),
    loadMintFromCache: vi.fn(),
    getMintInfo: vi.fn(),
    keyChain: {
      cache: { keysets: [], mintUrl: "https://mint.example" },
      getCheapestKeyset: vi.fn()
    },
    maxSpendableAfterFees: vi.fn(),
    checkProofsStates: vi.fn(),
    createMintQuoteBolt11: vi.fn(),
    checkMintQuoteBolt11: vi.fn(),
    mintProofsBolt11: vi.fn(),
    receive: vi.fn(),
    prepareSwapToReceive: vi.fn(),
    completeSwap: vi.fn()
  };
  return {
    amount,
    wallet,
    Wallet: vi.fn(function WalletMock() {
      return wallet;
    }),
    Amount: FakeAmount,
    getTokenMetadata: vi.fn(),
    getEncodedToken: vi.fn(() => "cashuBexported"),
    deserializeProofs: vi.fn((proofs: string[]) =>
      proofs.map((encoded) => {
        const proof = JSON.parse(encoded) as Record<string, unknown>;
        return { ...proof, amount: amount(String(proof.amount)) };
      })
    )
  };
});

vi.mock("@cashu/cashu-ts", async importOriginal => ({
  ...await importOriginal<typeof import("@cashu/cashu-ts")>(),
  Wallet: mocks.Wallet,
  Amount: mocks.Amount,
  getTokenMetadata: mocks.getTokenMetadata,
  getEncodedToken: mocks.getEncodedToken,
  deserializeProofs: mocks.deserializeProofs,
  serializeProofs: (proofs: Array<{ amount: { toString(): string } }>) =>
    proofs.map(proof => JSON.stringify({ ...proof, amount: proof.amount.toString() })),
  MintQuoteState: {
    UNPAID: "UNPAID",
    PAID: "PAID",
    ISSUED: "ISSUED"
  }
}));

import { CashuClient } from "./client.js";
import { OutputData, hashToCurve } from "@cashu/cashu-ts";

describe("Cashu client adapter", () => {
  it("rejects oversized funding amounts before passing proofs into the SDK or mint", async () => {
    await expect(new CashuClient().inspectTradeSpendability({ mintUrl: "https://testnut.cashu.space", unit: "sat",
      proofs: [{ amount: "9".repeat(33), id: "00ba2e3e5779e035", secret: "offline-budget-marker", C: "02" + "11".repeat(32) }] }))
      .rejects.toThrow("proof amount is invalid");
    expect(mocks.wallet.checkProofsStates).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.wallet.loadMint.mockResolvedValue(undefined);
    mocks.wallet.checkProofsStates.mockImplementation(async (proofs: Array<{ secret: string }>) => proofs.map(proof => ({
      Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true), state: "UNSPENT"
    })));
    mocks.wallet.getMintInfo.mockReturnValue({
      cache: {
        name: "Testnut",
        version: "test/1",
        nuts: {
          "4": {
            disabled: false,
            methods: [
              { method: "bolt11", unit: "sat", min_amount: 1, max_amount: 500_000 },
              { method: "bolt11", unit: "usd", min_amount: 1, max_amount: 500_000 }
            ]
          },
          "5": { disabled: false, methods: [] },
          "7": { supported: true },
          "10": { supported: true },
          "11": { supported: true },
          "12": { supported: true },
          "14": { supported: true }
        }
      },
      isSupported: vi.fn((nut: number) => ({
        supported: [7, 10, 11, 12, 14].includes(nut)
      }))
    });
    mocks.wallet.keyChain.getCheapestKeyset.mockReturnValue({
      id: "00deadbeefcafeee",
      unit: "sat",
      isActive: true,
      fee: 100
    });
    mocks.wallet.maxSpendableAfterFees.mockReturnValue(mocks.amount("999"));
  });

  it("reports mintable units from NUT-04 instead of inferring them from keysets", async () => {
    const capabilities = await new CashuClient().inspectMint(
      "https://testnut.cashu.space"
    );

    expect(capabilities).toEqual({
      mintUrl: "https://testnut.cashu.space",
      name: "Testnut",
      version: "test/1",
      bolt11: [
        { unit: "sat", minAmount: "1", maxAmount: "500000" },
        { unit: "usd", minAmount: "1", maxAmount: "500000" }
      ],
      supports: {
        nut07: true,
        nut10: true,
        nut11: true,
        nut12: true,
        nut14: true
      }
    });
    expect(capabilities.bolt11.map((method) => method.unit)).not.toContain("eur");
  });

  it("preflights the exact active keyset and HTLC capabilities before a trade", async () => {
    await expect(new CashuClient().inspectTradeMint(
      "https://testnut.cashu.space",
      "sat"
    )).resolves.toEqual({
      mintUrl: "https://testnut.cashu.space",
      unit: "sat",
      keysetId: "00deadbeefcafeee",
      inputFeePpk: 100,
      supportsDleq: true
    });
  });

  it("rejects a trade mint before locking when a required NUT or active keyset is missing", async () => {
    const info = mocks.wallet.getMintInfo();
    info.isSupported = vi.fn((nut: number) => ({
      supported: [7, 10, 12, 14].includes(nut)
    }));
    mocks.wallet.getMintInfo.mockReturnValue(info);
    const client = new CashuClient();

    await expect(client.inspectTradeMint(
      "https://testnut.cashu.space",
      "sat"
    )).rejects.toThrow(/NUT-11/);

    info.isSupported = vi.fn(() => ({ supported: true }));
    mocks.wallet.keyChain.getCheapestKeyset.mockReturnValue({
      id: "00deadbeefcafeee",
      unit: "sat",
      isActive: false,
      fee: 100
    });
    await expect(client.inspectTradeMint(
      "https://testnut.cashu.space",
      "sat"
    )).rejects.toThrow(/active keyset/i);
  });

  it("computes spendable trade balance with the actual proof keyset fees", async () => {
    const client = new CashuClient();
    const pocket = {
      mintUrl: "https://testnut.cashu.space",
      unit: "sat",
      proofs: [{
        amount: "1000",
        id: "00deadbeefcafeee",
        secret: "proof-secret",
        C: "02".repeat(33)
      }]
    };

    await expect(client.inspectTradeSpendability(pocket)).resolves.toEqual({
      mintUrl: "https://testnut.cashu.space",
      unit: "sat",
      faceAmount: "1000",
      spendableAmount: "999",
      inputFee: "1",
      proofCount: 1
    });
    expect(mocks.wallet.maxSpendableAfterFees).toHaveBeenCalledWith([
      expect.objectContaining({ id: "00deadbeefcafeee" })
    ]);
  });

  it.each(["SPENT", "PENDING", "missing", "wrong-point"])("rejects funding with fresh %s state evidence", async state => {
    const secret = "offline-funding-marker";
    const Y = hashToCurve(new TextEncoder().encode(secret)).toHex(true);
    mocks.wallet.checkProofsStates.mockResolvedValueOnce(state === "missing" ? [] : [{
      Y: state === "wrong-point" ? "02".repeat(33) : Y,
      state: state === "wrong-point" ? "UNSPENT" : state
    }]);
    await expect(new CashuClient().inspectTradeSpendability({ mintUrl: "https://testnut.cashu.space", unit: "sat",
      proofs: [{ amount: "1000", id: "00deadbeefcafeee", secret, C: "02".repeat(33) }]
    })).rejects.toThrow(/proof-(not-unspent|state)/);
    expect(mocks.wallet.maxSpendableAfterFees).not.toHaveBeenCalled();
  });

  it("checks a quote and only mints exact proofs after it is PAID", async () => {
    mocks.wallet.createMintQuoteBolt11.mockResolvedValue({
      quote: "secret-quote-id",
      request: "lnbc-fake-invoice",
      amount: mocks.amount("250"),
      unit: "usd",
      state: "UNPAID",
      expiry: 1234
    });
    mocks.wallet.checkMintQuoteBolt11.mockResolvedValue({
      quote: "secret-quote-id",
      request: "lnbc-fake-invoice",
      amount: mocks.amount("250"),
      unit: "usd",
      state: "PAID",
      expiry: 1234
    });
    mocks.wallet.mintProofsBolt11.mockResolvedValue([
      {
        amount: mocks.amount("250"),
        id: "usd-keyset",
        secret: "minted-secret",
        C: "minted-signature"
      }
    ]);
    const client = new CashuClient();

    const quote = await client.createMintQuote({
      mintUrl: "https://testnut.cashu.space",
      unit: "usd",
      amount: "250"
    });
    const result = await client.checkAndMint(quote);

    expect(quote.amount).toBe("250");
    expect(result.quote.state).toBe("ISSUED");
    expect(result.batch).toEqual({
      mintUrl: "https://testnut.cashu.space",
      unit: "usd",
      proofs: [
        {
          amount: "250",
          id: "usd-keyset",
          secret: "minted-secret",
          C: "minted-signature"
        }
      ]
    });
    expect(mocks.wallet.mintProofsBolt11).toHaveBeenCalledOnce();
  });

  it("inspects and receives a token with its explicit mint and unit", async () => {
    mocks.getTokenMetadata.mockReturnValue({
      mint: "https://mint.test",
      unit: "eur",
      memo: "test euros",
      amount: mocks.amount("250")
    });
    mocks.wallet.completeSwap.mockResolvedValue({ keep: [
      {
        amount: mocks.amount("250"),
        id: "eur-keyset",
        secret: "fresh-secret",
        C: "fresh-signature"
      }
    ] });
    mocks.wallet.prepareSwapToReceive.mockResolvedValue({
      amount: mocks.amount("250"), fees: mocks.amount("0"), keysetId: "eur-keyset",
      inputs: [{ amount: mocks.amount("250"), id: "eur-keyset", secret: "synthetic-input", C: "synthetic-point" }],
      keepOutputs: [OutputData.createSingleRandomData(250, "eur-keyset")]
    });
    const client = new CashuClient();

    expect(client.inspectToken("cashuBeuros")).toEqual({
      mintUrl: "https://mint.test",
      unit: "eur",
      amount: "250",
      memo: "test euros"
    });
    const savePrepared = vi.fn(async () => undefined);
    const batch = await client.receiveToken("cashuBeuros", { savePrepared });

    expect(batch.unit).toBe("eur");
    expect(mocks.wallet.prepareSwapToReceive).toHaveBeenCalledWith("cashuBeuros", {
      requireDleq: true
    });
    expect(savePrepared).toHaveBeenCalledOnce();
    expect(mocks.wallet.receive).not.toHaveBeenCalled();
  });
});
