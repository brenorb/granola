import { createHTLCHash, OutputData, P2PKBuilder } from "@cashu/cashu-ts";
import {
  finalizeEvent,
  getPublicKey,
  type EventTemplate
} from "nostr-tools/pure";
import { describe, expect, it } from "vitest";

import { OrderApi, TEST_MARKET } from "../api/order-api.js";
import type {
  CompletedHtlcSpend,
  CompletedLock,
  PreparedTradeOperation,
  RedactedLockSummary
} from "../cashu/trade-client.js";
import type { ExpectedHtlcLock } from "../cashu/htlc.js";
import { ProfileRecoveryRepository } from "../storage/profile-recovery.js";
import type { WalletPocket, WalletState } from "../core/wallet.js";
import type { ExactMarket } from "../order/model.js";
import { createInboxList } from "../nostr/inbox.js";
import type {
  DiscoveredTradeInbox
} from "../nostr/trade-transport.js";
import type { NostrEvent, UnsignedNostrEvent } from "../order/events.js";
import {
  NostrOrderService,
  type OrderRelayPort,
  type OrderSigner
} from "../order/service.js";
import { OrderOutboxRepository } from "../storage/order-outbox.js";
import { ProofReservationRepository } from "../storage/proof-reservation-repository.js";
import { TradeSessionRepository } from "../storage/trade-session.js";
import {
  MemoryStorageDriver,
  WalletRepository
} from "../storage/wallet-repository.js";
import { nextCoordinatorAction } from "./coordinator-plan.js";
import { TradeCoordinator } from "./coordinator.js";
import { GranolaCoordinatorEffects } from "./effects.js";
import {
  unwrapInitialReserveProposalForMaker
} from "./messages.js";
import {
  createMakerSession,
  createTakerSession,
  type SessionFactoryEntropy
} from "./session-factory.js";
import type { TradeSession } from "./session.js";

const NOW = 1_800_000_000;
const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22".repeat(32);
const RESERVATION_ID = "33333333-3333-4333-8333-333333333333";
const BASE_KEYSET = "00deadbeefcafeee";
const QUOTE_KEYSET = "00deadbeefcafeff";
const DISCOVERY_RELAYS = [
  "wss://discovery-one.example",
  "wss://discovery-two.example",
  "wss://discovery-three.example"
];
const INBOX_RELAY = "wss://inbox.example";
const ORDER_RELAYS = [
  "wss://orders-one.example",
  "wss://orders-two.example"
];

function secret(lastByte: number): Uint8Array {
  const result = new Uint8Array(32);
  result[31] = lastByte;
  return result;
}

function hex(value: Uint8Array): string {
  return [...value]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return hex(new Uint8Array(digest));
}

function uuid(counter: number): string {
  return `00000000-0000-4000-8000-${counter.toString().padStart(12, "0")}`;
}

async function fakeRelayDelay(): Promise<void> {
  const value = Number((globalThis as {
    process?: { env?: Record<string, string> };
  }).process?.env?.GRANOLA_FAKE_RELAY_MS ?? "0");
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000) {
    throw new Error("Fake relay delay must be an integer from 0 to 1000 ms");
  }
  if (value > 0) await new Promise((resolve) => setTimeout(resolve, value));
}

function sessionEntropy(
  role: "maker" | "taker"
): SessionFactoryEntropy {
  const offset = role === "maker" ? 5 : 2;
  const keys = {
    nostr: hex(secret(offset)),
    cashu: hex(secret(offset + 1)),
    refund: hex(secret(offset + 2))
  };
  return {
    sessionId: () => SESSION_ID,
    reservationId: () => RESERVATION_ID,
    privateKey: (purpose) => keys[purpose],
    htlcMaterial: () => createHTLCHash("ab".repeat(32))
  };
}

class MemoryOrderRelay implements OrderRelayPort {
  private readonly projections = new Map<string, NostrEvent>();
  offline = false;

  async publish(event: NostrEvent) {
    if (this.offline) throw new Error("Public relay disconnected");
    if (event.kind === 30078) {
      const identifier = event.tags.find((tag) => tag[0] === "d")?.[1];
      if (!identifier) throw new Error("Projection lacks its replaceable identifier");
      this.projections.set(
        `${event.pubkey}:${identifier}`,
        structuredClone(event)
      );
    }
    return ORDER_RELAYS.map((relay) => ({
      relay,
      ok: true,
      message: "stored"
    }));
  }

  async queryProjections(): Promise<NostrEvent[]> {
    return structuredClone([...this.projections.values()]);
  }

  async queryOrder(address: string): Promise<NostrEvent[]> {
    const [, author, ...identifierParts] = address.split(":");
    const identifier = identifierParts.join(":");
    const event = this.projections.get(`${author}:${identifier}`);
    return event === undefined ? [] : [structuredClone(event)];
  }
}

class MemoryTradeTransport {
  private readonly registrations = new Map<string, NostrEvent>();
  private readonly wrappers = new Map<string, NostrEvent[]>();
  offlineDiscovery = false;
  readonly calls = { registrations: 0, discoveries: 0, sends: 0, reads: 0 };

  createRegistration(protocolSecretKey: Uint8Array): NostrEvent {
    return createInboxList([INBOX_RELAY], protocolSecretKey, NOW);
  }

  async publishRegistration(
    event: NostrEvent,
    _protocolSecretKey: Uint8Array
  ) {
    this.calls.registrations += 1;
    if (this.offlineDiscovery) throw new Error("Discovery unavailable");
    await fakeRelayDelay();
    this.registrations.set(event.pubkey, structuredClone(event));
    return {
      event: structuredClone(event),
      receipts: DISCOVERY_RELAYS.map((relay) => ({
        relay,
        ok: true,
        message: "stored"
      })),
      readback: DISCOVERY_RELAYS.map((relay) => ({
        relay,
        found: true,
        event: structuredClone(event),
        observedAt: NOW
      })),
      confirmed: [...DISCOVERY_RELAYS]
    };
  }

  async discoverInbox(authorPubkey: string, _key?: Uint8Array, routes?: string[]): Promise<DiscoveredTradeInbox> {
    if (routes?.length) return { event: null, eventId: null, relays: routes };
    this.calls.discoveries += 1;
    await fakeRelayDelay();
    const event = this.registrations.get(authorPubkey);
    if (!event) throw new Error("Recipient inbox is not registered");
    return {
      event: structuredClone(event),
      eventId: event.id,
      relays: [INBOX_RELAY]
    };
  }

  async send(wrapper: NostrEvent) {
    this.calls.sends += 1;
    await fakeRelayDelay();
    const recipient = wrapper.tags.find((tag) => tag[0] === "p")?.[1];
    if (!recipient) throw new Error("Gift wrap has no recipient");
    const current = this.wrappers.get(recipient) ?? [];
    if (!current.some((event) => event.id === wrapper.id)) {
      current.push(structuredClone(wrapper));
      this.wrappers.set(recipient, current);
    }
    return [{ relay: INBOX_RELAY, ok: true, message: "stored" }];
  }

  async read(recipientPubkey: string): Promise<NostrEvent[]> {
    this.calls.reads += 1;
    await fakeRelayDelay();
    return structuredClone(this.wrappers.get(recipientPubkey) ?? []);
  }

  wrappersFor(recipientPubkey: string): NostrEvent[] {
    return structuredClone(this.wrappers.get(recipientPubkey) ?? []);
  }
}

interface FakeLock {
  token: string;
  expected: ExpectedHtlcLock;
  keysetId: string;
  spent: boolean;
  preimage: string | null;
  proofSecret: string;
}

class MemoryCashuMint {
  async refreshClock(): Promise<number> { return NOW; }
  async recoverOperation(): Promise<undefined> { return undefined; }
  pendingObservations = 0;
  private readonly locks = new Map<string, FakeLock>();
  private readonly claims = new Map<
    string,
    { token: string; preimage: string }
  >();
  private counter = 0;

  async prepareOutgoingLock(input: {
    pocket: WalletPocket;
    expected: ExpectedHtlcLock;
  }): Promise<PreparedTradeOperation> {
    const funding = input.pocket.proofs[0];
    if (!funding) throw new Error("Test wallet is unfunded");
    return this.artifact(
      "outgoing-lock",
      input.expected,
      funding.secret
    );
  }

  async completeOutgoingLock(
    artifact: PreparedTradeOperation,
    expected: ExpectedHtlcLock
  ): Promise<CompletedLock> {
    const keysetId = expected.leg === "base" ? BASE_KEYSET : QUOTE_KEYSET;
    const token =
      `cashuBtest-${expected.leg}-${expected.binding.sessionId}`;
    const proofSecret = `locked-proof:${expected.leg}:${expected.binding.sessionId}`;
    this.locks.set(token, {
      token,
      expected: structuredClone(expected),
      keysetId,
      spent: false,
      preimage: null,
      proofSecret
    });
    return {
      change: {
        mintUrl: artifact.mintUrl,
        unit: artifact.unit,
        proofs: []
      },
      lockedToken: token,
      summary: await this.summary(token)
    };
  }

  async validateIncomingLock(
    token: string,
    expected: ExpectedHtlcLock
  ): Promise<RedactedLockSummary> {
    this.exactLock(token, expected);
    return this.summary(token);
  }

  async prepareClaim(input: {
    token: string;
    expected: ExpectedHtlcLock;
    preimage: string;
  }): Promise<PreparedTradeOperation> {
    const lock = this.exactLock(input.token, input.expected);
    const artifact = await this.artifact(
      "claim",
      input.expected,
      lock.proofSecret
    );
    this.claims.set(artifact.operationCommitment, {
      token: input.token,
      preimage: input.preimage
    });
    return artifact;
  }

  async completeClaim(
    artifact: PreparedTradeOperation
  ): Promise<CompletedHtlcSpend> {
    const claim = this.claims.get(artifact.operationCommitment);
    if (!claim) throw new Error("Claim was not prepared");
    const lock = this.locks.get(claim.token);
    if (!lock) throw new Error("Locked token is missing");
    lock.spent = true;
    lock.preimage = claim.preimage;
    this.counter += 1;
    return {
      pocket: {
        mintUrl: artifact.mintUrl,
        unit: artifact.unit,
        proofs: [{
          amount: artifact.expected.amount,
          id: lock.keysetId,
          secret: `claimed-proof:${this.counter}`,
          C: `claimed-point:${this.counter}`
        }]
      },
      summary: {
        mintUrl: artifact.mintUrl,
        unit: artifact.unit,
        amount: artifact.expected.amount,
        proofCount: 1
      }
    };
  }

  async prepareRefund(): Promise<PreparedTradeOperation> {
    throw new Error("Refund is outside the happy-path integration");
  }

  async completeRefund(): Promise<CompletedHtlcSpend> {
    throw new Error("Refund is outside the happy-path integration");
  }

  async observeSpentInternal(
    token: string,
    expected: ExpectedHtlcLock,
    expectedCommitment: string
  ) {
    const lock = this.exactLock(token, expected);
    if (await sha256(token) !== expectedCommitment) {
      throw new Error("Token commitment differs");
    }
    if (lock.spent && this.pendingObservations > 0) {
      this.pendingObservations -= 1;
      return { status: "PENDING" as const, proofCount: 1 };
    }
    return lock.spent
      ? { status: "SPENT" as const, proofCount: 1, preimage: lock.preimage! }
      : { status: "UNSPENT" as const, proofCount: 1 };
  }

  private async artifact(
    kind: PreparedTradeOperation["kind"],
    expected: ExpectedHtlcLock,
    spentSecret: string
  ): Promise<PreparedTradeOperation> {
    this.counter += 1;
    return {
      version: 1,
      kind,
      mintUrl: expected.mintUrl,
      unit: expected.unit,
      preview: {
        amount: expected.amount,
        fees: "0",
        keysetId: expected.leg === "base" ? BASE_KEYSET : QUOTE_KEYSET,
        inputs: [],
        ...(kind === "outgoing-lock" ? { sendOutputs: [OutputData.serialize(OutputData.createSingleP2PKData(
          new P2PKBuilder().addHashlock(expected.hash).addLockPubkey(expected.receiverPubkey)
            .lockUntil(expected.locktime).addRefundPubkey(expected.refundPubkey).toOptions(),
          expected.amount, expected.leg === "base" ? BASE_KEYSET : QUOTE_KEYSET
        ))] } : {})
      },
      spentSecrets: [spentSecret],
      expected: structuredClone(expected),
      operationCommitment: await sha256(
        `${kind}:${expected.leg}:${expected.binding.sessionId}:${this.counter}`
      )
    };
  }

  private exactLock(token: string, expected: ExpectedHtlcLock): FakeLock {
    const lock = this.locks.get(token);
    if (!lock || JSON.stringify(lock.expected) !== JSON.stringify(expected)) {
      throw new Error("Locked token does not match its exact terms");
    }
    return lock;
  }

  private async summary(token: string): Promise<RedactedLockSummary> {
    const lock = this.locks.get(token);
    if (!lock) throw new Error("Locked token is missing");
    return {
      mintUrl: lock.expected.mintUrl,
      unit: lock.expected.unit,
      amount: lock.expected.amount,
      fee: "0",
      proofCount: 1,
      keysetId: lock.keysetId,
      commitment: await sha256(`validation:${token}`)
    };
  }
}

function fundedWallet(
  mintUrl: string,
  unit: string,
  amount: string,
  keysetId: string,
  owner: string
): WalletState {
  return {
    version: 1,
    revision: 1,
    pockets: [{
      mintUrl,
      unit,
      proofs: [{
        amount,
        id: keysetId,
        secret: `${owner}-funding-proof`,
        C: `${owner}-funding-point`
      }]
    }]
  };
}

function effectEntropy(seed: number) {
  let message = seed;
  let operation = seed + 100;
  let ephemeral = seed / 100 + 20;
  let nonce = seed / 100 + 30;
  return {
    messageId: () => uuid(message++),
    operationId: () => uuid(operation++),
    ephemeralSecretKey: () => secret(ephemeral++),
    nonce: () => new Uint8Array(32).fill(nonce++),
    randomizedTimestamp: (now: number, purpose: "seal" | "wrapper") =>
      now - (purpose === "seal" ? 1 : 2),
    outerExpiration: (expiration: number) => expiration + 3_600
  };
}

describe("two-party coordinator happy path", () => {
  async function settleHappyPath(
    selectedMarket: ExactMarket,
    side: "buy" | "sell" = "sell",
    pendingObservations = 0,
    publicOffline = false,
    restoreTakerAfterLock = false
  ): Promise<void> {
    const makerOrderKey = secret(1);
    const makerPubkey = getPublicKey(makerOrderKey);
    const signer: OrderSigner = {
      publicKey: async () => makerPubkey,
      sign: async (template: UnsignedNostrEvent) =>
        finalizeEvent(template as EventTemplate, makerOrderKey)
    };
    const orderRelay = new MemoryOrderRelay();
    const orderService = new NostrOrderService(
      signer,
      orderRelay
    );
    const orderOutbox = new OrderOutboxRepository(new MemoryStorageDriver());
    const orderApi = new OrderApi(
      { publicKey: async () => makerPubkey },
      orderService,
      () => NOW,
      () => ORDER_ID,
      orderOutbox,
      undefined,
      selectedMarket
    );
    const create = await orderApi.publishOrder({
      side,
      amount: "20",
      priceQuoteAtomsPer100MBaseAtoms: "5000000",
      expiresAt: NOW + 9 * 86_400
    });
    const book = (await orderService.loadBook(selectedMarket, NOW)).book;
    const order = side === "sell" ? book.asks[0]! : book.bids[0]!;

    const transport = new MemoryTradeTransport();
    await transport.publishRegistration(
      transport.createRegistration(makerOrderKey),
      makerOrderKey
    );
    orderRelay.offline = publicOffline;
    transport.offlineDiscovery = publicOffline;
    const cashu = new MemoryCashuMint();
    cashu.pendingObservations = pendingObservations;
    const makerDriver = new MemoryStorageDriver();
    let takerDriver = new MemoryStorageDriver();
    const makerSessions = new TradeSessionRepository(makerDriver);
    let takerSessions = new TradeSessionRepository(takerDriver);
    const makerWallet = new WalletRepository(makerDriver);
    let takerWallet = new WalletRepository(takerDriver);
    await makerWallet.save(fundedWallet(
      side === "sell" ? selectedMarket.baseMint : selectedMarket.quoteMint,
      side === "sell" ? selectedMarket.baseUnit : selectedMarket.quoteUnit,
      side === "sell" ? "20" : "1",
      side === "sell" ? BASE_KEYSET : QUOTE_KEYSET,
      "maker"
    ));
    await takerWallet.save(fundedWallet(
      side === "sell" ? selectedMarket.quoteMint : selectedMarket.baseMint,
      side === "sell" ? selectedMarket.quoteUnit : selectedMarket.baseUnit,
      side === "sell" ? "1" : "20",
      side === "sell" ? QUOTE_KEYSET : BASE_KEYSET,
      "taker"
    ));

    const common = {
      orderApi,
      orderOutbox,
      orderReader: orderService,
      nostr: transport,
      cashu,
      makerIdentity: {
        publicKey: async () => makerPubkey,
        useOrderSecretKey: async <T>(
          _orderId: string,
          action: (key: Uint8Array) => Promise<T>
        ): Promise<T> => {
          expect(_orderId).toBe(ORDER_ID);
          return action(Uint8Array.from(makerOrderKey));
        }
      },
      discoveryRelays: DISCOVERY_RELAYS,
      withWalletLock: async <T>(action: () => Promise<T>) => action(),
      commitment: sha256
    };
    const makerEffects = new GranolaCoordinatorEffects({
      ...common,
      wallet: makerWallet,
      reservations: new ProofReservationRepository(makerDriver),
      entropy: effectEntropy(1_000)
    });
    let takerEffects = new GranolaCoordinatorEffects({
      ...common,
      wallet: takerWallet,
      reservations: new ProofReservationRepository(takerDriver),
      entropy: effectEntropy(2_000)
    });
    let coordinatorTime = NOW;
    const tick = () => coordinatorTime++;
    const makerCoordinator = new TradeCoordinator({
      repository: makerSessions,
      effects: makerEffects,
      now: tick
    });
    let takerCoordinator = new TradeCoordinator({
      repository: takerSessions,
      effects: takerEffects,
      now: tick
    });

    const clocks = {
      localNow: NOW,
      baseMintNow: NOW,
      quoteMintNow: NOW
    };
    const market = {
      baseMint: selectedMarket.baseMint,
      baseUnit: selectedMarket.baseUnit,
      baseKeyset: BASE_KEYSET,
      quoteMint: selectedMarket.quoteMint,
      quoteUnit: selectedMarket.quoteUnit,
      quoteKeyset: QUOTE_KEYSET
    };
    const callsBeforeClick = structuredClone(transport.calls);
    const clickStartedAt = performance.now();
    await takerSessions.save(await createTakerSession({
      order,
      expectedOrderProjectionId: order.eventId,
      expectedOrderRevision: "0",
      market,
      fillBaseAmount: "20",
      clocks
    }, sessionEntropy("taker")), null);

    const actionTrace: string[] = [];
    const actionSpans: Array<{ action: string; durationMs: number }> = [];
    while (
      (await takerSessions.get(SESSION_ID))!.privateState.transcript
        .choreography.phase !== "awaiting_reserve_accept"
    ) {
      const action = `taker:${nextCoordinatorAction(
          (await takerSessions.get(SESSION_ID))!,
          coordinatorTime
        ).kind}`;
      actionTrace.push(action);
      const startedAt = performance.now();
      await takerCoordinator.advance(SESSION_ID);
      actionSpans.push({ action, durationMs: performance.now() - startedAt });
    }

    const initialWrapper = transport.wrappersFor(makerPubkey)[0]!;
    const proposal = await unwrapInitialReserveProposalForMaker(
      initialWrapper,
      makerOrderKey,
      { now: coordinatorTime }
    );
    await makerSessions.save(await createMakerSession({
      order,
      proposal,
      market,
      clocks: {
        localNow: NOW + 1,
        baseMintNow: NOW + 1,
        quoteMintNow: NOW + 1
      }
    }, sessionEntropy("maker")), null);
    expect((await makerSessions.get(SESSION_ID))?.orderSide).toBe(side);
    expect((await makerWallet.load()).pockets).toEqual([
      expect.objectContaining({
        mintUrl: side === "sell"
          ? selectedMarket.baseMint
          : selectedMarket.quoteMint,
        unit: side === "sell"
          ? selectedMarket.baseUnit
          : selectedMarket.quoteUnit
      })
    ]);

    let steps = 0;
    let restoredAfterLock = false;
    while (steps++ < 200) {
      const maker = (await makerSessions.get(SESSION_ID))!;
      const taker = (await takerSessions.get(SESSION_ID))!;
      if (restoreTakerAfterLock && !restoredAfterLock &&
        taker.privateState.cashuOperation?.kind === "outgoing-lock" &&
        taker.privateState.cashuOperation.status === "wallet_applied" &&
        taker.privateState.outbox?.message.type === "quote_lock") {
        const recovery = new ProfileRecoveryRepository(takerDriver);
        const archive = await recovery.createBackup();
        await recovery.reset(`RESET GRANOLA PROFILE ${archive.fingerprint.slice(0, 12)}`, archive);
        takerDriver = new MemoryStorageDriver();
        await new ProfileRecoveryRepository(takerDriver).restore(JSON.parse(JSON.stringify(archive)), "RESTORE GRANOLA RECOVERY BACKUP");
        takerSessions = new TradeSessionRepository(takerDriver);
        expect((await takerSessions.get(SESSION_ID))?.privateState.outbox?.wrapper.id).toBe(taker.privateState.outbox.wrapper.id);
        takerWallet = new WalletRepository(takerDriver);
        takerEffects = new GranolaCoordinatorEffects({ ...common, wallet: takerWallet,
          reservations: new ProofReservationRepository(takerDriver), entropy: effectEntropy(3_000) });
        takerCoordinator = new TradeCoordinator({ repository: takerSessions, effects: takerEffects, now: tick });
        restoredAfterLock = true;
      }
      const makerAction = nextCoordinatorAction(maker, coordinatorTime);
      const takerAction = nextCoordinatorAction(taker, coordinatorTime);
      if (makerAction.kind === "none" && takerAction.kind === "none") break;

      const candidates = [
        {
          role: "maker",
          phase: maker.privateState.transcript.choreography.phase,
          action: makerAction,
          coordinator: makerCoordinator
        },
        {
          role: "taker",
          phase: taker.privateState.transcript.choreography.phase,
          action: takerAction,
          coordinator: takerCoordinator
        }
      ].filter(({ action }) => action.kind !== "none");
      const priority = ({ action }: (typeof candidates)[number]): number =>
        action.kind === "observe_base"
          ? 2
          : action.kind === "observe_quote" || action.kind === "poll_inbox"
            ? 1
            : 0;
      candidates.sort((left, right) => priority(left) - priority(right));

      let advanced = false;
      for (const candidate of candidates) {
        try {
          const action = `${candidate.role}:${candidate.action.kind}`;
          const startedAt = performance.now();
          await candidate.coordinator.advance(SESSION_ID);
          actionTrace.push(action);
          actionSpans.push({ action, durationMs: performance.now() - startedAt });
          advanced = true;
          break;
        } catch (error) {
          if (
            candidate.action.kind !== "poll_inbox" ||
            !(error instanceof Error) ||
            !/private trade message/.test(error.message)
          ) {
            throw new Error(
              `${candidate.role} ${candidate.phase} ` +
              `${candidate.action.kind} failed: ${String(error)}`,
              { cause: error }
            );
          }
        }
      }
      if (!advanced) throw new Error("Happy-path scheduler made no progress");
    }
    if (steps >= 200) {
      throw new Error(`Happy path stalled: ${actionTrace.slice(-20).join(", ")}`);
    }
    if (restoreTakerAfterLock) expect(restoredAfterLock).toBe(true);
    expect(actionTrace).toHaveLength(36 + pendingObservations);
    expect(transport.calls.registrations).toBe(3);
    expect(actionTrace.slice(0, 4)).toEqual([
      "taker:stage_inbox_registration",
      "taker:stage_reserve_propose",
      "taker:deliver_outbox",
      "maker:stage_inbox_registration"
    ]);
    expect(actionTrace).not.toContain("maker:publish_order_projection");
    expect(actionTrace).not.toContain("taker:publish_inbox_registration");
    expect(actionTrace).toContain("maker:complete_settlement");
    expect(actionTrace.at(-1)).toBe("taker:complete_settlement");
    expect(actionTrace.some((action) =>
      action.includes("refund") || action.endsWith(":enter_recovery")
    )).toBe(false);

    const makerSession = (await makerSessions.get(SESSION_ID))!;
    const takerSession = (await takerSessions.get(SESSION_ID))!;
    const walletVisibleAt = performance.now();
    if (publicOffline) {
      expect(makerSession.pendingOrderPublication?.status).toBe("staged");
      expect(makerSession.pendingOrderPublication?.operation).toBe("fill");
      expect(makerSession.privateState.inbox.status).toBe("staged");
      orderRelay.offline = false;
      transport.offlineDiscovery = false;
      // New coordinators resume only the durable announcements after both wallets settled.
      const restartedMaker = new TradeCoordinator({ repository: makerSessions, effects: makerEffects, now: tick });
      const restartedTaker = new TradeCoordinator({ repository: takerSessions, effects: takerEffects, now: tick });
      await Promise.all([restartedMaker.list(), restartedTaker.list()]);
      await expect.poll(async () => (await makerSessions.get(SESSION_ID))?.pendingOrderPublication?.status).toBe("committed");
      await expect.poll(async () => (await takerSessions.get(SESSION_ID))?.privateState.inbox.status).toBe("registered");
      expect((await makerSessions.get(SESSION_ID))?.phase).toBe("filled");
    }

    expect(nextCoordinatorAction(makerSession, coordinatorTime))
      .toEqual({ kind: "none" });
    expect(nextCoordinatorAction(takerSession, coordinatorTime))
      .toEqual({ kind: "none" });
    expect([makerSession, takerSession].map((session) => session.phase))
      .toEqual(["filled", "filled"]);
    expect([makerSession, takerSession].map((session) =>
      session.privateState.transcript.accepted.map(({ type }) => type)
    )).toEqual([
      ["reserve_propose", "reserve_accept", "quote_lock"],
      ["reserve_propose", "reserve_accept", "quote_lock"]
    ]);
    for (const session of [makerSession, takerSession]) {
      expect(session.evidence.legs.base.mintState).toBe("SPENT");
      expect(session.evidence.legs.quote.mintState).toBe("SPENT");
    }

    if ((globalThis as { process?: { env?: Record<string, string> } })
      .process?.env?.GRANOLA_E2E_PROFILE === "1") {
      const cashuActions = new Set([
        "reserve_cashu_inputs",
        "execute_cashu_operation",
        "reconcile_wallet",
        "clear_cashu_operation",
        "prepare_base_lock",
        "prepare_quote_lock",
        "prepare_base_claim",
        "prepare_quote_claim",
        "prepare_base_refund",
        "prepare_quote_refund",
        "observe_base",
        "observe_quote"
      ]);
      const byAction = actionSpans.reduce<Record<string, number>>((totals, span) => {
        const action = span.action.split(":")[1]!;
        totals[action] = (totals[action] ?? 0) + span.durationMs;
        return totals;
      }, {});
      const mintMs = actionSpans.reduce((total, span) =>
        total + (cashuActions.has(span.action.split(":")[1]!) ? span.durationMs : 0), 0);
      const totalMs = walletVisibleAt - clickStartedAt;
      console.log("GRANOLA_E2E_PROFILE", JSON.stringify({
        scenario: side === "sell" ? "sell" : "buy",
        totalMs: Number(totalMs.toFixed(2)),
        mintMs: Number(mintMs.toFixed(2)),
        coordinationMs: Number((totalMs - mintMs).toFixed(2)),
        actionCount: actionSpans.length,
        transportCalls: Object.fromEntries(Object.entries(transport.calls)
          .map(([operation, count]) => [
            operation,
            count - callsBeforeClick[operation as keyof typeof callsBeforeClick]
          ])),
        byActionMs: Object.fromEntries(Object.entries(byAction)
          .sort((left, right) => right[1] - left[1])
          .map(([action, duration]) => [action, Number(duration.toFixed(2))]))
      }));
    }

    expect((await makerSessions.get(SESSION_ID))!.pendingOrderPublication).toMatchObject({
      operation: "fill",
      status: "committed"
    });
    expect(makerSession.evidence.reserveProjectionId)
      .toBe(makerSession.reserveProjectionId);
    expect(makerSession.evidence.fillProjectionId)
      .toBe(makerSession.fillProjectionId);
    const published = await orderService.loadPublishedProjection(
      makerSession.orderAddress,
      makerSession.fillProjectionId!,
      makerSession.fillProjectionRevision!
    );
    expect(published.eventId).toBe(makerSession.fillProjectionId);
    expect(published.revision).toBe(makerSession.fillProjectionRevision);
    expect(published.record.state).toMatchObject({
      status: "filled",
      remaining_amount: "0",
      reserved_amount: "0",
      reservation: null
    });
    expect(makerSession.evidence).toMatchObject({
      reserveProjectionId: makerSession.reserveProjectionId,
      reserveProjectionRevision: makerSession.reserveProjectionRevision,
      fillProjectionId: makerSession.fillProjectionId,
      fillProjectionRevision: makerSession.fillProjectionRevision
    });

    const makerView = await makerCoordinator.get(SESSION_ID);
    const takerView = await takerCoordinator.get(SESSION_ID);
    const publicJson = JSON.stringify([makerView, takerView]);
    expect(makerView).not.toHaveProperty("privateState");
    expect(takerView).not.toHaveProperty("privateState");
    for (const secretValue of [
      makerSession.privateState.preimage!,
      makerSession.privateState.nostrPrivateKey,
      makerSession.privateState.cashuPrivateKey,
      makerSession.privateState.refundPrivateKey,
      makerSession.privateState.legs[side === "sell" ? "base" : "quote"].token!,
      takerSession.privateState.legs[side === "sell" ? "quote" : "base"].token!,
      "maker-funding-proof",
      "taker-funding-proof"
    ]) {
      expect(publicJson).not.toContain(secretValue);
    }
  }

  it("settles after deleting and restoring the taker profile while its HTLC funds are locked", async () => {
    await settleHappyPath(TEST_MARKET, "sell", 0, false, true);
  });

  it("settles with public/discovery relays disconnected and resumes announcements after restart", async () => {
    await settleHappyPath(TEST_MARKET, "sell", 0, true);
  });

  it("settles the configured two-mint SAT/USD market one action at a time", async () => {
    await settleHappyPath(TEST_MARKET);
  }, 60_000);

  it("settles a buy-side order with the market legs reversed", async () => {
    await settleHappyPath(TEST_MARKET, "buy");
  }, 60_000);

  it.each(["buy", "sell"] as const)("settles %s after pending mint observations without manual recovery", async (side) => {
    await settleHappyPath(TEST_MARKET, side, 3);
  }, 60_000);

  it("settles a one-mint market one action at a time", async () => {
    await settleHappyPath({
      baseMint: "https://one-mint.example",
      baseUnit: "sat",
      quoteMint: "https://one-mint.example",
      quoteUnit: "usd"
    });
  }, 60_000);

  it.each(["buy", "sell"] as const)("preserves the three-message swap for a non-SAT/USD %s order", async side => {
    await settleHappyPath({ ...TEST_MARKET, baseUnit: "msat", quoteUnit: "eur" }, side);
  }, 60_000);
});
