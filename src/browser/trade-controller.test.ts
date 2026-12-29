import { getPublicKey } from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";
import { PublicOperationError, UNKNOWN_PUBLIC_ERROR } from "../core/public-error.js";

import type { TradeApi, TakeOrderInput } from "../api/trade-api.js";
import type { NostrEvent } from "../order/events.js";
import {
  initialAtomicSwapChoreography
} from "../trade/atomic-messages.js";
import type { TradeSessionRepository } from "../storage/trade-session.js";
import type {
  VerifiedInitialReserveProposal
} from "../trade/messages.js";
import type {
  PublicTradeView,
  TradeSession
} from "../trade/session.js";
import type {
  StartTradeSubscriptionInput
} from "../nostr/trade-subscription.js";
import {
  BrowserTradeController,
  type BrowserTradeControllerOptions
} from "./trade-controller.js";

const sessionId = "11".repeat(32);
const makerKey = Uint8Array.from({ length: 32 }, (_, index) =>
  index === 31 ? 9 : 0
);
const sessionKey = Uint8Array.from({ length: 32 }, (_, index) =>
  index === 31 ? 8 : 0
);
const sessionPubkey = getPublicKey(sessionKey);
const wrapper = {
  id: "22".repeat(32),
  pubkey: "33".repeat(32),
  created_at: 1_800_000_000,
  kind: 1059,
  tags: [["p", getPublicKey(makerKey)], ["expiration", "1800003600"]],
  content: "opaque",
  sig: "44".repeat(64)
} satisfies NostrEvent;

function view(revision = 0): PublicTradeView {
  return {
    revision,
    sessionId,
    reservationId: "55555555-5555-4555-8555-555555555555",
    role: "taker",
    phase: "negotiating",
    orderAddress: `30078:${"66".repeat(32)}:granola:order:v1:77777777-7777-4777-8777-777777777777`,
    offeredProjectionId: "88".repeat(32),
    offeredProjectionRevision: "0",
    reserveProjectionId: null,
    reserveProjectionRevision: null,
    fillProjectionId: null,
    fillProjectionRevision: null,
    pendingOrderPublication: null,
    createdAt: 1_800_000_000,
    updatedAt: 1_800_000_000,
    protocol: {
      localNostrPubkey: null,
      orderAuthorityPubkey: "66".repeat(32),
      counterpartyNostrPubkey: null,
      inbox: {
        status: "unregistered",
        registrationEventId: null,
        relayCount: 0,
        acknowledgements: 0
      },
      messages: []
    },
    terms: {
      baseMint: "https://testnut.cashu.space",
      baseUnit: "sat",
      baseKeyset: "00deadbeefcafeee",
      baseAmount: "1000",
      quoteMint: "https://testnut.cashudevkit.org",
      quoteUnit: "usd",
      quoteKeyset: "00deadbeefcafeff",
      quoteAmount: "20",
      priceCentsPerBtc: "2000000"
    },
    plan: {
      anchor: 1_800_000_000,
      shortLocktime: 1_800_000_600,
      makerClaimCutoff: 1_800_000_480,
      longLocktime: 1_800_001_200,
      takerClaimCutoff: 1_800_001_080,
      reservationExpiresAt: 1_800_001_800,
      refundGuardSeconds: 60
    },
    evidence: {
      makerPubkey: "66".repeat(32),
      commitments: [],
      mintStates: [],
      reserveProjectionId: null,
      reserveProjectionRevision: null,
      fillProjectionId: null,
      fillProjectionRevision: null,
      reservation: {
        proposalSealId: null,
        takerCommitment: null,
        abortSealId: null
      },
      legs: {
        base: {
          tokenCommitment: null,
          validationCommitment: null,
          keysetId: "00deadbeefcafeee",
          proofCount: null,
          fee: null,
          mintState: "UNKNOWN",
          observedAt: null,
          spendCommitment: null,
          claimOperationCommitment: null,
          refundOperationCommitment: null
        },
        quote: {
          tokenCommitment: null,
          validationCommitment: null,
          keysetId: "00deadbeefcafeff",
          proofCount: null,
          fee: null,
          mintState: "UNKNOWN",
          observedAt: null,
          spendCommitment: null,
          claimOperationCommitment: null,
          refundOperationCommitment: null
        }
      }
    }
  };
}

function privateSession(): TradeSession {
  return {
    ...view(),
    schema: "granola/trade-session/v2",
    evidence: {
      ...view().evidence,
      reservation: {
        proposalSealId: null,
        takerCommitment: null,
        abortSeal: null
      }
    },
    privateState: {
      nostrPrivateKey: [...sessionKey].map((byte) =>
        byte.toString(16).padStart(2, "0")
      ).join(""),
      cashuPrivateKey: "99".repeat(32),
      refundPrivateKey: "aa".repeat(32),
      preimage: null,
      htlcHash: null,
      settlementTranscriptHash: null,
      inbox: {
        status: "registered",
        quorum: 2,
        event: { ...wrapper, pubkey: sessionPubkey },
        discoveryRelays: ["wss://one.example", "wss://two.example"],
        inboxRelays: ["wss://inbox.example"],
        receipts: [],
        readbacks: [],
        stagedAt: 1_800_000_000,
        acknowledgedAt: 1_800_000_000,
        registeredAt: 1_800_000_000
      },
      pendingIncoming: null,
      transcript: {
        choreography: initialAtomicSwapChoreography(view().evidence.makerPubkey),
        nextSequence: "0",
        lastRumorId: null,
        lastMessageId: null,
        lastTranscriptHash: null,
        accepted: []
      },
      outbox: null,
      cashuOperation: null,
      legs: {
        base: { token: null, expected: null, observations: [] },
        quote: { token: null, expected: null, observations: [] }
      }
    }
  } as unknown as TradeSession;
}

function setup(options: {
  startGates?: Array<Promise<void> | undefined>;
  wait?: (delayMs: number) => Promise<void>;
  onMakerError?: (message: string) => void;
  makerOrderIds?: string[];
  trades?: PublicTradeView[];
  session?: TradeSession;
} = {}): {
  controller: BrowserTradeController;
  api: {
    listTrades: ReturnType<typeof vi.fn>;
    getTrade: ReturnType<typeof vi.fn>;
    takeOrder: ReturnType<typeof vi.fn>;
    acceptReserveProposal: ReturnType<typeof vi.fn>;
    advanceTrade: ReturnType<typeof vi.fn>;
  };
  subscriptions: StartTradeSubscriptionInput[];
  stops: Array<ReturnType<typeof vi.fn>>;
  transport: {
    bufferLiveEvent: ReturnType<typeof vi.fn>;
    hasBufferedLiveEvent: ReturnType<typeof vi.fn>;
  };
} {
  const publicView = view();
  const api = {
    listTrades: vi.fn(async () => options.trades ?? [publicView]),
    getTrade: vi.fn(async () => publicView),
    takeOrder: vi.fn(async (_input: TakeOrderInput) => publicView),
    acceptReserveProposal: vi.fn(async (_proposal: VerifiedInitialReserveProposal) => publicView),
    advanceTrade: vi.fn(async () => view(1))
  };
  const subscriptions: Array<Parameters<NonNullable<
    BrowserTradeControllerOptions["startSubscription"]
  >>[0]> = [];
  const stops: Array<ReturnType<typeof vi.fn>> = [];
  const bufferedRecipients = new Set<string>();
  const transport = {
    createRegistration: vi.fn(() => wrapper),
    publishRegistration: vi.fn(async () => ({
      event: wrapper,
      receipts: [],
      readback: [],
      confirmed: ["wss://inbox.example"]
    })),
    bufferLiveEvent: vi.fn((recipient: string) => {
      bufferedRecipients.add(recipient);
    }),
    hasBufferedLiveEvent: vi.fn((recipient: string) =>
      bufferedRecipients.has(recipient)
    )
  };
  const controller = new BrowserTradeController({
    api: api as unknown as TradeApi,
    sessions: {
      get: vi.fn(async () => options.session ?? privateSession())
    } as unknown as TradeSessionRepository,
    transport,
    inboxPort: {} as BrowserTradeControllerOptions["inboxPort"],
    inboxRelay: "wss://inbox.example",
    makerIdentity: {
      listOrderAuthorities: vi.fn(async () => new Map(
        (options.makerOrderIds ?? ["11111111-1111-4111-8111-111111111111"]).map(id => [id, getPublicKey(makerKey)])
      )),
      useOrderSecretKey: vi.fn(async (orderId, action) => {
        expect(options.makerOrderIds ?? ["11111111-1111-4111-8111-111111111111"]).toContain(orderId);
        return action(makerKey.slice());
      })
    },
    now: () => 1_800_000_000,
    ...(options.wait === undefined ? {} : { wait: options.wait }),
    ...(options.onMakerError === undefined ? {} : { onMakerError: options.onMakerError }),
    startSubscription: vi.fn(async (input) => {
      const startIndex = subscriptions.length;
      subscriptions.push(input);
      const stop = vi.fn();
      stops.push(stop);
      await options.startGates?.[startIndex];
      return { restart: {
        recipientPubkey: input.recipientPubkey,
        inboxRelays: [...input.inboxRelays],
        cursor: { ...input.cursor }
      }, stop };
    }),
    openProposal: vi.fn(async () => ({ message: {} } as VerifiedInitialReserveProposal))
  });
  return { controller, api, subscriptions, stops, transport };
}

describe("BrowserTradeController", () => {
  it("redacts untrusted maker callback messages before reporting them", async () => {
    const onMakerError = vi.fn();
    const { controller, subscriptions } = setup({ onMakerError });
    await controller.enableMaker();
    subscriptions[0]!.onError({ relay: "wss://inbox.example", kind: "event_callback", message: "offline-maker-private-sentinel" });
    expect(onMakerError).toHaveBeenCalledExactlyOnceWith(UNKNOWN_PUBLIC_ERROR);
    controller.stop();
  });

  it("registers and keeps the maker order-key inbox open", async () => {
    const { controller, subscriptions } = setup();
    const result = await controller.enableMaker();

    expect(result).toEqual({
      makerPubkey: getPublicKey(makerKey),
      inboxRelay: "wss://inbox.example"
    });
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({
      recipientPubkey: getPublicKey(makerKey),
      inboxRelays: ["wss://inbox.example"],
      cursor: { since: 1_799_827_200 }
    });
  });

  it("single-flights concurrent maker startup without duplicate subscriptions", async () => {
    let releaseSubscription!: () => void;
    const subscriptionGate = new Promise<void>((resolve) => {
      releaseSubscription = resolve;
    });
    const { controller, subscriptions } = setup({
      startGates: [subscriptionGate]
    });

    const first = controller.enableMaker();
    const second = controller.enableMaker();
    await vi.waitFor(() => expect(subscriptions).toHaveLength(1));
    releaseSubscription();
    await Promise.all([first, second]);

    expect(subscriptions).toHaveLength(1);
  });

  it("syncs maker listeners when orders are added or removed without reloading", async () => {
    const orderA = "11111111-1111-4111-8111-111111111111";
    const orderB = "22222222-2222-4222-8222-222222222222";
    const orderIds = [orderA];
    const { controller, subscriptions, stops } = setup({ makerOrderIds: orderIds });

    await controller.enableMaker();
    expect(subscriptions).toHaveLength(1);

    orderIds.push(orderB);
    await controller.enableMaker();
    expect(subscriptions).toHaveLength(2);

    orderIds.splice(0, 1);
    await controller.enableMaker();
    expect(stops[0]).toHaveBeenCalledOnce();
    expect(subscriptions).toHaveLength(2);
  });

  it("opens a proposal from the live maker inbox and persists its maker session", async () => {
    const { controller, api, subscriptions } = setup();
    await controller.enableMaker();
    await subscriptions[0]!.onEvent(wrapper, "wss://inbox.example");

    expect(api.acceptReserveProposal).toHaveBeenCalledOnce();
  });

  it("automatically advances an accepted maker session", async () => {
    const makerTrade = { ...view(), role: "maker" as const };
    const { controller, api, subscriptions } = setup({
      trades: [makerTrade]
    });
    api.acceptReserveProposal.mockResolvedValue(makerTrade);
    api.getTrade.mockResolvedValue(makerTrade);
    api.advanceTrade.mockResolvedValueOnce({
      ...makerTrade,
      revision: 1,
      phase: "filled"
    });

    await controller.enableMaker();
    await subscriptions[0]!.onEvent(wrapper, "wss://inbox.example");

    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
  });

  it("keeps terminal history visible without opening a session inbox or resuming settlement", async () => {
    const trades = (["filled", "released", "frozen"] as const).map((phase, i) => ({
      ...view(), phase, sessionId: String(i + 1).repeat(64)
    }));
    const { controller, api, subscriptions } = setup({ trades });
    expect(await controller.resume()).toEqual(trades);
    expect(api.getTrade).not.toHaveBeenCalled();
    expect(api.advanceTrade).not.toHaveBeenCalled();
    expect(subscriptions).toHaveLength(0);
  });

  it("delays closing even a subscription that finishes starting after settlement", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { controller, api, stops } = setup({ startGates: [gate] });
    api.advanceTrade.mockResolvedValueOnce(view(1)).mockResolvedValueOnce({ ...view(2), phase: "filled" });
    try {
      await controller.advanceTrade(sessionId);
      await controller.advanceTrade(sessionId);
      release();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(stops[0]).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120_001);
      expect(stops[0]).toHaveBeenCalledOnce();
      controller.stop();
      expect(stops[0]).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each(["shutdown", "disconnect", "recovery"])("handles %s during delayed inbox cleanup", async scenario => {
    vi.useFakeTimers();
    const { controller, api, stops, subscriptions, transport } = setup();
    const inactive = { ...view(2), phase: "frozen" as const };
    api.advanceTrade.mockResolvedValueOnce(view(1)).mockResolvedValueOnce(inactive);
    api.getTrade.mockResolvedValue(inactive);
    try {
      await controller.advanceTrade(sessionId);
      await vi.advanceTimersByTimeAsync(0);
      await controller.advanceTrade(sessionId);
      await subscriptions[0]!.onEvent(wrapper, "wss://inbox.example");
      expect(transport.bufferLiveEvent).not.toHaveBeenCalled();
      expect(api.advanceTrade).toHaveBeenCalledTimes(2);
      expect(stops[0]).not.toHaveBeenCalled();
      if (scenario === "recovery") {
        api.advanceTrade.mockResolvedValueOnce({ ...inactive, recoveryRequired: true });
        await controller.advanceTrade(sessionId);
      } else if (scenario === "shutdown") {
        controller.stop();
      } else {
        subscriptions[0]!.onError({ relay: "wss://inbox.example", kind: "relay_closed", message: "closed" });
      }
      expect(stops[0]).toHaveBeenCalledTimes(scenario === "recovery" ? 0 : 1);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(stops[0]).toHaveBeenCalledTimes(scenario === "recovery" ? 0 : 1);
      expect(subscriptions).toHaveLength(1);
      controller.stop();
      expect(stops[0]).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("resumes only one maker settlement when old duplicate sessions exist", async () => {
    const older = {
      ...view(),
      sessionId: "aa".repeat(32),
      role: "maker" as const,
      createdAt: 1_800_000_000,
      updatedAt: 1_800_000_001
    };
    const newer = {
      ...older,
      sessionId: "bb".repeat(32),
      createdAt: 1_800_000_002,
      updatedAt: 1_800_000_003
    };
    const { controller, api } = setup({ trades: [older, newer] });
    api.getTrade.mockImplementation(async (id: string) =>
      id === older.sessionId ? older : newer
    );
    api.advanceTrade.mockImplementation(async (id: string) => ({
      ...(id === older.sessionId ? older : newer),
      revision: 1,
      phase: "filled"
    }));

    await controller.resume();

    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    expect(api.advanceTrade).toHaveBeenCalledWith(newer.sessionId);
  });

  it("prefers the session that already advanced the order projection", async () => {
    const advanced = {
      ...view(),
      sessionId: "aa".repeat(32),
      role: "maker" as const,
      phase: "reserved" as const,
      createdAt: 1_800_000_000,
      updatedAt: 1_800_000_001
    };
    const staleNewer = {
      ...advanced,
      sessionId: "bb".repeat(32),
      phase: "negotiating" as const,
      createdAt: 1_800_000_002,
      updatedAt: 1_800_000_003
    };
    const { controller, api } = setup({
      trades: [advanced, staleNewer]
    });
    api.getTrade.mockImplementation(async (id: string) =>
      id === advanced.sessionId ? advanced : staleNewer
    );
    api.advanceTrade.mockImplementation(async (id: string) => ({
      ...(id === advanced.sessionId ? advanced : staleNewer),
      revision: 1,
      phase: "filled"
    }));

    await controller.resume();

    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    expect(api.advanceTrade).toHaveBeenCalledWith(advanced.sessionId);
  });

  it("resumes financial recovery while the relay subscription is still pending", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const recovering = { ...view(), phase: "waiting_quote_refund" as const };
    const { controller, api } = setup({ trades: [recovering], startGates: [gate] });
    api.getTrade.mockResolvedValue(recovering);
    api.advanceTrade.mockResolvedValue({ ...view(1), phase: "released" });
    await controller.resume();
    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    release();
    controller.stop();
  });

  it("resumes a legacy frozen journal that still owns recovery obligations", async () => {
    const frozen = { ...view(), role: "maker" as const, phase: "frozen" as const, recoveryRequired: true as const };
    const { controller, api } = setup({ trades: [frozen] });
    api.getTrade.mockResolvedValue(frozen);
    api.advanceTrade.mockResolvedValue({ ...view(1), phase: "released" });
    await controller.resume();
    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    controller.stop();
  });

  it("automatically resumes a stalled taker settlement from its durable phase", async () => {
    const stalled = {
      ...view(),
      phase: "base_locked" as const,
      revision: 4
    };
    const { controller, api } = setup({ trades: [stalled] });
    api.getTrade.mockResolvedValue(stalled);
    api.advanceTrade.mockResolvedValue({
      ...stalled,
      phase: "filled",
      revision: 5
    });

    await controller.resume();

    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    expect(api.advanceTrade).toHaveBeenCalledWith(stalled.sessionId);
  });

  it("silently reconnects a maker inbox after a transient relay close", async () => {
    const onMakerError = vi.fn();
    const { controller, subscriptions, stops } = setup({ onMakerError });
    await controller.enableMaker();

    subscriptions[0]!.onError({
      relay: "wss://inbox.example",
      kind: "relay_closed",
      message: "Inbox relay subscription closed unexpectedly"
    });

    await vi.waitFor(() => expect(subscriptions).toHaveLength(2));
    expect(stops[0]).toHaveBeenCalledOnce();
    expect(onMakerError).not.toHaveBeenCalled();
  });

  it("recovers when the relay closes before subscription startup completes", async () => {
    let releaseSubscription!: () => void;
    const subscriptionGate = new Promise<void>((resolve) => {
      releaseSubscription = resolve;
    });
    const onMakerError = vi.fn();
    const { controller, subscriptions, stops } = setup({
      startGates: [subscriptionGate],
      onMakerError
    });

    const enabling = controller.enableMaker();
    await vi.waitFor(() => expect(subscriptions).toHaveLength(1));
    subscriptions[0]!.onError({
      relay: "wss://inbox.example",
      kind: "relay_closed",
      message: "Inbox relay subscription closed unexpectedly"
    });
    releaseSubscription();
    await enabling;

    await vi.waitFor(() => expect(subscriptions).toHaveLength(2));
    expect(stops[0]).toHaveBeenCalledOnce();
    expect(onMakerError).not.toHaveBeenCalled();
  });

  it("uses an incoming DM to resume the full settlement loop", async () => {
    const { controller, api, subscriptions } = setup();
    api.advanceTrade
      .mockResolvedValueOnce(view(1))
      .mockResolvedValueOnce({ ...view(2), phase: "filled" });
    const input: TakeOrderInput = {
      requestId: "99999999-9999-4999-8999-999999999999",
      address: view().orderAddress,
      expectedProjectionId: view().offeredProjectionId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    };
    expect(await controller.takeOrder(input)).toEqual(view());
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toMatchObject({
      recipientPubkey: sessionPubkey,
      cursor: { since: 1_799_827_200 }
    });

    await subscriptions[0]!.onEvent(wrapper, "wss://inbox.example");
    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledTimes(2));
  });

  it("single-flights concurrent settlement runners for the same session", async () => {
    let releaseAdvance!: () => void;
    const advanceGate = new Promise<void>((resolve) => {
      releaseAdvance = resolve;
    });
    const { controller, api } = setup();
    api.advanceTrade.mockImplementationOnce(async () => {
      await advanceGate;
      return { ...view(1), phase: "filled" };
    });

    const first = controller.runUntilSettled(sessionId);
    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    const second = controller.runUntilSettled(sessionId);

    expect(second).toBe(first);
    releaseAdvance();
    await Promise.all([first, second]);
    expect(api.advanceTrade).toHaveBeenCalledOnce();
  });

  it.each(["released", "frozen"] as const)("stops a mid-swap abort in %s without another settlement action", async phase => {
    const { controller, api } = setup();
    api.getTrade.mockResolvedValue({ ...view(), phase: "base_locked" });
    api.advanceTrade.mockResolvedValueOnce({ ...view(1), phase });
    await expect(controller.runUntilSettled(sessionId)).rejects.toThrow(`terminal phase ${phase}`);
    expect(api.advanceTrade).toHaveBeenCalledOnce();
  });

  it("runs one durable action at a time until filled and returns only redacted checkpoints", async () => {
    const wait = vi.fn(async () => undefined);
    const { controller, api } = setup({ wait });
    api.getTrade
      .mockResolvedValueOnce(view())
      .mockResolvedValueOnce(view());
    api.advanceTrade
      .mockRejectedValueOnce(new Error("No private trade message is available"))
      .mockResolvedValueOnce(view(1))
      .mockResolvedValueOnce({ ...view(2), phase: "filled" });

    const result = await controller.runUntilSettled(sessionId);

    expect(wait).toHaveBeenCalledWith(5_000);
    expect(api.advanceTrade).toHaveBeenCalledTimes(3);
    expect(result).toEqual({
      sessionId,
      finalPhase: "filled",
      checkpoints: [
        { revision: 0, phase: "negotiating", role: "taker" },
        { revision: 1, phase: "negotiating", role: "taker" },
        { revision: 2, phase: "filled", role: "taker" }
      ]
    });
    expect(JSON.stringify(result)).not.toMatch(
      /token|proof|preimage|private|secret|nostr|cashu/i
    );
  });

  it("waits through more than 200 idle recovery polls without exhausting its action allowance", async () => {
    const wait = vi.fn(async () => undefined);
    const { controller, api } = setup({ wait });
    const waiting = { ...view(), phase: "waiting_quote_refund" as const };
    api.getTrade.mockResolvedValue(waiting);
    let polls = 0;
    api.advanceTrade.mockImplementation(async () => ++polls <= 205
      ? waiting
      : { ...view(1), phase: "filled" });

    await expect(controller.runUntilSettled(sessionId)).resolves.toMatchObject({ finalPhase: "filled" });
    expect(api.advanceTrade).toHaveBeenCalledTimes(206);
    expect(wait).toHaveBeenCalledTimes(205);
    expect(wait).toHaveBeenCalledWith(5_000);
  });

  it.each([false, true])("retries pending mint recovery across the public boundary (sanitized=%s)", async sanitized => {
    const { TradeRecoveryPendingError } = await import("../trade/model.js");
    const wait = vi.fn(async () => undefined);
    const { controller, api } = setup({ wait });
    const pending = new TradeRecoveryPendingError();
    api.advanceTrade.mockRejectedValueOnce(sanitized ? new PublicOperationError(pending) : pending)
      .mockResolvedValueOnce({ ...view(1), phase: "filled" });
    await expect(controller.runUntilSettled(sessionId)).resolves.toMatchObject({ finalPhase: "filled" });
    expect(wait).toHaveBeenCalledWith(5_000);
    expect(api.advanceTrade).toHaveBeenCalledTimes(2);
  });

  it("reports a financial recovery deadline for repeated prepared-operation failures before a refund phase", async () => {
    const { TradeRecoveryPendingError } = await import("../trade/model.js");
    const { controller, api } = setup({ wait: async () => undefined });
    api.advanceTrade.mockRejectedValue(new PublicOperationError(new TradeRecoveryPendingError()));
    await expect(controller.runUntilSettled(sessionId)).rejects.toThrow("Trade recovery did not finish before the agent deadline");
    expect(api.advanceTrade).toHaveBeenCalledTimes(2400);
  });

  it("keeps retrying a due refund through mint outages", async () => {
    const wait = vi.fn(async () => undefined);
    const { controller, api } = setup({ wait });
    const recovering = { ...view(), phase: "waiting_quote_refund" as const };
    api.getTrade.mockResolvedValue(recovering);
    let failures = 0;
    api.advanceTrade.mockImplementation(async () => {
      if (++failures <= 205) throw new Error("Synthetic mint outage");
      return { ...view(1), phase: "released" };
    });
    await expect(controller.runUntilSettled(sessionId)).rejects.toThrow("terminal phase released");
    expect(api.advanceTrade).toHaveBeenCalledTimes(206);
    expect(wait).toHaveBeenCalledTimes(205);
  });

  it("keeps settling while a live inbox subscription is still connecting", async () => {
    let releaseSubscription!: () => void;
    const subscriptionGate = new Promise<void>((resolve) => {
      releaseSubscription = resolve;
    });
    const { controller, api, subscriptions } = setup({
      startGates: [subscriptionGate]
    });
    api.advanceTrade.mockResolvedValueOnce({ ...view(1), phase: "filled" });

    const result = await Promise.race([
      controller.runUntilSettled(sessionId),
      new Promise<"timed-out">((resolve) =>
        setTimeout(() => resolve("timed-out"), 50)
      )
    ]);

    expect(result).toMatchObject({ finalPhase: "filled" });
    expect(subscriptions).toHaveLength(1);
    releaseSubscription();
  });

  it("wakes an active settlement run immediately when a peer DM arrives", async () => {
    const wait = vi.fn(() => new Promise<void>(() => undefined));
    const { controller, api, subscriptions } = setup({ wait });
    api.advanceTrade
      .mockRejectedValueOnce(new Error("No private trade message is available"))
      .mockResolvedValueOnce({ ...view(2), phase: "filled" });
    await controller.takeOrder({
      requestId: "99999999-9999-4999-8999-999999999999",
      address: view().orderAddress,
      expectedProjectionId: view().offeredProjectionId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    });

    const settlement = controller.runUntilSettled(sessionId);
    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    await subscriptions[0]!.onEvent(wrapper, "wss://inbox.example");

    await expect(settlement).resolves.toMatchObject({ finalPhase: "filled" });
    expect(api.advanceTrade).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(5_000);
  });

  it("delivers a live wrapper before polling the relay fallback", async () => {
    const waiting = privateSession();
    waiting.role = "maker";
    const wait = vi.fn(() => new Promise<void>(() => undefined));
    const { controller, api, subscriptions, transport } = setup({
      session: waiting,
      wait
    });
    api.advanceTrade.mockResolvedValueOnce({
      ...view(1),
      role: "maker",
      phase: "filled"
    });

    const settlement = controller.runUntilSettled(sessionId);
    await vi.waitFor(() => expect(subscriptions).toHaveLength(1));
    expect(api.advanceTrade).not.toHaveBeenCalled();

    await subscriptions[0]!.onEvent(wrapper, "wss://inbox.example");

    await expect(settlement).resolves.toMatchObject({ finalPhase: "filled" });
    expect(transport.bufferLiveEvent).toHaveBeenCalledWith(sessionPubkey, wrapper);
    expect(api.advanceTrade).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledWith(5_000);
  });

  it("reopens a session inbox after its relay subscription closes", async () => {
    const { controller, api, subscriptions, stops } = setup();
    api.advanceTrade.mockResolvedValueOnce({
      ...view(1),
      phase: "filled"
    });
    await controller.takeOrder({
      requestId: "99999999-9999-4999-8999-999999999999",
      address: view().orderAddress,
      expectedProjectionId: view().offeredProjectionId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    });

    subscriptions[0]!.onError({
      relay: "wss://inbox.example",
      kind: "relay_closed",
      message: "Inbox relay subscription closed unexpectedly"
    });

    await vi.waitFor(() => expect(subscriptions).toHaveLength(2));
    expect(stops[0]).toHaveBeenCalledOnce();
    expect(subscriptions[1]).toMatchObject({
      recipientPubkey: sessionPubkey,
      cursor: { since: 1_799_827_200 }
    });

    await subscriptions[1]!.onEvent(wrapper, "wss://inbox.example");
    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
  });

  it("does not restart a stale duplicate maker session from relay backlog", async () => {
    const older = {
      ...view(),
      sessionId: "aa".repeat(32),
      role: "maker" as const,
      createdAt: 1_800_000_000,
      updatedAt: 1_800_000_001
    };
    const newer = {
      ...older,
      sessionId: "bb".repeat(32),
      createdAt: 1_800_000_002,
      updatedAt: 1_800_000_003
    };
    const { controller, api, subscriptions } = setup({
      trades: [older, newer]
    });
    api.acceptReserveProposal.mockResolvedValue(older);
    api.getTrade.mockImplementation(async (id: string) =>
      id === older.sessionId ? older : newer
    );
    api.advanceTrade.mockImplementation(async (id: string) => ({
      ...(id === older.sessionId ? older : newer),
      revision: 1,
      phase: "filled"
    }));

    await controller.enableMaker();
    await subscriptions[0]!.onEvent(wrapper, "wss://inbox.example");

    await vi.waitFor(() => expect(api.advanceTrade).toHaveBeenCalledOnce());
    expect(api.advanceTrade).toHaveBeenCalledWith(newer.sessionId);
  });

  it("single-flights a reconnect racing durable resume", async () => {
    let releaseReconnect!: () => void;
    const reconnectGate = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });
    const { controller, subscriptions } = setup({
      startGates: [undefined, reconnectGate]
    });
    await controller.takeOrder({
      requestId: "99999999-9999-4999-8999-999999999999",
      address: view().orderAddress,
      expectedProjectionId: view().offeredProjectionId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    });

    subscriptions[0]!.onError({
      relay: "wss://inbox.example",
      kind: "relay_closed",
      message: "Inbox relay subscription closed unexpectedly"
    });
    await vi.waitFor(() => expect(subscriptions).toHaveLength(2));
    const resumed = controller.resume();
    releaseReconnect();
    await resumed;

    expect(subscriptions).toHaveLength(2);
  });

  it("discards a reconnect that completes after the controller stops", async () => {
    let releaseReconnect!: () => void;
    const reconnectGate = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });
    const { controller, subscriptions, stops } = setup({
      startGates: [undefined, reconnectGate]
    });
    await controller.takeOrder({
      requestId: "99999999-9999-4999-8999-999999999999",
      address: view().orderAddress,
      expectedProjectionId: view().offeredProjectionId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    });

    subscriptions[0]!.onError({
      relay: "wss://inbox.example",
      kind: "relay_closed",
      message: "Inbox relay subscription closed unexpectedly"
    });
    await vi.waitFor(() => expect(subscriptions).toHaveLength(2));
    controller.stop();
    releaseReconnect();
    await vi.waitFor(() => expect(stops[1]).toHaveBeenCalledOnce());
    controller.stop();

    expect(stops[1]).toHaveBeenCalledOnce();
  });

  it("closes retained subscriptions and never returns their secret keys", async () => {
    const { controller, stops } = setup();
    await controller.enableMaker();
    await controller.takeOrder({
      requestId: "99999999-9999-4999-8999-999999999999",
      address: view().orderAddress,
      expectedProjectionId: view().offeredProjectionId,
      expectedRevision: "0",
      fillBaseAmount: "1000"
    });

    controller.stop();
    expect(stops).toHaveLength(2);
    expect(stops.every((stop) => stop.mock.calls.length === 1)).toBe(true);
    expect(JSON.stringify(await controller.listTrades())).not.toContain("nostrPrivateKey");
  });
});
