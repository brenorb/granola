import { describe, expect, it, vi } from "vitest";
import { OutputData } from "@cashu/cashu-ts";
import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";

import type { OrderApi } from "../api/order-api.js";
import type {
  CompletedLock,
  PreparedTradeOperation,
  CashuTradeClient
} from "../cashu/trade-client.js";
import type { WalletState } from "../core/wallet.js";
import type { NostrTradeTransport } from "../nostr/trade-transport.js";
import { createInboxList } from "../nostr/inbox.js";
import { RESOURCE_LIMITS } from "../core/resource-limits.js";
import { TradeRecoveryPendingError } from "./model.js";
import {
  createProjectionTemplate,
  parseProjectionEvent,
  type NostrEvent
} from "../order/events.js";
import {
  createOrderState,
  fillOrder,
  reserveOrder
} from "../order/model.js";
import type { OrderOutboxEntry, OrderOutboxPort } from "../storage/order-outbox.js";
import type { ProofReservationRepository } from "../storage/proof-reservation-repository.js";
import type { WalletRepository } from "../storage/wallet-repository.js";
import type { CoordinatorAction } from "./coordinator-plan.js";
import {
  GranolaCoordinatorEffects,
  type CoordinatorOrderReadPort,
  type PublishedOrderProjection
} from "./effects.js";
import type { TradeSession } from "./session.js";

const NOW = 1_800_000_100;
const SESSION_ID = "11".repeat(32);
const ORDER_ID = "22222222-2222-4222-8222-222222222222";
const MAKER = "22".repeat(32);
const DISCOVERY_RELAYS = [
  "wss://discovery-one.example",
  "wss://discovery-two.example"
];
const INBOX_RELAYS = ["wss://inbox.example"];
const ORDER_SIGNING_KEY = new Uint8Array(32).fill(12);
const capacityOutput = OutputData.serialize(OutputData.createSingleRandomData(20, "00deadbeefcafeee"));

function clone<T>(value: T): T {
  return structuredClone(value);
}

function event(
  kind: number,
  idByte: string,
  tags: string[][] = []
): NostrEvent {
  return {
    kind,
    created_at: NOW - 100,
    tags,
    content: "",
    id: idByte.repeat(32),
    pubkey: MAKER,
    sig: "ee".repeat(64)
  };
}

async function publishedFill(): Promise<PublishedOrderProjection> {
  const maker = getPublicKey(ORDER_SIGNING_KEY);
  const initial = createOrderState({
    orderId: ORDER_ID,
    createdAt: NOW - 200,
    expiresAt: NOW + 2_000,
    side: "sell",
    baseUnit: "sat",
    quoteUnit: "usd",
    offered: { unit: "sat", mint: "https://testnut.cashu.space" },
    requested: {
      unit: "usd",
      acceptableMints: ["https://testnut.cashudevkit.org"]
    },
    amount: "20",
    priceCentsPerBtc: "5000000"
  });
  const reserved = reserveOrder(initial, {
    reservationId: "11111111-1111-4111-8111-111111111111",
    amount: "20",
    acceptedAt: NOW - 150,
    expiresAt: NOW + 1_700,
    proposalEventId: "31".repeat(32),
    takerCommitment: "32".repeat(32)
  });
  const filled = fillOrder(reserved, {
    reservationId: reserved.reservation!.id,
    amount: reserved.reservation!.amount
  });
  const projection = finalizeEvent(
    await createProjectionTemplate(filled, maker, NOW - 120),
    ORDER_SIGNING_KEY
  );
  const record = await parseProjectionEvent(projection, verifyEvent);
  return {
    eventId: projection.id,
    revision: filled.revision,
    projection,
    record
  };
}

function preparedOperation(): PreparedTradeOperation {
  return {
    version: 1,
    kind: "outgoing-lock",
    mintUrl: "https://testnut.cashu.space",
    unit: "sat",
    preview: {
      amount: "20",
      fees: "0",
      keysetId: "base-keyset",
      inputs: [],
      keepOutputs: [],
      sendOutputs: [clone(capacityOutput)]
    },
    spentSecrets: ["proof-unreserved"],
    expected: {
      mintUrl: "https://testnut.cashu.space",
      unit: "sat",
      amount: "20",
      hash: "44".repeat(32),
      receiverPubkey: "55".repeat(32),
      refundPubkey: "66".repeat(32),
      locktime: NOW + 1_100,
      leg: "base",
      refundHorizon: NOW + 1_160,
      deadlines: {
        short: NOW + 500,
        long: NOW + 1_100,
        minimumGap: 600
      },
      binding: {
        protocolVersion: "1",
        network: "cashu-testnet-v1",
        orderId: ORDER_ID,
        reservationId: "11111111-1111-4111-8111-111111111111",
        sessionId: SESSION_ID,
        direction: "base",
        transcriptHash: "77".repeat(32)
      }
    },
    operationCommitment: "88".repeat(32)
  };
}

function baseSession(): TradeSession {
  const inboxEvent = event(10050, "07", [["relay", INBOX_RELAYS[0]!]]);
  return {
    schema: "granola/trade-session/v2",
    revision: 4,
    sessionId: SESSION_ID,
    reservationId: "11111111-1111-4111-8111-111111111111",
    role: "maker",
    phase: "base_locked",
    orderAddress: `30078:${MAKER}:granola:order:v1:${ORDER_ID}`,
    offeredProjectionId: "33".repeat(32),
    offeredProjectionRevision: "0",
    reserveProjectionId: "34".repeat(32),
    reserveProjectionRevision: "1",
    fillProjectionId: null,
    fillProjectionRevision: null,
    pendingOrderPublication: null,
    createdAt: NOW - 100,
    updatedAt: NOW - 10,
    terms: {
      baseMint: "https://testnut.cashu.space",
      baseUnit: "sat",
      baseKeyset: "base-keyset",
      baseAmount: "20",
      quoteMint: "https://testnut.cashudevkit.org",
      quoteUnit: "usd",
      quoteKeyset: "quote-keyset",
      quoteAmount: "1",
      priceCentsPerBtc: "5000000"
    },
    plan: {
      anchor: NOW - 100,
      shortLocktime: NOW + 500,
      makerClaimCutoff: NOW + 380,
      longLocktime: NOW + 1_100,
      takerClaimCutoff: NOW + 980,
      reservationExpiresAt: NOW + 1_700,
      refundGuardSeconds: 60
    },
    evidence: {
      makerPubkey: MAKER,
      commitments: [],
      mintStates: [],
      reserveProjectionId: "34".repeat(32),
      reserveProjectionRevision: "1",
      fillProjectionId: null,
      fillProjectionRevision: null,
      reservation: {
        proposalSealId: "35".repeat(32),
        takerCommitment: "36".repeat(32),
        abortSeal: null
      },
      legs: {
        base: {
          tokenCommitment: null,
          validationCommitment: null,
          keysetId: "base-keyset",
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
          keysetId: "quote-keyset",
          proofCount: null,
          fee: null,
          mintState: "UNKNOWN",
          observedAt: null,
          spendCommitment: null,
          claimOperationCommitment: null,
          refundOperationCommitment: null
        }
      }
    },
    privateState: {
      nostrPrivateKey: "01".repeat(32),
      cashuPrivateKey: "02".repeat(32),
      refundPrivateKey: "03".repeat(32),
      preimage: "04".repeat(32),
      htlcHash: "44".repeat(32),
      settlementTranscriptHash: "77".repeat(32),
      inbox: {
        status: "registered",
        quorum: 2,
        event: inboxEvent,
        discoveryRelays: [...DISCOVERY_RELAYS],
        inboxRelays: [...INBOX_RELAYS],
        receipts: DISCOVERY_RELAYS.map((relay) => ({
          relay,
          ok: true,
          message: "stored"
        })),
        readbacks: DISCOVERY_RELAYS.map((relay) => ({
          relay,
          found: true,
          event: inboxEvent,
          observedAt: NOW - 90
        })),
        stagedAt: NOW - 100,
        acknowledgedAt: NOW - 90,
        registeredAt: NOW - 90
      },
      pendingIncoming: null,
      transcript: {
        choreography: {
          phase: "awaiting_base_lock",
          participants: {
            makerOrderPubkey: MAKER,
            makerSessionPubkey: "55".repeat(32),
            takerSessionPubkey: "56".repeat(32),
            makerCashuPubkey: "57".repeat(32),
            takerCashuPubkey: "55".repeat(32),
            makerRefundPubkey: "66".repeat(32),
            takerRefundPubkey: "58".repeat(32)
          },
          refundedLegs: []
        },
        nextSequence: "3",
        lastRumorId: "90".repeat(32),
        lastMessageId: "91".repeat(32),
        lastTranscriptHash: "77".repeat(32),
        accepted: []
      },
      outbox: null,
      cashuOperation: null,
      legs: {
        base: {
          token: null,
          expected: preparedOperation().expected,
          observations: []
        },
        quote: { token: null, expected: null, observations: [] }
      }
    }
  };
}

function stagedDeliverySession(): TradeSession {
  const current = baseSession();
  current.privateState.outbox = {
    message: {
      schema: "granola/dm/v1",
      deployment: "cashu-testnet-v1",
      type: "base_lock",
      message_id: "11111111-1111-4111-8111-111111111112",
      session_id: current.sessionId,
      reservation_id: current.reservationId,
      order_address: current.orderAddress,
      order_projection_id: current.reserveProjectionId!,
      order_revision: current.reserveProjectionRevision!,
      maker_order_pubkey: MAKER,
      author_pubkey: "55".repeat(32),
      recipient_pubkey: "56".repeat(32),
      sequence: "3",
      previous_message_id: "91".repeat(32),
      previous_transcript_hash: "77".repeat(32),
      sent_at: NOW - 10,
      expires_at: NOW + 300,
      terms_hash: "92".repeat(32),
      body: {
        schema: "granola/atomic-swap-body/v1",
        cashu_token: "cashuBprivate",
        token_commitment: "93".repeat(32),
        validation_commitment: "98".repeat(32),
        settlement_hash: "44".repeat(32),
        mint: current.terms.baseMint,
        unit: current.terms.baseUnit,
        keyset: current.terms.baseKeyset,
        amount: current.terms.baseAmount,
        receiver_cashu_pubkey: "55".repeat(32),
        refund_cashu_pubkey: "66".repeat(32),
        locktime: current.plan.longLocktime
      }
    },
    rumor: {
      kind: 14,
      created_at: NOW - 10,
      tags: [["p", "56".repeat(32)]],
      content: "encrypted-rumor",
      id: "94".repeat(32),
      pubkey: "55".repeat(32)
    },
    seal: event(13, "95"),
    wrapper: event(1059, "96", [["p", "56".repeat(32)]]),
    recipientInboxListId: "97".repeat(32),
    recipientRelays: ["wss://recipient.example"],
    receipts: [],
    nextChoreography: {
      phase: "awaiting_base_lock_ack",
      participants: clone(current.privateState.transcript.choreography.participants),
      refundedLegs: []
    },
    status: "staged"
  };
  return current;
}

function stagedOrderSession(): TradeSession {
  const current = baseSession();
  current.pendingOrderPublication = {
    operation: "reserve",
    orderId: ORDER_ID,
    projection: event(30078, "a2"),
    receipts: [],
    status: "staged",
    stagedAt: NOW - 10,
    acknowledgedAt: null,
    committedAt: null
  };
  return current;
}

function walletState(): WalletState {
  return {
    version: 1,
    revision: 7,
    pockets: [{
      mintUrl: "https://testnut.cashu.space",
      unit: "sat",
      proofs: [{
        amount: "8",
        id: "base-keyset",
        secret: "proof-reserved",
        C: "point-reserved"
      }, {
        amount: "32",
        id: "base-keyset",
        secret: "proof-unreserved",
        C: "point-unreserved"
      }]
    }]
  };
}

interface Harness {
  effects: GranolaCoordinatorEffects;
  orderApi: {
    ensureReserveStaged: ReturnType<typeof vi.fn>;
    publishNextStage: ReturnType<typeof vi.fn>;
    clearAcknowledgedOrderPublication: ReturnType<typeof vi.fn>;
  };
  orderOutbox: {
    load: ReturnType<typeof vi.fn>;
  };
  orderReader: {
    loadPublishedProjection: ReturnType<typeof vi.fn>;
    loadLatestPublishedProjection: ReturnType<typeof vi.fn>;
  };
  nostr: {
    discoverInbox: ReturnType<typeof vi.fn>;
    publishRegistration: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    read: ReturnType<typeof vi.fn>;
  };
  cashu: {
    prepareOutgoingLock: ReturnType<typeof vi.fn>;
    completeOutgoingLock: ReturnType<typeof vi.fn>;
    completeClaim: ReturnType<typeof vi.fn>;
    completeRefund: ReturnType<typeof vi.fn>;
    recoverOperation: ReturnType<typeof vi.fn>;
    observeSpentInternal: ReturnType<typeof vi.fn>;
    refreshClock: ReturnType<typeof vi.fn>;
  };
  wallet: {
    load: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
  };
  reservations: {
    load: ReturnType<typeof vi.fn>;
    reserve: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };
  withWalletLock: ReturnType<typeof vi.fn>;
}

function harness(): Harness {
  const orderApi = {
    ensureReserveStaged: vi.fn(),
    publishNextStage: vi.fn(),
    clearAcknowledgedOrderPublication: vi.fn()
  };
  const orderOutbox = {
    load: vi.fn(),
    list: vi.fn(),
    ensureStaged: vi.fn(),
    recordProgress: vi.fn(),
    loadAcknowledged: vi.fn(),
    clearAcknowledged: vi.fn(),
    pruneCommitted: vi.fn()
  };
  const orderReader = {
    loadPublishedProjection: vi.fn(),
    loadLatestPublishedProjection: vi.fn()
  };
  const nostr = {
    createRegistration: vi.fn(),
    publishRegistration: vi.fn(),
    discoverInbox: vi.fn(),
    send: vi.fn(),
    read: vi.fn()
  };
  const cashu = {
    prepareOutgoingLock: vi.fn(),
    completeOutgoingLock: vi.fn(),
    validateIncomingLock: vi.fn(),
    prepareClaim: vi.fn(),
    completeClaim: vi.fn(),
    prepareRefund: vi.fn(),
    completeRefund: vi.fn(),
    recoverOperation: vi.fn(),
    observeSpentInternal: vi.fn(),
    refreshClock: vi.fn(),
    checkToken: vi.fn()
  };
  const wallet = {
    load: vi.fn(),
    save: vi.fn()
  };
  const reservations = {
    load: vi.fn(),
    reserve: vi.fn(),
    release: vi.fn()
  };
  const withWalletLock = vi.fn(async (action: () => Promise<unknown>) =>
    action()
  );
  const effects = new GranolaCoordinatorEffects({
    orderApi: orderApi as unknown as OrderApi,
    orderOutbox: orderOutbox as unknown as OrderOutboxPort,
    orderReader: orderReader as unknown as CoordinatorOrderReadPort,
    nostr: nostr as unknown as NostrTradeTransport,
    cashu: cashu as unknown as CashuTradeClient,
    wallet: wallet as unknown as WalletRepository,
    reservations: reservations as unknown as ProofReservationRepository,
    makerIdentity: {
      publicKey: async () => MAKER,
      useOrderSecretKey: async (_orderId, action) => action(new Uint8Array(32).fill(9))
    },
    discoveryRelays: DISCOVERY_RELAYS,
    withWalletLock: withWalletLock as unknown as
      <T>(action: () => Promise<T>) => Promise<T>,
    entropy: {
      messageId: () => "11111111-1111-4111-8111-111111111113",
      operationId: () => "11111111-1111-4111-8111-111111111114",
      ephemeralSecretKey: () => new Uint8Array(32).fill(7),
      nonce: () => new Uint8Array(32).fill(8),
      randomizedTimestamp: (now: number) => now - 1,
      outerExpiration: (expiration: number) => expiration + 3_600
    },
    commitment: async () => "ab".repeat(32)
  });
  return {
    effects,
    orderApi,
    orderOutbox,
    orderReader,
    nostr,
    cashu,
    wallet,
    reservations,
    withWalletLock
  };
}

function externalInput(
  action: CoordinatorAction,
  session: TradeSession
) {
  return {
    action,
    session: clone(session),
    now: NOW,
    revision: session.revision,
    fingerprint: `${action.kind}:fixed-test-fingerprint`
  };
}

async function takerAwaitingFillVerification(): Promise<{
  session: TradeSession;
  publication: PublishedOrderProjection;
}> {
  const publication = await publishedFill();
  const current = baseSession();
  current.role = "taker";
  current.phase = "quote_locked";
  current.orderAddress =
    `30078:${publication.projection.pubkey}:granola:order:v1:${ORDER_ID}`;
  current.offeredProjectionId = "31".repeat(32);
  current.offeredProjectionRevision = "0";
  current.reserveProjectionId = "32".repeat(32);
  current.reserveProjectionRevision = "1";
  current.fillProjectionId = null;
  current.fillProjectionRevision = null;
  current.pendingOrderPublication = null;
  current.evidence.makerPubkey = publication.projection.pubkey;
  current.evidence.reserveProjectionId = current.reserveProjectionId;
  current.evidence.reserveProjectionRevision = current.reserveProjectionRevision;
  current.evidence.fillProjectionId = null;
  current.evidence.fillProjectionRevision = null;
  current.evidence.legs.base.tokenCommitment = "45".repeat(32);
  current.evidence.legs.quote.tokenCommitment = "46".repeat(32);
  current.privateState.outbox = null;
  current.privateState.cashuOperation = null;
  current.privateState.htlcHash = "44".repeat(32);
  current.privateState.transcript.choreography.phase = "settling";
  return { session: current, publication };
}

describe("GranolaCoordinatorEffects", () => {
  it("does not commit a validated message when its expiry passes during asynchronous choreography validation", async () => {
    const { effects } = harness();
    const current = stagedDeliverySession();
    const envelope = current.privateState.outbox!;
    const message = { ...envelope.message, type: "error" as const, expires_at: NOW + 1,
      previous_message_id: "11111111-1111-4111-8111-111111111110",
      body: { schema: "granola/atomic-swap-body/v1", code: "counterparty_abort", at_phase: "negotiating",
        failed_message_id: null, retryable: true } };
    Object.assign(current.privateState.transcript.choreography, { phase: "awaiting_reserve_accept", sessionId: current.sessionId,
      reservationId: current.reservationId, orderAddress: current.orderAddress, termsHash: message.terms_hash,
      lastMessageId: message.previous_message_id });
    current.privateState.outbox = null;
    current.privateState.pendingIncoming = { message, wrapper: envelope.wrapper, seal: envelope.seal, rumor: envelope.rumor,
      transcriptHash: "ab".repeat(32), receivedAt: NOW,
      validation: { status: "validated", checkedAt: NOW, error: null } };
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const before = clone(current);
    try {
      const accepted = await harness().effects.applyLocal({ session: current, action: { kind: "commit_incoming" }, now: NOW });
      expect(accepted.privateState.pendingIncoming).toBeNull();
      const pending = effects.applyLocal({ session: current, action: { kind: "commit_incoming" }, now: NOW });
      queueMicrotask(() => { elapsed = 2000; });
      await expect(pending).rejects.toBeInstanceOf(TradeRecoveryPendingError);
    } finally { clock.mockRestore(); }
    expect(current).toEqual(before);
  });
  it("refreshes both mint clocks, bounds scheduling-cache lifetime and tolerates a partial outage", async () => {
    const { effects, cashu } = harness();
    const elapsed = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      cashu.refreshClock.mockImplementation(async mint => {
        if (mint === baseSession().terms.baseMint) return NOW + 100;
        throw new Error("Synthetic mint outage");
      });
      expect(await effects.refreshRecoveryClock(baseSession())).toBe(NOW + 100);
      expect(cashu.refreshClock).toHaveBeenCalledTimes(2);
      elapsed.mockReturnValue(59_000);
      expect(await effects.refreshRecoveryClock(baseSession())).toBe(NOW + 159);
      expect(cashu.refreshClock).toHaveBeenCalledTimes(2);
      elapsed.mockReturnValue(60_000);
      cashu.refreshClock.mockResolvedValue(NOW + 160);
      expect(await effects.refreshRecoveryClock(baseSession())).toBe(NOW + 160);
      expect(cashu.refreshClock).toHaveBeenCalledTimes(4);
    } finally { elapsed.mockRestore(); }
  });

  it("does not cache a failed clock probe or query resolved sessions", async () => {
    const { effects, cashu } = harness();
    cashu.refreshClock.mockRejectedValue(new Error("Synthetic clock outage"));
    expect(await effects.refreshRecoveryClock(baseSession())).toBeUndefined();
    cashu.refreshClock.mockResolvedValue(NOW + 200);
    expect(await effects.refreshRecoveryClock(baseSession())).toBeGreaterThanOrEqual(NOW + 200);
    expect(cashu.refreshClock).toHaveBeenCalledTimes(4);
    cashu.refreshClock.mockResolvedValue(NOW + 201);
    expect(await effects.refreshRecoveryClock(baseSession(), true)).toBeGreaterThanOrEqual(NOW + 201);
    expect(cashu.refreshClock).toHaveBeenCalledTimes(6);
    await effects.refreshRecoveryClock({ ...baseSession(), phase: "filled" });
    await effects.refreshRecoveryClock({ ...baseSession(), phase: "released" });
    expect(cashu.refreshClock).toHaveBeenCalledTimes(6);
  });

  it.each(["outgoing-lock", "claim", "refund"] as const)("retries clock or mint failures for a prepared %s without changing its journal", async kind => {
    const { effects, cashu, wallet, reservations } = harness();
    const current = baseSession();
    current.privateState.cashuOperation = { operationId: "offline-prepared-operation", leg: "base", kind,
      status: "prepared", preparedAt: NOW - 1, inputsReserved: true, artifact: { ...preparedOperation(), kind }, result: null };
    const method = kind === "outgoing-lock" ? cashu.completeOutgoingLock : kind === "claim" ? cashu.completeClaim : cashu.completeRefund;
    method.mockRejectedValue(new Error("Mint does not report a valid NUT-06 server clock"));
    const before = clone(current);
    await expect(effects.performExternal(externalInput({ kind: "execute_cashu_operation" }, current))).rejects.toBeInstanceOf(TradeRecoveryPendingError);
    expect(current).toEqual(before);
    expect(wallet.save).not.toHaveBeenCalled();
    expect(reservations.release).not.toHaveBeenCalled();
  });
  it("keeps repeated and oscillating mint polls bounded while retaining fresh evidence", async () => {
    const { effects, cashu } = harness();
    let current = baseSession();
    current.privateState.legs.base.token = "offline-locked-token";
    current.evidence.legs.base.tokenCommitment = "01".repeat(32);
    for (let i = 0; i < 100; i++) {
      const status = i % 2 === 0 ? "UNSPENT" : "PENDING";
      cashu.observeSpentInternal.mockResolvedValueOnce({ status, proofCount: 2 });
      current = await effects.performExternal({ ...externalInput({ kind: "observe_base" }, current), now: NOW + i });
      expect(current.privateState.legs.base.observations.length).toBeLessThanOrEqual(RESOURCE_LIMITS.mintObservations);
      expect(current.privateState.legs.base.observations.at(-1)).toMatchObject({ state: status, observedAt: NOW + i });
      expect(current.evidence.legs.base).toMatchObject({ mintState: status, observedAt: NOW + i });
    }
    expect(current.privateState.legs.base.observations).toHaveLength(RESOURCE_LIMITS.mintObservations);
    expect(cashu.observeSpentInternal).toHaveBeenCalledTimes(100);
  });
  it("hashes outgoing terms while inbox discovery is pending", async () => {
    const { effects, nostr } = harness();
    let release!: (value: { event: null; eventId: null; relays: string[] }) => void;
    nostr.discoverInbox.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    effects["outgoingBody"] = () => { throw new Error("staging reached"); };
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const current = baseSession();
      current.role = "taker";
      current.terms.baseKeyset = "0011223344556677";
      current.terms.quoteKeyset = "0077665544332211";
      const pending = effects.performExternal(externalInput({ kind: "stage_reserve_propose" }, current));
      const rejected = expect(pending).rejects.toThrow("staging reached");
      expect(nostr.discoverInbox).toHaveBeenCalledOnce();
      expect(digest).toHaveBeenCalledOnce();
      release({ event: null, eventId: null, relays: [...INBOX_RELAYS] });
      await rejected;
    } finally { digest.mockRestore(); }
  });

  it.each(["fingerprint", "prepare", "reconcile"])("overlaps wallet and reservation reads during %s", async operation => {
    const { effects, wallet, reservations, cashu } = harness();
    const current = baseSession();
    let releaseWallet!: (value: WalletState) => void;
    wallet.load.mockResolvedValue(walletState()).mockImplementationOnce(() => new Promise(resolve => {
      releaseWallet = resolve;
    }));
    reservations.load.mockResolvedValue({ version: 1, revision: 0, reservations: [] });
    cashu.prepareOutgoingLock.mockResolvedValue(preparedOperation());
    if (operation === "reconcile") {
      current.privateState.cashuOperation = {
        operationId: "11111111-1111-4111-8111-111111111114",
        leg: "base", kind: "outgoing-lock", status: "completed", preparedAt: NOW - 1,
        inputsReserved: true, artifact: preparedOperation(),
        result: {
          mintUrl: current.terms.baseMint, unit: "sat", proofs: [],
          walletMutation: "replace", lockedToken: "synthetic-lock", amount: "20", proofCount: 1
        }
      };
    }
    const pending = operation === "fingerprint"
      ? effects.externalFingerprintMaterial({ kind: "prepare_base_lock" }, current)
      : effects.performExternal(externalInput({ kind: operation === "prepare" ? "prepare_base_lock" : "reconcile_wallet" }, current));
    expect(reservations.load).toHaveBeenCalledOnce();
    expect(cashu.prepareOutgoingLock).not.toHaveBeenCalled();
    expect(wallet.save).not.toHaveBeenCalled();
    expect(reservations.release).not.toHaveBeenCalled();
    releaseWallet(walletState());
    await pending;
    if (operation === "reconcile") {
      expect(reservations.release).toHaveBeenCalledOnce();
      expect(wallet.save.mock.invocationCallOrder[0]).toBeLessThan(reservations.release.mock.invocationCallOrder[0]!);
    }
  });

  it.each(["reuse", "expired", "expired while awaiting", "failed", "different session", "different identity"])(
    "prefetches inbox without blocking the registration checkpoint and handles %s",
    async scenario => {
      const { effects, nostr } = harness();
      const current = baseSession();
      current.role = "taker";
      current.terms.baseKeyset = "0011223344556677";
      current.terms.quoteKeyset = "0077665544332211";
      current.privateState.transcript.choreography.phase = "awaiting_reserve_propose";
      current.evidence.makerPubkey = getPublicKey(ORDER_SIGNING_KEY);
      const list = createInboxList(INBOX_RELAYS, ORDER_SIGNING_KEY, NOW);
      const discovered = { event: list, eventId: list.id, relays: [...INBOX_RELAYS] };
      let resolveDiscovery!: (value: typeof discovered) => void;
      let rejectDiscovery!: (error: Error) => void;
      nostr.discoverInbox.mockImplementationOnce(() => new Promise((resolve, reject) => {
        resolveDiscovery = resolve;
        rejectDiscovery = reject;
      })).mockResolvedValue(discovered);
      nostr.publishRegistration.mockResolvedValue({
        event: current.privateState.inbox.event, receipts: [], readback: []
      });
      const registered = await effects.performExternal(externalInput({ kind: "publish_inbox_registration" }, current));
      expect(registered.privateState.inbox.status).toBe("registered");
      expect(nostr.discoverInbox).toHaveBeenCalledTimes(1);
      if (scenario === "failed") rejectDiscovery(new Error("relay unavailable"));
      else resolveDiscovery(discovered);
      // Stop after discovery; the full integration tests exercise message creation and settlement.
      effects["outgoingBody"] = () => { throw new Error("discovery complete"); };
      if (scenario === "different session") registered.sessionId = "99".repeat(32);
      if (scenario === "different identity") registered.privateState.nostrPrivateKey = "08".repeat(32);
      const input = externalInput({ kind: "stage_reserve_propose" }, registered);
      if (scenario === "expired") input.now += 11;
      const clock = scenario === "expired while awaiting"
        ? vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(11_000)
        : null;
      try {
        await expect(effects.performExternal(input)).rejects.toThrow("discovery complete");
      } finally { clock?.mockRestore(); }
      expect(nostr.discoverInbox).toHaveBeenCalledTimes(scenario === "reuse" ? 1 : 2);
      await expect(effects.performExternal(input)).rejects.toThrow("discovery complete");
      expect(nostr.discoverInbox).toHaveBeenCalledTimes(scenario === "reuse" ? 2 : 3);
    }
  );

  it.each([
    ["maker", "awaiting_reserve_accept", "prepare_base_lock"],
    ["maker", "awaiting_base_lock", "prepare_base_lock"],
    ["taker", "awaiting_quote_lock", "prepare_quote_lock"]
  ] as const)("starts %s discovery in %s before mint preparation without awaiting it", async (role, phase, kind) => {
    const { effects, nostr, cashu, wallet, reservations } = harness();
    const current = baseSession();
    current.role = role;
    current.privateState.transcript.choreography.phase = phase;
    nostr.discoverInbox.mockImplementation(() => new Promise(() => {}));
    const funded = walletState();
    if (role === "taker") {
      funded.pockets[0]!.mintUrl = current.terms.quoteMint;
      funded.pockets[0]!.unit = current.terms.quoteUnit;
    }
    wallet.load.mockResolvedValue(funded);
    reservations.load.mockResolvedValue({ version: 1, revision: 0, reservations: [] });
    cashu.prepareOutgoingLock.mockImplementation(async () => {
      expect(nostr.discoverInbox).toHaveBeenCalledTimes(1);
      return preparedOperation();
    });
    const prepared = await effects.performExternal(externalInput({ kind }, current));
    expect(prepared.privateState.cashuOperation?.status).toBe("prepared");
    expect(wallet.save).not.toHaveBeenCalled();
  });

  it("classifies every planner action at an explicit I/O boundary", () => {
    const { effects } = harness();
    const local = [
      "stage_inbox_registration",
      "commit_outbox",
      "commit_incoming",
      "clear_cashu_operation",
      "enter_recovery",
      "none"
    ] satisfies CoordinatorAction["kind"][];
    const external = [
      "publish_order_projection",
      "commit_order_publication",
      "clear_order_publication",
      "publish_inbox_registration",
      "verify_inbox_registration",
      "deliver_outbox",
      "validate_incoming",
      "reserve_cashu_inputs",
      "execute_cashu_operation",
      "reconcile_wallet",
      "stage_reserve_propose",
      "stage_order_reserve",
      "stage_reserve_accept",
      "poll_inbox",
      "stage_session_ack",
      "prepare_base_lock",
      "stage_base_lock",
      "stage_base_lock_ack",
      "prepare_quote_lock",
      "stage_quote_lock",
      "stage_quote_lock_ack",
      "prepare_quote_claim",
      "stage_claim_notice",
      "observe_quote",
      "prepare_base_claim",
      "stage_fill_request",
      "observe_base",
      "stage_order_fill",
      "verify_order_fill",
      "stage_order_release",
      "stage_settlement_ack",
      "prepare_quote_refund",
      "prepare_base_refund"
    ] satisfies CoordinatorAction["kind"][];
    const allKinds = [...local, ...external];

    expect(new Set(allKinds).size).toBe(allKinds.length);
    expect(allKinds).toHaveLength(39);
    for (const kind of local) {
      expect(effects.classify({ kind } as CoordinatorAction), kind).toBe("local");
    }
    for (const kind of external) {
      expect(effects.classify({ kind } as CoordinatorAction), kind).toBe("external");
    }
  });

  it("checkpoints discovered fallback before retrying an unchanged direct-route wrapper", async () => {
    const { effects, nostr } = harness();
    const current = stagedDeliverySession();
    current.privateState.outbox!.recipientInboxListId = null;
    nostr.send.mockRejectedValueOnce(new Error("disconnected"));
    nostr.discoverInbox.mockResolvedValue({ event: { id: "ab".repeat(32) }, eventId: "ab".repeat(32), relays: ["wss://fallback.example"] });
    const next = await effects.performExternal(externalInput({ kind: "deliver_outbox" }, current));
    expect(next.privateState.outbox).toMatchObject({ status: "staged", recipientInboxListId: "ab".repeat(32), recipientRelays: ["wss://fallback.example"] });
    expect(next.privateState.outbox!.wrapper).toEqual(current.privateState.outbox!.wrapper);
    expect(nostr.send).toHaveBeenCalledTimes(1);
  });

  it("retries the exact persisted Nostr wrapper and commits its transcript", async () => {
    const { effects, nostr } = harness();
    const current = stagedDeliverySession();
    const receipts = [{
      relay: current.privateState.outbox!.recipientRelays[0]!,
      ok: true,
      message: "stored"
    }];
    const sentKeys: Uint8Array[] = [];
    nostr.send.mockImplementation(async (
      _wrapper: NostrEvent,
      _relays: string[],
      secretKey: Uint8Array
    ) => {
      sentKeys.push(Uint8Array.from(secretKey));
      return receipts;
    });

    const first = await effects.performExternal(
      externalInput({ kind: "deliver_outbox" }, current)
    );
    const retry = await effects.performExternal(
      externalInput({ kind: "deliver_outbox" }, current)
    );

    expect(nostr.send).toHaveBeenCalledTimes(2);
    for (const [wrapper, relays] of nostr.send.mock.calls) {
      expect(wrapper).toEqual(current.privateState.outbox!.wrapper);
      expect(relays).toEqual(current.privateState.outbox!.recipientRelays);
    }
    expect(sentKeys).toEqual([
      new Uint8Array(32).fill(1),
      new Uint8Array(32).fill(1)
    ]);
    expect(first.privateState.outbox).toBeNull();
    expect(first.privateState.transcript.accepted.at(-1)).toMatchObject({
      messageId: current.privateState.outbox!.message.message_id,
      rumorId: current.privateState.outbox!.rumor.id,
      type: current.privateState.outbox!.message.type
    });
    expect(first.privateState.transcript.choreography)
      .toEqual(current.privateState.outbox!.nextChoreography);
    expect(retry).toEqual(first);
    expect(first.revision).toBe(current.revision + 1);
    expect(first.updatedAt).toBe(NOW);
  });

  it("uses the shared order outbox as retry authority and never republishes an acknowledged stage", async () => {
    const { effects, orderApi, orderOutbox } = harness();
    const current = stagedOrderSession();
    const stagedEntry = {
      schema: "granola/order-outbox/v3",
      status: "staged",
      intent: {
        operation: "reserve",
        orderId: ORDER_ID,
        address: current.orderAddress,
        createdAt: NOW - 10
      },
      publication: {
        state: { revision: "1" },
        projection: current.pendingOrderPublication!.projection,
        receipts: []
      }
    } as unknown as OrderOutboxEntry;
    const acknowledgedEntry = clone(stagedEntry);
    acknowledgedEntry.status = "acknowledged";
    acknowledgedEntry.publication.receipts = [{
      relay: "wss://orders.example",
      ok: true,
      message: "stored"
    }];
    acknowledgedEntry.intent.state = {
      revision: "1",
      reservation: { taker_commitment: "bc".repeat(32) }
    } as never;
    const committedEntry = clone(acknowledgedEntry);
    committedEntry.status = "committed";
    let durableEntry = stagedEntry;
    orderOutbox.load.mockImplementation(async () => clone(durableEntry));
    orderApi.publishNextStage.mockImplementation(async () => {
      durableEntry = acknowledgedEntry;
      return {
        orderId: ORDER_ID,
        makerPubkey: MAKER,
        projectionId: current.pendingOrderPublication!.projection.id,
        revision: "1",
        receipts: clone(acknowledgedEntry.publication.receipts),
        status: "acknowledged"
      };
    });
    orderApi.clearAcknowledgedOrderPublication.mockImplementation(async () => {
      durableEntry = committedEntry;
    });

    const first = await effects.performExternal(
      externalInput({ kind: "publish_order_projection" }, current)
    );
    const retry = await effects.performExternal(
      externalInput({ kind: "publish_order_projection" }, current)
    );

    expect(orderApi.publishNextStage).toHaveBeenCalledTimes(1);
    expect(orderApi.publishNextStage).toHaveBeenCalledWith(ORDER_ID);
    expect(first.pendingOrderPublication?.projection)
      .toEqual(current.pendingOrderPublication!.projection);
    expect(first.pendingOrderPublication?.receipts)
      .toEqual(acknowledgedEntry.publication.receipts);
    expect(first.pendingOrderPublication?.status)
      .toBe("committed");
    expect(retry).toEqual(first);
  });

  it("advances the session clock when order staging crosses a wall-clock second", async () => {
    const { effects, orderApi, orderOutbox } = harness();
    const current = baseSession();
    current.phase = "negotiating";
    current.reserveProjectionId = null;
    current.evidence.reserveProjectionId = null;
    current.evidence.reservation.takerCommitment = null;
    current.privateState.transcript.choreography.phase =
      "awaiting_reserve_accept";
    const projection = event(30078, "b2");
    projection.created_at = NOW + 1;
    const stagedEntry = {
      schema: "granola/order-outbox/v3",
      status: "staged",
      intent: {
        operation: "reserve",
        orderId: ORDER_ID,
        address: current.orderAddress,
        createdAt: NOW + 1,
        state: {
          reservation: { taker_commitment: "bc".repeat(32) }
        }
      },
      publication: {
        state: {
          revision: "1",
          reservation: { taker_commitment: "bc".repeat(32) }
        },
        projection,
        receipts: []
      }
    } as unknown as OrderOutboxEntry;
    orderApi.ensureReserveStaged.mockResolvedValue({ orderId: ORDER_ID });
    orderOutbox.load.mockResolvedValue(stagedEntry);

    const staged = await effects.performExternal(
      externalInput({ kind: "stage_order_reserve" }, current)
    );

    expect(staged.pendingOrderPublication?.stagedAt).toBe(NOW + 1);
    expect(staged.updatedAt).toBe(NOW + 1);
  });

  it.each(["base", "quote"] as const)("rejects an oversized %s lock before reserving or spending proofs", async slot => {
    const { effects, cashu, wallet, reservations } = harness();
    const current = baseSession();
    if (slot === "quote") current.role = "taker";
    const funded = walletState();
    if (slot === "quote") { funded.pockets[0]!.mintUrl = current.terms.quoteMint; funded.pockets[0]!.unit = current.terms.quoteUnit; }
    wallet.load.mockResolvedValue(funded);
    reservations.load.mockResolvedValue({ version: 1, revision: 0, reservations: [] });
    const artifact = preparedOperation();
    artifact.preview.sendOutputs = Array.from({ length: 100 }, () => clone(capacityOutput));
    cashu.prepareOutgoingLock.mockResolvedValue(artifact);
    await expect(effects.performExternal(externalInput({ kind: slot === "base" ? "prepare_base_lock" : "prepare_quote_lock" }, current)))
      .rejects.toThrow("transport capacity");
    expect(reservations.reserve).not.toHaveBeenCalled();
    expect(cashu.completeOutgoingLock).not.toHaveBeenCalled();
    expect(wallet.save).not.toHaveBeenCalled();
    expect(current.privateState.cashuOperation).toBeNull();
  });

  it("includes response metadata in the pre-lock envelope budget", async () => {
    const { effects, cashu, wallet, reservations } = harness();
    const current = baseSession();
    current.privateState.inbox.inboxRelays = [`wss://inbox.example/${"A".repeat(18_000)}`];
    wallet.load.mockResolvedValue(walletState());
    reservations.load.mockResolvedValue({ version: 1, revision: 0, reservations: [] });
    cashu.prepareOutgoingLock.mockResolvedValue(preparedOperation());
    await expect(effects.performExternal(externalInput({ kind: "prepare_base_lock" }, current))).rejects.toThrow("transport capacity");
    expect(reservations.reserve).not.toHaveBeenCalled();
    expect(cashu.completeOutgoingLock).not.toHaveBeenCalled();
  });

  it("prepares from an unreserved wallet snapshot under the wallet lock without mutating storage", async () => {
    const {
      effects,
      cashu,
      wallet,
      reservations,
      withWalletLock
    } = harness();
    const current = baseSession();
    const artifact = preparedOperation();
    wallet.load.mockResolvedValue(walletState());
    reservations.load.mockResolvedValue({
      version: 1,
      revision: 3,
      reservations: [{
        proofSecret: "proof-reserved",
        sessionId: "99".repeat(32),
        mintUrl: current.terms.baseMint,
        unit: current.terms.baseUnit,
        reservedAt: NOW - 20
      }]
    });
    cashu.prepareOutgoingLock.mockResolvedValue(artifact);

    const prepared = await effects.performExternal(
      externalInput({ kind: "prepare_base_lock" }, current)
    );

    expect(withWalletLock).toHaveBeenCalledTimes(1);
    expect(cashu.prepareOutgoingLock).toHaveBeenCalledWith({
      pocket: {
        mintUrl: current.terms.baseMint,
        unit: current.terms.baseUnit,
        proofs: [walletState().pockets[0]!.proofs[1]!]
      },
      expected: current.privateState.legs.base.expected,
      now: NOW
    });
    expect(prepared.privateState.cashuOperation).toEqual({
      operationId: "11111111-1111-4111-8111-111111111114",
      leg: "base",
      kind: "outgoing-lock",
      status: "prepared",
      preparedAt: NOW,
      inputsReserved: false,
      artifact,
      result: null
    });
    expect(wallet.save).not.toHaveBeenCalled();
    expect(reservations.reserve).not.toHaveBeenCalled();
    expect(reservations.release).not.toHaveBeenCalled();
  });

  it("reserves the persisted Cashu inputs before executing the exact prepared artifact on retry", async () => {
    const {
      effects,
      nostr,
      cashu,
      wallet,
      reservations,
      withWalletLock
    } = harness();
    // A stalled relay must not delay the completed financial checkpoint or wallet reconciliation.
    nostr.discoverInbox.mockImplementation(() => new Promise(() => {}));
    const prepared = baseSession();
    prepared.privateState.cashuOperation = {
      operationId: "11111111-1111-4111-8111-111111111114",
      leg: "base",
      kind: "outgoing-lock",
      status: "prepared",
      preparedAt: NOW - 1,
      inputsReserved: false,
      artifact: preparedOperation(),
      result: null
    };
    reservations.load.mockResolvedValue({
      version: 1,
      revision: 3,
      reservations: []
    });
    reservations.reserve.mockResolvedValue({
      version: 1,
      revision: 4,
      reservations: preparedOperation().spentSecrets.map((proofSecret) => ({
        proofSecret,
        sessionId: prepared.sessionId,
        mintUrl: prepared.terms.baseMint,
        unit: prepared.terms.baseUnit,
        reservedAt: prepared.privateState.cashuOperation!.preparedAt
      }))
    });

    const reserved = await effects.performExternal(
      externalInput({ kind: "reserve_cashu_inputs" }, prepared)
    );

    expect(withWalletLock).toHaveBeenCalledTimes(1);
    expect(reservations.reserve).toHaveBeenCalledWith(3, {
      sessionId: prepared.sessionId,
      mintUrl: prepared.terms.baseMint,
      unit: prepared.terms.baseUnit,
      proofSecrets: preparedOperation().spentSecrets,
      reservedAt: prepared.privateState.cashuOperation.preparedAt
    });
    expect(reserved.privateState.cashuOperation?.inputsReserved).toBe(true);
    expect(wallet.save).not.toHaveBeenCalled();

    const completedLock: CompletedLock = {
      change: {
        mintUrl: prepared.terms.baseMint,
        unit: prepared.terms.baseUnit,
        proofs: [{
          amount: "12",
          id: "base-keyset",
          secret: "change-proof",
          C: "change-point"
        }]
      },
      lockedToken: "cashuBlocked",
      summary: {
        mintUrl: prepared.terms.baseMint,
        unit: prepared.terms.baseUnit,
        amount: prepared.terms.baseAmount,
        proofCount: 1,
        fee: "0",
        keysetId: "base-keyset",
        locktime: prepared.plan.longLocktime,
        hash: prepared.privateState.htlcHash!,
        receiverPubkey: "55".repeat(32),
        refundPubkey: "66".repeat(32),
        commitment: "89".repeat(32)
      }
    } as CompletedLock;
    cashu.completeOutgoingLock.mockResolvedValue(completedLock);

    const first = await effects.performExternal(
      externalInput({ kind: "execute_cashu_operation" }, reserved)
    );
    const retry = await effects.performExternal(
      externalInput({ kind: "execute_cashu_operation" }, reserved)
    );

    expect(nostr.discoverInbox).toHaveBeenCalledTimes(1);
    expect(cashu.completeOutgoingLock).toHaveBeenCalledTimes(2);
    for (const [artifact, expected] of cashu.completeOutgoingLock.mock.calls) {
      expect(artifact).toEqual(reserved.privateState.cashuOperation!.artifact);
      expect(expected).toEqual(reserved.privateState.legs.base.expected);
    }
    expect(first.privateState.cashuOperation?.status).toBe("completed");
    expect(first.privateState.cashuOperation?.artifact)
      .toEqual(reserved.privateState.cashuOperation!.artifact);
    expect(first.privateState.cashuOperation?.result).toMatchObject({
      walletMutation: "replace",
      mintUrl: completedLock.change.mintUrl,
      unit: completedLock.change.unit,
      proofs: completedLock.change.proofs,
      lockedToken: completedLock.lockedToken
    });
    expect(retry).toEqual(first);
    expect(wallet.save).not.toHaveBeenCalled();
    expect(reservations.release).not.toHaveBeenCalled();

    wallet.load.mockResolvedValue(walletState());
    reservations.load.mockResolvedValue({
      version: 1,
      revision: 4,
      reservations: preparedOperation().spentSecrets.map((proofSecret) => ({
        proofSecret,
        sessionId: prepared.sessionId,
        mintUrl: prepared.terms.baseMint,
        unit: prepared.terms.baseUnit,
        reservedAt: prepared.privateState.cashuOperation!.preparedAt
      }))
    });
    const reconciled = await effects.performExternal(
      externalInput({ kind: "reconcile_wallet" }, first)
    );

    expect(reconciled.privateState.cashuOperation?.status).toBe("wallet_applied");
    expect(reservations.release).toHaveBeenCalledWith(4, {
      sessionId: prepared.sessionId,
      mintUrl: preparedOperation().mintUrl,
      proofSecrets: preparedOperation().spentSecrets
    });
  });

  it("accepts only the maker's exact current published fill before taker termination", async () => {
    const { effects, orderReader } = harness();
    const { session, publication } = await takerAwaitingFillVerification();

    orderReader.loadLatestPublishedProjection.mockRejectedValueOnce(
      new Error("fill is absent from relays")
    );
    await expect(effects.performExternal(
      externalInput({ kind: "verify_order_fill" }, session)
    )).rejects.toThrow(/absent/i);

    orderReader.loadLatestPublishedProjection.mockResolvedValueOnce({
      ...publication,
      eventId: "ff".repeat(32)
    });
    await expect(effects.performExternal(
      externalInput({ kind: "verify_order_fill" }, session)
    )).rejects.toThrow(/projection|fill/i);

    orderReader.loadLatestPublishedProjection.mockResolvedValueOnce({
      ...publication,
      projection: {
        ...publication.projection,
        content: JSON.stringify({
          ...JSON.parse(publication.projection.content),
          remaining_amount: "1"
        })
      }
    });
    await expect(effects.performExternal(
      externalInput({ kind: "verify_order_fill" }, session)
    )).rejects.toThrow();

    orderReader.loadLatestPublishedProjection.mockResolvedValueOnce(publication);
    const verified = await effects.performExternal(
      externalInput({ kind: "verify_order_fill" }, session)
    );

    expect(orderReader.loadLatestPublishedProjection).toHaveBeenLastCalledWith(
      session.orderAddress
    );
    expect(verified.evidence.fillProjectionId).toBe(publication.eventId);
    expect(verified.fillProjectionId).toBe(publication.eventId);
    expect(verified.privateState.transcript.choreography.phase).toBe("settled");
    expect(verified.revision).toBe(session.revision + 1);
    });
  });

  it.each([true, false])("retains prepared operations during recovery (reserved=%s)", async inputsReserved => {
    const { effects, cashu, reservations } = harness();
    reservations.load.mockResolvedValue({ revision: 0, reservations: [] });
    const current = baseSession();
    current.privateState.cashuOperation = {
      operationId: "11111111-1111-4111-8111-111111111114", leg: "base", kind: "outgoing-lock",
      status: "prepared", preparedAt: NOW - 10, inputsReserved, artifact: preparedOperation(), result: null
    };
    current.privateState.legs.base.token = null;
    const recovered = await effects.applyLocal({ session: current, action: { kind: "enter_recovery" }, now: NOW });
    expect(recovered.phase).toBe("waiting_base_refund");
    expect(recovered.privateState.cashuOperation).toBeNull();
    expect(recovered.privateState.recoveryOperation?.operation).toEqual(current.privateState.cashuOperation);
    if (inputsReserved) {
      await expect(effects.performExternal(externalInput({ kind: "recover_cashu_operation" }, recovered)))
        .rejects.toThrow("waiting for mint evidence");
      expect(reservations.release).not.toHaveBeenCalled();
    } else {
      const cancelled = await effects.performExternal(externalInput({ kind: "recover_cashu_operation" }, recovered));
      expect(cancelled.privateState.recoveryOperation?.cancelled).toBe(true);
      expect(reservations.release).toHaveBeenCalledWith(0, {
        sessionId: current.sessionId, mintUrl: current.privateState.cashuOperation!.artifact.mintUrl,
        proofSecrets: current.privateState.cashuOperation!.artifact.spentSecrets
      });
    }
    expect(cashu.completeOutgoingLock).not.toHaveBeenCalled();
    expect(cashu.completeClaim).not.toHaveBeenCalled();
  });

  it("restores a retained lock result without overwriting an independent refund journal", async () => {
    const { effects, cashu } = harness();
    const current = baseSession();
    current.privateState.recoveryOperation = {
      operation: {
        operationId: "11111111-1111-4111-8111-111111111114", leg: "base", kind: "outgoing-lock",
        status: "prepared", preparedAt: NOW - 10, inputsReserved: true, artifact: preparedOperation(), result: null
      }, cancelled: false
    };
    cashu.recoverOperation.mockResolvedValue({
      lockedToken: "cashuBrestored-test-marker",
      change: { mintUrl: current.terms.baseMint, unit: "sat", proofs: [] },
      summary: { amount: "20", proofCount: 1, fee: "0", commitment: "ab".repeat(32) }
    });
    const restored = await effects.performExternal(externalInput({ kind: "recover_cashu_operation" }, current));
    expect(restored.privateState.recoveryOperation?.operation.status).toBe("completed");
    expect(restored.privateState.recoveryOperation?.operation.result?.lockedToken).toBe("cashuBrestored-test-marker");
    expect(restored.privateState.legs.base.token).toBe("cashuBrestored-test-marker");
    expect(restored.privateState.cashuOperation).toEqual(current.privateState.cashuOperation);
    expect(cashu.completeOutgoingLock).not.toHaveBeenCalled();
  });

  it("keeps a no-funds maker active until its public reservation can be released", async () => {
    const { effects } = harness();
    const current = baseSession();
    current.privateState.legs.base.token = null;
    const recovered = await effects.applyLocal({ session: current, action: { kind: "enter_recovery" }, now: NOW });
    expect(recovered.phase).toBe("waiting_base_refund");
    expect(recovered.privateState.transcript.choreography.phase).toBe("refunding");
  });

  it("gates new inbox setup on relay readiness while leaving local recovery independent", async () => {
    const { effects } = harness();
    const ensureRelayReady = vi.fn(async () => { throw new Error("Synthetic relay outage"); });
    Object.assign(effects, { ensureRelayReady });
    const current = baseSession();
    await expect(effects.applyLocal({ session: current, action: { kind: "stage_inbox_registration" }, now: NOW }))
      .rejects.toThrow("Synthetic relay outage");
    ensureRelayReady.mockClear();
    await effects.applyLocal({ session: current, action: { kind: "enter_recovery" }, now: NOW });
    expect(ensureRelayReady).not.toHaveBeenCalled();
  });

  it("persists a redacted validation rejection and leaves recovery selectable", async () => {
    const { effects } = harness();
    const current = baseSession();
    current.privateState.pendingIncoming = {
      validation: { status: "unvalidated", checkedAt: null, error: null }
    } as TradeSession["privateState"]["pendingIncoming"];
    Object.assign(effects, { openIncoming: vi.fn(async () => { throw new Error("untrusted remote detail"); }) });
    const rejected = await effects.performExternal(externalInput({ kind: "validate_incoming" }, current));
    expect(rejected.revision).toBe(current.revision + 1);
    expect(rejected.privateState.pendingIncoming?.validation).toEqual({
      status: "rejected", checkedAt: NOW, error: "Incoming message validation failed"
    });
    const recovered = await effects.applyLocal({ session: rejected, action: { kind: "enter_recovery" }, now: NOW });
    expect(recovered.privateState.pendingIncoming).toBeNull();
  });

  it("polls with the bounded NIP-17 lookback and skips replayed wrappers", async () => {
    const { effects, nostr } = harness();
    const current = baseSession();
    current.privateState.outbox = null;
    const replay = event(1059, "81");
    replay.created_at = current.updatedAt - 120;
    const fresh = event(1059, "82");
    fresh.created_at = current.updatedAt - 60;
    nostr.read.mockImplementation(async (
      _recipient: string,
      _key: Uint8Array,
      since: number
    ) => [replay, fresh].filter((wrapper) => wrapper.created_at >= since));
    const openIncoming = vi.fn()
      .mockRejectedValueOnce(new Error("message was already accepted"))
      .mockResolvedValueOnce({
        wrapper: fresh,
        seal: event(13, "83"),
        rumor: event(14, "84"),
        message: { message_id: "11111111-1111-4111-8111-111111111115" },
        transcriptHash: "85".repeat(32)
      });
    Object.assign(effects, { openIncoming });

    const polled = await effects.performExternal(
      externalInput({ kind: "poll_inbox" }, current)
    );

    expect(nostr.read).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Uint8Array),
      current.updatedAt - 172_800
    );
    expect(openIncoming).toHaveBeenCalledTimes(2);
    expect(polled.privateState.pendingIncoming?.wrapper).toEqual(fresh);
  });
