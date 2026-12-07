import { TradeSessionRepository } from "../storage/trade-session.js";
import { offlineMintClock } from "../../tests/helpers/mint-clock.js";
import { createOrderResponse } from "../trade/order-response.js";
import { advanceAtomicSwapChoreography, initialAtomicSwapChoreography, validateAtomicSwapMessage } from "../trade/atomic-messages.js";
import { OrderOutboxRepository } from "../storage/order-outbox.js";
import { MemoryStorageDriver } from "../storage/wallet-repository.js";
import { createProjectionTemplate } from "../order/events.js";
import type { OrderOutboxEntry } from "../storage/order-outbox.js";
import { createHTLCHash, getPubKeyFromPrivKey } from "@cashu/cashu-ts";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";

import type {
  TradeMintPreflight,
  TradeSpendability
} from "../cashu/client.js";
import { cancelOrder, createOrderState, type ExactMarket, type OrderRecord } from "../order/model.js";
import { NostrOrderService, type LoadedOrderBook } from "../order/service.js";
import type { WalletState } from "../core/wallet.js";
import {
  createTradeRumor,
  termsHash,
  unwrapInitialReserveProposal,
  unwrapReserveAcceptance,
  wrapTradeRumor,
  type GranolaTradeMessage,
  type VerifiedInitialReserveProposal
} from "../trade/messages.js";
import {
  createMakerSession,
  createTakerSession,
  type SessionFactoryEntropy,
  type SessionMarketSelection
} from "../trade/session-factory.js";
import { publicTradeView, type PublicTradeView, type TradeSession } from "../trade/session.js";
import {
  TradeApi,
  type TradeApiOptions,
  type TradeSessionFactoryPort,
  type TakerStartIntent
} from "./trade-api.js";

const now = 1_800_000_000;
const baseMint = "https://testnut.cashu.space";
const quoteMint = "https://testnut.cashudevkit.org";
const baseKeyset = "00deadbeefcafeee";
const quoteKeyset = "00deadbeefcafeff";
const orderId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22".repeat(32);
const reservationId = "33333333-3333-4333-8333-333333333333";
const requestId = "88888888-8888-4888-8888-888888888888";
const makerOrderSecret = Uint8Array.from(
  { length: 32 },
  (_, index) => index === 31 ? 9 : 0
);
const maker = getPublicKey(makerOrderSecret);

const market: ExactMarket = {
  baseUnit: "sat",
  baseMint,
  quoteUnit: "usd",
  quoteMint
};

function hexKey(last: number): string {
  const bytes = new Uint8Array(32);
  bytes[31] = last;
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (part) => Number.parseInt(part, 16));
}

function cashuPubkey(privateKey: string): string {
  return [...getPubKeyFromPrivKey(bytes(privateKey))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function entropy(offset = 0): SessionFactoryEntropy {
  const keys = {
    nostr: hexKey(1 + offset),
    cashu: hexKey(2 + offset),
    refund: hexKey(3 + offset)
  };
  return {
    sessionId: () => sessionId,
    reservationId: () => reservationId,
    privateKey: (purpose) => keys[purpose],
    htlcMaterial: () => createHTLCHash("ab".repeat(32))
  };
}

function order(overrides: Partial<OrderRecord> = {}): OrderRecord {
  const state = createOrderState({
    orderId,
    createdAt: now - 100,
    expiresAt: now + 9 * 86_400,
    side: "sell",
    baseUnit: "sat",
    quoteUnit: "usd",
    offered: { unit: "sat", mint: baseMint },
    requested: { unit: "usd", acceptableMints: [quoteMint] },
    amount: "1000",
    priceCentsPerBtc: "2000000"
  });
  return {
    address: `30078:${maker}:granola:order:v1:${orderId}`,
    eventId: "44".repeat(32),
    makerPubkey: maker,
    verified: true,
    state,
    ...overrides
  };
}

async function proposal(
  current = order(),
  identifiers: {
    sessionId?: string;
    reservationId?: string;
    messageId?: string;
    entropyOffset?: number;
  } = {}
): Promise<VerifiedInitialReserveProposal> {
  const takerEntropy = entropy(identifiers.entropyOffset ?? 0);
  const takerSecret = bytes(takerEntropy.privateKey("nostr"));
  const terms = {
    base_unit: "sat",
    base_mint: baseMint,
    base_keyset: baseKeyset,
    quote_unit: "usd",
    quote_mint: quoteMint,
    quote_keyset: quoteKeyset,
    base_amount: "1000",
    quote_amount: "20",
    price_cents_per_btc: "2000000"
  };
  const message: GranolaTradeMessage = {
    schema: "granola/dm/v1",
    deployment: "cashu-testnet-v1",
    type: "reserve_propose",
    message_id: identifiers.messageId ??
      "66666666-6666-4666-8666-666666666666",
    session_id: identifiers.sessionId ?? sessionId,
    reservation_id: identifiers.reservationId ?? reservationId,
    order_address: current.address,
    order_projection_id: current.eventId,
    order_revision: current.state.revision,
    maker_order_pubkey: maker,
    author_pubkey: getPublicKey(takerSecret),
    recipient_pubkey: maker,
    sequence: "0",
    previous_message_id: null,
    previous_transcript_hash: null,
    sent_at: now,
    expires_at: now + 300,
    terms_hash: await termsHash(terms),
    terms,
    body: {
      schema: "granola/atomic-swap-body/v1",
      taker_session_pubkey: getPublicKey(takerSecret),
      taker_cashu_pubkey: cashuPubkey(takerEntropy.privateKey("cashu")),
      taker_refund_pubkey: cashuPubkey(takerEntropy.privateKey("refund")),
      fill_amount: "1000"
    }
  };
  const rumor = await createTradeRumor(message, takerSecret);
  const wrapped = wrapTradeRumor(rumor, takerSecret, {
    ephemeralSecretKey: bytes(hexKey(8)),
    sealCreatedAt: now - 10,
    wrapperCreatedAt: now - 20,
    outerExpiration: message.expires_at + 3_600,
    sealNonce: new Uint8Array(32).fill(9),
    wrapperNonce: new Uint8Array(32).fill(10)
  });
  return unwrapInitialReserveProposal(wrapped.wrapper, makerOrderSecret, {
    now,
    expectedOrderAddress: current.address,
    expectedOrderProjectionId: current.eventId,
    expectedOrderRevision: current.state.revision,
    expectedTermsHash: message.terms_hash
  });
}

class BookPort {
  current: OrderRecord | null = order();
  readonly loadBook = vi.fn(async (): Promise<LoadedOrderBook> => {
    const asks = this.current?.state.side === "sell"
      ? [structuredClone(this.current)]
      : [];
    const bids = this.current?.state.side === "buy"
      ? [structuredClone(this.current)]
      : [];
    return {
      book: {
        market,
        marketId: "market",
        asks,
        bids,
        ...(asks[0] ? { topAsk: asks[0] } : {}),
        ...(bids[0] ? { topBid: bids[0] } : {})
      },
      rejected: 0
    };
  });
}

class MintPort {
  readonly sampleMintClock = vi.fn((mintUrl: string) => offlineMintClock(mintUrl, now));
  readonly inspectTradeMint = vi.fn(async (
    mintUrl: string,
    unit: string
  ): Promise<TradeMintPreflight> => ({
    mintUrl,
    unit,
    keysetId: mintUrl === baseMint ? baseKeyset : quoteKeyset,
    inputFeePpk: 0,
    supportsDleq: true
  }));
}

class SessionRepository {
  readonly values = new Map<string, TradeSession>();
  readonly takerStarts = new Map<string, {
    intent: TakerStartIntent;
    sessionId: string;
  }>();
  readonly save = vi.fn(async (session: TradeSession, expected: number | null) => {
    if (expected !== null || this.values.has(session.sessionId)) {
      throw new Error("Trade session already exists");
    }
    this.values.set(session.sessionId, structuredClone(session));
  });
  readonly createTakerForRequest = vi.fn(async (
    intent: TakerStartIntent,
    session: TradeSession
  ): Promise<TradeSession> => {
    const existing = this.takerStarts.get(intent.requestId);
    if (existing !== undefined) {
      if (JSON.stringify(existing.intent) !== JSON.stringify(intent)) {
        throw new Error("Taker request ID conflicts with another start intent");
      }
      return structuredClone(this.values.get(existing.sessionId)!);
    }
    this.takerStarts.set(intent.requestId, {
      intent: structuredClone(intent),
      sessionId: session.sessionId
    });
    this.values.set(session.sessionId, structuredClone(session));
    return structuredClone(session);
  });
  readonly getTakerForRequest = vi.fn(async (
    intent: TakerStartIntent
  ): Promise<TradeSession | undefined> => {
    const existing = this.takerStarts.get(intent.requestId);
    if (existing === undefined) return undefined;
    if (JSON.stringify(existing.intent) !== JSON.stringify(intent)) {
      throw new Error("Taker request ID conflicts with another start intent");
    }
    return structuredClone(this.values.get(existing.sessionId)!);
  });
  readonly createMakerForOrder = vi.fn(async (
    session: TradeSession
  ): Promise<TradeSession> => {
    const same = this.values.get(session.sessionId);
    if (same !== undefined) return structuredClone(same);
    const competing = [...this.values.values()].find(
      (item) =>
        item.role === "maker" &&
        item.orderAddress === session.orderAddress &&
        item.phase !== "filled" &&
        item.phase !== "released"
    );
    if (competing !== undefined) {
      throw new Error("Order is already being taken by another trader");
    }
    this.values.set(session.sessionId, structuredClone(session));
    return structuredClone(session);
  });

  async list(): Promise<TradeSession[]> {
    return [...this.values.values()].map((value) => structuredClone(value));
  }

  async get(id: string): Promise<TradeSession | undefined> {
    const value = this.values.get(id);
    return value === undefined ? undefined : structuredClone(value);
  }
}

function walletWithProofs(
  mintUrl: string,
  unit: string,
  proofs: Array<{ amount: string; id?: string }>
): WalletState {
  return {
    version: 1,
    revision: 1,
    pockets: [{
      mintUrl,
      unit,
      proofs: proofs.map((proof, index) => ({
        amount: proof.amount,
        id: proof.id ?? (unit === "sat" ? baseKeyset : quoteKeyset),
        secret: `${unit}-secret-${index}`,
        C: "02".repeat(33)
      }))
    }]
  };
}

function wallet(mintUrl: string, unit: string, amount: string): WalletState {
  return walletWithProofs(mintUrl, unit, [{ amount }]);
}

function bidOrder(): OrderRecord {
  return order({
    state: createOrderState({
      orderId,
      createdAt: now - 100,
      expiresAt: now + 9 * 86_400,
      side: "buy",
      baseUnit: "sat",
      quoteUnit: "usd",
      offered: { unit: "usd", mint: quoteMint },
      requested: { unit: "sat", acceptableMints: [baseMint] },
      amount: "1000",
      priceCentsPerBtc: "2000000"
    })
  });
}

class SpendPort {
  fee = "0";
  readonly inspectTradeSpendability = vi.fn(async (
    pocket: WalletState["pockets"][number]
  ): Promise<TradeSpendability> => {
    const face = pocket.proofs
      .reduce((sum, proof) => sum + BigInt(proof.amount), 0n);
    const fee = BigInt(this.fee);
    return {
      mintUrl: pocket.mintUrl,
      unit: pocket.unit,
      faceAmount: face.toString(),
      spendableAmount: (face - fee).toString(),
      inputFee: this.fee,
      proofCount: pocket.proofs.length
    };
  });
}

function factory(): TradeSessionFactoryPort {
  return {
    createTaker: (input) => createTakerSession(input, entropy()),
    createMaker: (input) => createMakerSession(input, entropy(3))
  };
}

function options(overrides: Partial<TradeApiOptions> = {}): {
  api: TradeApi;
  books: BookPort;
  mints: MintPort;
  sessions: SessionRepository;
  spendability: SpendPort;
} {
  const books = new BookPort();
  const mints = new MintPort();
  const sessions = new SessionRepository();
  const spendability = new SpendPort();
  const coordinator = {
    list: vi.fn(async (): Promise<PublicTradeView[]> => []),
    get: vi.fn(async (): Promise<PublicTradeView | undefined> => undefined),
    advance: vi.fn(async (): Promise<PublicTradeView> => {
      throw new Error("not configured");
    })
  };
  const settings: TradeApiOptions = {
    coordinator,
    orders: books,
    cashu: mints,
    wallets: { load: async () => wallet(quoteMint, "usd", "20") },
    reservations: { load: async () => ({ version: 1, revision: 0, reservations: [] }) },
    runFundingExclusive: async action => action(),
    spendability,
    sessions,
    market,
    now: () => now,
    sessionFactory: factory(),
    ...overrides
  };
  return {
    api: new TradeApi(settings),
    books,
    mints,
    sessions,
    spendability
  };
}

describe("trade start API", () => {
  it.each(["maker", "taker"] as const)("admits a %s without an optional mint-clock provider by default", async role => {
    const mintPort = new MintPort();
    const factories = { createMaker: vi.fn(factory().createMaker), createTaker: vi.fn(factory().createTaker) };
    const fixture = options({ cashu: { inspectTradeMint: mintPort.inspectTradeMint.bind(mintPort) }, sessionFactory: factories,
      wallets: { load: async () => role === "maker" ? wallet(baseMint, "sat", "1000") : wallet(quoteMint, "usd", "20") } });
    if (role === "maker") await fixture.api.acceptReserveProposal(await proposal());
    else await fixture.api.takeOrder({ requestId, address: order().address, expectedProjectionId: order().eventId,
      expectedRevision: "0", fillBaseAmount: "1000" });
    expect(fixture.sessions.values.size).toBe(1);
    const call = role === "maker" ? factories.createMaker.mock.calls[0]![0] : factories.createTaker.mock.calls[0]![0];
    expect(call.clocks).toEqual({ localNow: now, baseMintNow: now, quoteMintNow: now });
    expect(mintPort.sampleMintClock).not.toHaveBeenCalled();
  });

  it.each(["maker", "taker"] as const)("uses independently sampled clocks when admitting a %s session", async role => {
    const mintPort = new MintPort();
    mintPort.sampleMintClock.mockImplementation(mint => offlineMintClock(mint, mint === baseMint ? now + 10 : now - 5));
    const factories = { createMaker: vi.fn(factory().createMaker), createTaker: vi.fn(factory().createTaker) };
    const fixture = options({ mintClockPolicy: "required", cashu: mintPort, sessionFactory: factories,
      wallets: { load: async () => role === "maker" ? wallet(baseMint, "sat", "1000") : wallet(quoteMint, "usd", "20") } });
    if (role === "maker") await fixture.api.acceptReserveProposal(await proposal());
    else await fixture.api.takeOrder({ requestId, address: order().address, expectedProjectionId: order().eventId,
      expectedRevision: "0", fillBaseAmount: "1000" });
    const session = [...fixture.sessions.values.values()][0]!;
    expect(session.plan.anchor).toBe(now + 11);
    const factoryCall = role === "maker" ? factories.createMaker.mock.calls[0]![0] : factories.createTaker.mock.calls[0]![0];
    expect(factoryCall.clocks).toEqual({ localNow: now, baseMintNow: now + 11, quoteMintNow: now - 4 });
    expect(mintPort.sampleMintClock.mock.calls).toEqual([[baseMint], [quoteMint]]);
  });

  it.each(["maker", "taker"] as const)("rejects unverified, stale, unsupported or skewed clocks before %s funding and persistence", async role => {
    for (const scenario of ["skew ahead", "skew behind", "unsupported", "wrong mint", "stale", "copy"] as const) {
      const mintPort = new MintPort();
      mintPort.sampleMintClock.mockImplementation(async mint => {
        if (mint !== baseMint) return offlineMintClock(mint, now);
        if (scenario === "unsupported") throw new Error("Mint does not report a valid NUT-06 server clock");
        let tick = 0;
        const sample = await offlineMintClock(scenario === "wrong mint" ? quoteMint : mint,
          scenario === "skew ahead" ? now + 31 : scenario === "skew behind" ? now - 31 : now, () => tick);
        if (scenario === "stale") tick = 5001;
        return scenario === "copy" ? { ...sample } : sample;
      });
      const fixture = options({ mintClockPolicy: "required", cashu: mintPort,
        wallets: { load: async () => role === "maker" ? wallet(baseMint, "sat", "1000") : wallet(quoteMint, "usd", "20") } });
      const start = role === "maker" ? fixture.api.acceptReserveProposal(await proposal())
        : fixture.api.takeOrder({ requestId, address: order().address, expectedProjectionId: order().eventId,
          expectedRevision: "0", fillBaseAmount: "1000" });
      await expect(start, scenario).rejects.toThrow(/Mint (clock|does not report)/);
      expect(fixture.spendability.inspectTradeSpendability).not.toHaveBeenCalled();
      expect(fixture.sessions.values.size).toBe(0);
    }
  });

  it("resumes an admitted request without requiring clock availability again", async () => {
    const fixture = options({ mintClockPolicy: "required" });
    const input = { requestId, address: order().address, expectedProjectionId: order().eventId,
      expectedRevision: "0", fillBaseAmount: "1000" };
    const first = await fixture.api.takeOrder(input);
    fixture.mints.sampleMintClock.mockRejectedValue(new Error("Mint does not report a valid NUT-06 server clock"));
    await expect(fixture.api.takeOrder(input)).resolves.toEqual(first);
    expect(fixture.mints.sampleMintClock).toHaveBeenCalledTimes(2);
  });

  it("samples one clock for a same-mint SAT/USD settlement with distinct unit keysets", async () => {
    const sharedMarket = { ...market, quoteMint: baseMint };
    const books = new BookPort();
    books.current!.state.requested.acceptable_mints = [baseMint];
    const loaded = await books.loadBook();
    loaded.book.market = sharedMarket;
    books.loadBook.mockResolvedValue(loaded);
    const mints = new MintPort();
    mints.inspectTradeMint.mockImplementation(async (mintUrl, unit) => ({ mintUrl, unit,
      keysetId: unit === "sat" ? baseKeyset : quoteKeyset, inputFeePpk: 0, supportsDleq: true }));
    const fixture = options({ mintClockPolicy: "required", orders: books, cashu: mints, market: sharedMarket,
      wallets: { load: async () => wallet(baseMint, "usd", "20") } });
    const view = await fixture.api.takeOrder({ requestId, address: order().address, expectedProjectionId: order().eventId,
      expectedRevision: "0", fillBaseAmount: "1000" });
    expect(view.terms).toMatchObject({ baseMint, quoteMint: baseMint, baseKeyset, quoteKeyset });
    expect(mints.sampleMintClock.mock.calls).toEqual([[baseMint]]);
  });
  it("delegates list/get/advance through redacted coordinator views", async () => {
    const session = await createTakerSession({
      order: order(),
      expectedOrderProjectionId: order().eventId,
      expectedOrderRevision: "0",
      market: {
        ...market,
        baseKeyset,
        quoteKeyset
      },
      fillBaseAmount: "1000",
      clocks: { localNow: now, baseMintNow: now, quoteMintNow: now }
    }, entropy());
    const view = publicTradeView(session);
    const coordinator = {
      list: vi.fn(async () => [view]),
      get: vi.fn(async () => view),
      advance: vi.fn(async () => view)
    };
    const { api } = options({ coordinator });

    await expect(api.listTrades()).resolves.toEqual([view]);
    await expect(api.getTrade(session.sessionId)).resolves.toEqual(view);
    await expect(api.advanceTrade(session.sessionId)).resolves.toEqual(view);
    expect(JSON.stringify(await api.getTrade(session.sessionId)))
      .not.toContain(session.privateState.nostrPrivateKey);
  });

  it("allows other canonical market units and rejects malformed currency identifiers", () => {
    expect(() => options({ market: { ...market, baseUnit: "msat", quoteUnit: "eur" } })).not.toThrow();
    expect(() => options({ market: { ...market, baseUnit: "msat/usd" } })).toThrow("canonical Cashu units");
  });

  it("holds the funding operation lock until the admitted session is durable", async () => {
    let held = false;
    const fixture = options({ runFundingExclusive: async action => {
      expect(held).toBe(false);
      held = true;
      try { return await action(); } finally { held = false; }
    } });
    const persist = fixture.sessions.createTakerForRequest.getMockImplementation()!;
    fixture.sessions.createTakerForRequest.mockImplementation(async (...args) => {
      expect(held).toBe(true);
      return persist(...args);
    });
    await fixture.api.takeOrder({ requestId, address: order().address, expectedProjectionId: order().eventId,
      expectedRevision: "0", fillBaseAmount: "1000" });
    expect(held).toBe(false);
  });

  it("starts a taker session only after exact market preflight and quote balance", async () => {
    let selectedMarket: SessionMarketSelection | undefined;
    const capturingFactory: TradeSessionFactoryPort = {
      ...factory(),
      createTaker: async (input) => {
        selectedMarket = input.market;
        return createTakerSession(input, entropy());
      }
    };
    const { api, mints, sessions } = options({ sessionFactory: capturingFactory });
    const current = order();

    const view = await api.takeOrder({
      requestId,
      address: current.address,
      expectedProjectionId: current.eventId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    });

    expect(mints.inspectTradeMint.mock.calls).toEqual([
      [baseMint, "sat"],
      [quoteMint, "usd"]
    ]);
    expect(selectedMarket).toEqual({ ...market, baseKeyset, quoteKeyset });
    expect(sessions.createTakerForRequest).toHaveBeenCalledWith(
      {
        requestId,
        address: current.address,
        expectedProjectionId: current.eventId,
        expectedRevision: "0",
        fillBaseAmount: "1000"
      },
      expect.objectContaining({ revision: 0, role: "taker" })
    );
    expect(view.terms).toMatchObject({
      baseAmount: "1000",
      quoteAmount: "20",
      baseKeyset,
      quoteKeyset
    });
    expect(JSON.stringify(view)).not.toContain("privateState");
  });

  it("admits a second partial fill through both taker and maker API boundaries", async () => {
    const current = order();
    current.state = { ...current.state, revision: "2", status: "partially_filled", execution: "partial",
      original_amount: "2000", remaining_amount: "1000", minimum_fill_amount: "500" };
    const taker = options();
    taker.books.current = current;
    await expect(taker.api.takeOrder({ requestId, address: current.address,
      expectedProjectionId: current.eventId, expectedRevision: "2", fillBaseAmount: "1000"
    })).resolves.toMatchObject({ terms: { baseAmount: "1000", quoteAmount: "20" } });
    const makerApi = options({ wallets: { load: async () => wallet(baseMint, "sat", "1000") } });
    makerApi.books.current = current;
    await expect(makerApi.api.acceptReserveProposal(await proposal(current)))
      .resolves.toMatchObject({ role: "maker", terms: { baseAmount: "1000", quoteAmount: "20" } });
  });

  it("starts a seller session against a buy-side bid and checks base funding", async () => {
    const { api, books, mints, spendability } = options({
      wallets: { load: async () => wallet(baseMint, "sat", "1000") }
    });
    const current = bidOrder();
    books.current = current;

    const view = await api.takeOrder({
      requestId: "99999999-9999-4999-8999-999999999999",
      address: current.address,
      expectedProjectionId: current.eventId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    });

    expect(mints.inspectTradeMint.mock.calls).toEqual([
      [baseMint, "sat"],
      [quoteMint, "usd"]
    ]);
    expect(spendability.inspectTradeSpendability).toHaveBeenCalledWith(
      expect.objectContaining({ mintUrl: baseMint, unit: "sat" })
    );
    expect(view).toMatchObject({
      role: "taker",
      orderSide: "buy",
      terms: { baseAmount: "1000", quoteAmount: "20" }
    });
  });

  it("rejects missing, stale, unverified, and non-sell orders before preflight", async () => {
    const cases: Array<[string, OrderRecord | null, {
      address: string;
      expectedProjectionId: string;
      expectedRevision: string;
    }]> = [
      ["missing", null, {
        address: order().address,
        expectedProjectionId: order().eventId,
        expectedRevision: "0"
      }],
      ["stale", order(), {
        address: order().address,
        expectedProjectionId: "99".repeat(32),
        expectedRevision: "0"
      }],
      ["unverified", order({ verified: false }), {
        address: order().address,
        expectedProjectionId: order().eventId,
        expectedRevision: "0"
      }],
      ["non-sell", order({
        state: { ...order().state, side: "buy" }
      }), {
        address: order().address,
        expectedProjectionId: order().eventId,
        expectedRevision: "0"
      }]
    ];
    for (const [, current, request] of cases) {
      const { api, books, mints, sessions } = options();
      books.current = current;
      await expect(api.takeOrder({
        requestId,
        ...request,
        fillBaseAmount: "1000"
      }))
        .rejects.toThrow();
      expect(mints.inspectTradeMint).not.toHaveBeenCalled();
      expect(sessions.save).not.toHaveBeenCalled();
    }
  });

  it("blocks mint capability, response mismatch, and unusable keysets before save", async () => {
    const blockers = [
      async (mintUrl: string, unit: string): Promise<TradeMintPreflight> => ({
        mintUrl, unit, keysetId: baseKeyset, inputFeePpk: 0, supportsDleq: false
      }),
      () => {
        throw new Error("Trade mint does not support required NUT-11");
      },
      async (mintUrl: string, unit: string): Promise<TradeMintPreflight> => ({
        mintUrl: mintUrl === baseMint ? "https://wrong.example" : mintUrl,
        unit,
        keysetId: baseKeyset,
        inputFeePpk: 0,
        supportsDleq: true
      }),
      async (mintUrl: string, unit: string): Promise<TradeMintPreflight> => ({
        mintUrl,
        unit,
        keysetId: "not-a-keyset",
        inputFeePpk: 0,
        supportsDleq: true
      })
    ];
    for (const blocker of blockers) {
      const mints = new MintPort();
      mints.inspectTradeMint.mockImplementation(blocker);
      const { api, sessions } = options({ cashu: mints });
      await expect(api.takeOrder({
        requestId,
        address: order().address,
        expectedProjectionId: order().eventId,
        expectedRevision: "0",
        fillBaseAmount: "1000"
      })).rejects.toThrow();
      expect(sessions.save).not.toHaveBeenCalled();
    }
  });

  it("runs both preflights but blocks an insufficient exact quote pocket", async () => {
    const { api, mints, sessions } = options({
      wallets: { load: async () => wallet(quoteMint, "usd", "19") }
    });
    await expect(api.takeOrder({
      requestId,
      address: order().address,
      expectedProjectionId: order().eventId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    })).rejects.toThrow(/quote.*fund/i);
    expect(mints.inspectTradeMint).toHaveBeenCalledTimes(2);
    expect(sessions.save).not.toHaveBeenCalled();
    expect(sessions.createTakerForRequest).not.toHaveBeenCalled();
  });

  it.each(["taker", "maker"] as const)("excludes durable reservations from %s funding admission", async role => {
    const mintUrl = role === "taker" ? quoteMint : baseMint;
    const unit = role === "taker" ? "usd" : "sat";
    const amount = role === "taker" ? "20" : "1000";
    const fixture = options({
      wallets: { load: async () => wallet(mintUrl, unit, amount) },
      reservations: { load: async () => ({ version: 1, revision: 1, reservations: [{
        proofSecret: `${unit}-secret-0`, sessionId: "aa".repeat(32), mintUrl, unit, reservedAt: now - 1
      }] }) }
    });
    const start = role === "taker" ? fixture.api.takeOrder({ requestId, address: order().address,
      expectedProjectionId: order().eventId, expectedRevision: "0", fillBaseAmount: "1000"
    }) : fixture.api.acceptReserveProposal(await proposal());
    await expect(start).rejects.toThrow("no unreserved proofs");
    expect(fixture.spendability.inspectTradeSpendability).not.toHaveBeenCalled();
    expect(fixture.sessions.createTakerForRequest).not.toHaveBeenCalled();
    expect(fixture.sessions.createMakerForOrder).not.toHaveBeenCalled();
  });

  it("uses exact mixed-keyset proof selection and nonzero fees for taker funding", async () => {
    const spendable = new SpendPort();
    spendable.fee = "1";
    const enough = options({
      wallets: {
        load: async () => walletWithProofs(quoteMint, "usd", [
          { amount: "10", id: "00aaaaaaaaaaaaaaaa" },
          { amount: "11", id: quoteKeyset }
        ])
      },
      spendability: spendable
    });
    await expect(enough.api.takeOrder({
      requestId,
      address: order().address,
      expectedProjectionId: order().eventId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    })).resolves.toMatchObject({ role: "taker" });
    expect(spendable.inspectTradeSpendability.mock.calls[0]?.[0].proofs
      .map((proof) => proof.id)).toEqual([
      "00aaaaaaaaaaaaaaaa",
      quoteKeyset
    ]);

    const shortSelector = new SpendPort();
    shortSelector.fee = "1";
    const short = options({
      wallets: {
        load: async () => walletWithProofs(quoteMint, "usd", [
          { amount: "10", id: "00aaaaaaaaaaaaaaaa" },
          { amount: "10", id: quoteKeyset }
        ])
      },
      spendability: shortSelector
    });
    await expect(short.api.takeOrder({
      requestId,
      address: order().address,
      expectedProjectionId: order().eventId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    })).rejects.toThrow(/quote.*fund/i);
    expect(short.sessions.createTakerForRequest).not.toHaveBeenCalled();
  });

  it("allows one maker reservation across two repository instances sharing the wallet", async () => {
    const driver = new MemoryStorageDriver();
    const leftSessions = new TradeSessionRepository(driver);
    const rightSessions = new TradeSessionRepository(driver);
    const funding = { load: async () => wallet(baseMint, "sat", "1000") };
    const left = options({ sessions: leftSessions, wallets: funding });
    const right = options({ sessions: rightSessions, wallets: funding });
    const proposals = await Promise.all([proposal(), proposal(order(), {
      sessionId: "fe".repeat(32), reservationId: "77777777-7777-4777-8777-777777777777",
      messageId: "88888888-8888-4888-8888-888888888888", entropyOffset: 10
    })]);
    const results = await Promise.allSettled([
      left.api.acceptReserveProposal(proposals[0]!), right.api.acceptReserveProposal(proposals[1]!)
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/already being taken/);
    expect(await new TradeSessionRepository(driver).list()).toHaveLength(1);
  });

  it("authenticates stale/busy responses, preserves the exact reply after restart, and rejects replay", async () => {
    const verified = await proposal();
    const projection = finalizeEvent(await createProjectionTemplate(cancelOrder(order().state), maker, now), makerOrderSecret);
    const driver = new MemoryStorageDriver();
    const outbox = new OrderOutboxRepository(driver);
    const create = vi.fn(() => createOrderResponse(verified, projection, "changed", makerOrderSecret, now));
    await outbox.stageReply(verified.rumor.id, now, create);
    const restarted = new OrderOutboxRepository(driver);
    await restarted.stageReply(verified.rumor.id, now, create);
    expect(create).toHaveBeenCalledOnce();
    const [reply] = await restarted.listReplies();
    const opened = await unwrapReserveAcceptance(reply!.wrapper, bytes(entropy().privateKey("nostr")), {
      now, expectedAuthorPubkey: maker, expectedOrderAddress: order().address,
      expectedTermsHash: verified.message.terms_hash, expectedPreviousRumorId: verified.rumor.id,
      expectedPreviousMessageId: verified.message.message_id, expectedPreviousTranscriptHash: verified.transcriptHash
    });
    expect(opened.message.type).toBe("error");
    expect(opened.message.body.availability).toBe("changed");
    expect(opened.message.body.retryable).toBe(false);
    const waiting = await advanceAtomicSwapChoreography(initialAtomicSwapChoreography(maker), verified.message);
    const rejected = await advanceAtomicSwapChoreography(waiting, opened.message);
    expect(rejected.phase).toBe("failed");
    await expect(advanceAtomicSwapChoreography(rejected, opened.message)).rejects.toThrow(/terminal/);
    await expect(advanceAtomicSwapChoreography({ ...waiting, sessionId: "ff".repeat(32) }, opened.message)).rejects.toThrow();
    await expect(validateAtomicSwapMessage({ ...opened.message, author_pubkey: "aa".repeat(32) })).rejects.toThrow(/bound/);
    await expect(createOrderResponse(verified, projection, "changed", makerOrderSecret, verified.message.expires_at)).rejects.toThrow();
    await expect(restarted.acknowledgeReply(verified.rumor.id, "aa".repeat(32))).rejects.toThrow(/artifact/);
    await restarted.acknowledgeReply(verified.rumor.id, reply!.wrapper.id);
    expect((await restarted.listReplies())[0]!.delivered).toBe(true);
    const busyProjection = finalizeEvent(await createProjectionTemplate(order().state, maker), makerOrderSecret);
    const service = new NostrOrderService({ publicKey: async () => maker, sign: async template => finalizeEvent(template, makerOrderSecret) }, {
      publish: async () => [], queryOrder: async () => [busyProjection], queryProjections: async () => [busyProjection]
    });
    await service.rememberProjection(projection);
    expect((await service.loadBook(market, now)).book.asks).toHaveLength(0);
    await service.rememberProjection(busyProjection);
    expect((await service.loadBook(market, now)).book.asks).toHaveLength(0);

    const busy = await createOrderResponse(verified, busyProjection, "preparing", makerOrderSecret, now);
    expect(busy.recipient).toBe(verified.message.author_pubkey);
  });

  it("uses the verified durable maker head without querying the public book", async () => {
    const projection = finalizeEvent(await createProjectionTemplate(order().state, maker), makerOrderSecret);
    const current = order({ eventId: projection.id });
    const entry = { intent: { address: current.address }, publication: { projection } } as unknown as OrderOutboxEntry;
    const { api, books } = options({
      wallets: { load: async () => wallet(baseMint, "sat", "1000") },
      orderOutbox: { list: async () => [entry] }
    });
    books.loadBook.mockRejectedValue(new Error("Public relays offline"));
    await expect(api.acceptReserveProposal(await proposal(current))).resolves.toMatchObject({ role: "maker" });
    expect(books.loadBook).not.toHaveBeenCalled();
  });

  it("starts a maker session only from a verified inbox proposal after base balance preflight", async () => {
    const verified = await proposal();
    const { api, mints, sessions } = options({
      wallets: { load: async () => wallet(baseMint, "sat", "1000") }
    });

    const view = await api.acceptReserveProposal(verified);

    expect(mints.inspectTradeMint).toHaveBeenCalledTimes(2);
    expect(sessions.createMakerForOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        reservationId,
        revision: 0,
        role: "maker"
      })
    );
    expect(JSON.stringify(view)).not.toContain(verified.wrapper.content);
    expect(JSON.stringify(view)).not.toContain("privateState");
  });

  it("returns the existing maker session for an exact proposal retry", async () => {
    const verified = await proposal();
    const { api, sessions, mints } = options({
      wallets: { load: async () => wallet(baseMint, "sat", "1000") }
    });

    const first = await api.acceptReserveProposal(verified);
    const retried = await api.acceptReserveProposal(verified);

    expect(retried).toEqual(first);
    expect(sessions.createMakerForOrder).toHaveBeenCalledOnce();
    expect(mints.inspectTradeMint).toHaveBeenCalledTimes(2);
  });

  it("allows only one taker to create a maker session for an AON order", async () => {
    const firstProposal = await proposal();
    const secondProposal = await proposal(order(), {
      sessionId: "77".repeat(32),
      reservationId: "77777777-7777-4777-8777-777777777777",
      messageId: "88888888-8888-4888-8888-888888888888",
      entropyOffset: 12
    });
    const { api, sessions } = options({
      wallets: { load: async () => wallet(baseMint, "sat", "2000") }
    });

    await expect(api.acceptReserveProposal(firstProposal)).resolves.toBeDefined();
    await expect(api.acceptReserveProposal(secondProposal))
      .rejects.toThrow(/already being taken/i);
    expect(sessions.values).toHaveProperty("size", 1);
  });

  it("rejects unverified proposals and insufficient maker base balance without save", async () => {
    const unverified = structuredClone(await proposal()) as VerifiedInitialReserveProposal;
    const first = options({
      wallets: { load: async () => wallet(baseMint, "sat", "1000") }
    });
    await expect(first.api.acceptReserveProposal(unverified))
      .rejects.toThrow(/verified initial reserve proposal/i);
    expect(first.mints.inspectTradeMint).not.toHaveBeenCalled();
    expect(first.sessions.save).not.toHaveBeenCalled();

    const second = options({
      wallets: { load: async () => wallet(baseMint, "sat", "999") }
    });
    await expect(second.api.acceptReserveProposal(await proposal()))
      .rejects.toThrow(/base.*fund/i);
    expect(second.mints.inspectTradeMint).toHaveBeenCalledTimes(2);
    expect(second.sessions.save).not.toHaveBeenCalled();
  });

  it("uses exact mixed-keyset proof selection and nonzero fees for maker funding", async () => {
    const spendable = new SpendPort();
    spendable.fee = "1";
    const enough = options({
      wallets: {
        load: async () => walletWithProofs(baseMint, "sat", [
          { amount: "600", id: "00bbbbbbbbbbbbbbbb" },
          { amount: "401", id: baseKeyset }
        ])
      },
      spendability: spendable
    });
    await expect(enough.api.acceptReserveProposal(await proposal()))
      .resolves.toMatchObject({ role: "maker" });

    const shortSelector = new SpendPort();
    shortSelector.fee = "1";
    const short = options({
      wallets: {
        load: async () => walletWithProofs(baseMint, "sat", [
          { amount: "600", id: "00bbbbbbbbbbbbbbbb" },
          { amount: "400", id: baseKeyset }
        ])
      },
      spendability: shortSelector
    });
    await expect(short.api.acceptReserveProposal(await proposal()))
      .rejects.toThrow(/base.*fund/i);
    expect(short.sessions.save).not.toHaveBeenCalled();
  });

  it("converges sequential and raced request retries despite fresh taker session IDs", async () => {
    const current = order();
    const request = {
      requestId,
      address: current.address,
      expectedProjectionId: current.eventId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    };
    let generated = 0;
    const generatedIds: string[] = [];
    const randomFactory: TradeSessionFactoryPort = {
      ...factory(),
      createTaker: async (input) => {
        generated += 1;
        const id = (generated + 15).toString(16).padStart(2, "0").repeat(32);
        generatedIds.push(id);
        return createTakerSession(input, {
          ...entropy(),
          sessionId: () => id
        });
      }
    };
    const exact = options({ sessionFactory: randomFactory });
    const first = await exact.api.takeOrder(request);
    await expect(exact.api.takeOrder(request)).resolves.toEqual(first);
    expect(generatedIds).toHaveLength(1);

    const racedRequest = {
      ...request,
      requestId: "99999999-9999-4999-8999-999999999999"
    };
    const [left, right] = await Promise.all([
      exact.api.takeOrder(racedRequest),
      exact.api.takeOrder(racedRequest)
    ]);
    expect(left).toEqual(right);

    exact.sessions.takerStarts.get(requestId)!.intent = {
      ...request,
      fillBaseAmount: "500"
    };
    await expect(exact.api.takeOrder(request))
      .rejects.toThrow(/request ID conflicts/i);
  });

  it("resolves a durable request binding before stale order and moved-funding checks", async () => {
    const current = order();
    const request = {
      requestId,
      address: current.address,
      expectedProjectionId: current.eventId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    };
    let currentWallet = wallet(quoteMint, "usd", "20");
    const fixture = options({
      wallets: { load: async () => currentWallet }
    });
    const first = await fixture.api.takeOrder(request);
    const bookCalls = fixture.books.loadBook.mock.calls.length;
    const mintCalls = fixture.mints.inspectTradeMint.mock.calls.length;
    const spendCalls =
      fixture.spendability.inspectTradeSpendability.mock.calls.length;

    fixture.books.current = order({
      eventId: "99".repeat(32),
      state: {
        ...current.state,
        status: "reserved",
        reserved_amount: "1000",
        remaining_amount: "0"
      }
    });
    currentWallet = { version: 1, revision: 2, pockets: [] };

    await expect(fixture.api.takeOrder(request)).resolves.toEqual(first);
    expect(fixture.books.loadBook).toHaveBeenCalledTimes(bookCalls);
    expect(fixture.mints.inspectTradeMint).toHaveBeenCalledTimes(mintCalls);
    expect(fixture.spendability.inspectTradeSpendability)
      .toHaveBeenCalledTimes(spendCalls);
  });
});
