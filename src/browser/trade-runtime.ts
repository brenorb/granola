import { nonRegressingUnixClock } from "../core/clock.js";
import { withSharedLock } from "../core/lock.js";
import { createOrderResponse } from "../trade/order-response.js";
import { makerSessionOwnsOrder } from "../trade/session.js";
import type { VerifiedInitialReserveProposal } from "../trade/messages.js";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey
} from "nostr-tools/pure";

import { TEST_MARKET, type OrderApi } from "../api/order-api.js";
import { TradeApi } from "../api/trade-api.js";
import { CashuClient } from "../cashu/client.js";
import { CashuTradeClient } from "../cashu/trade-client.js";
import {
  createInboxList,
  probeInboxRelayLive,
  type InboxRelayPort,
  type VerifiedInboxLiveProbeResult
} from "../nostr/inbox.js";
import { NostrToolsInboxRelayPort } from "../nostr/inbox-relay.js";
import type { MakerIdentity } from "../nostr/identity.js";
import { PUBLIC_RELAYS } from "../nostr/relay.js";
import type { TradeSubscriptionRelayPort } from "../nostr/trade-subscription.js";
import { NostrTradeTransport } from "../nostr/trade-transport.js";
import type { NostrOrderService } from "../order/service.js";
import type { OrderOutboxRepository } from "../storage/order-outbox.js";
import { ProofReservationRepository } from "../storage/proof-reservation-repository.js";
import { TradeSessionRepository } from "../storage/trade-session.js";
import type {
  StorageDriver,
  WalletRepository
} from "../storage/wallet-repository.js";
import {
  TradeCoordinator,
  type CoordinatorActionProfile
} from "../trade/coordinator.js";
import { GranolaCoordinatorEffects } from "../trade/effects.js";
import {
  withTradeSessionLock,
  withTradeSessionStorageLock
} from "./lock.js";

export const TRADE_INBOX_RELAY = "wss://budabit.nostr1.com";

type KeyGenerator = () => Uint8Array;

export interface TradeInboxProbeInput {
  relay: string;
  port: InboxRelayPort;
  now: number;
  generateSecretKey?: KeyGenerator;
}

export async function probeTradeInboxRelay(
  input: TradeInboxProbeInput
): Promise<VerifiedInboxLiveProbeResult> {
  const generate = input.generateSecretKey ?? generateSecretKey;
  const recipient = generate();
  const sender = generate();
  const other = generate();
  const wrapperSigner = generate();
  try {
    const recipientPubkey = getPublicKey(recipient);
    const inboxList = createInboxList([input.relay], recipient, input.now);
    const wrapper = finalizeEvent({
      kind: 1059,
      created_at: input.now,
      tags: [
        ["p", recipientPubkey],
        ["expiration", String(input.now + 3_600)]
      ],
      content: "granola-inbox-live-probe"
    }, wrapperSigner);
    return await probeInboxRelayLive({
      relay: input.relay,
      inboxList,
      wrapper,
      recipientProtocolSecretKey: recipient,
      senderProtocolSecretKey: sender,
      otherProtocolSecretKey: other,
      port: input.port,
      now: input.now
    });
  } finally {
    recipient.fill(0);
    sender.fill(0);
    other.fill(0);
    wrapperSigner.fill(0);
  }
}

export interface CreateBrowserTradeRuntimeInput {
  mintClockPolicy?: import("../cashu/mint-clock.js").MintClockPolicy;
  profile: string;
  driver: StorageDriver;
  wallet: WalletRepository;
  makerIdentity: MakerIdentity;
  orderApi: OrderApi;
  orderService: NostrOrderService;
  orderOutbox: OrderOutboxRepository;
  inboxPort?: BrowserInboxPort;
  inboxRelay?: string;
  discoveryRelays?: readonly string[];
  now?: () => number;
  generateSecretKey?: KeyGenerator;
  cashu?: CashuClient;
  cashuTrade?: CashuTradeClient;
  profileAction?: (profile: CoordinatorActionProfile) => void;
}

export interface BrowserTradeRuntime {
  ensureRelayReady(): Promise<void>;
  onRejectedProposal(proposal: VerifiedInitialReserveProposal): Promise<void>;
  api: TradeApi;
  sessions: TradeSessionRepository;
  transport: NostrTradeTransport;
  inboxPort: BrowserInboxPort;
  inboxRelay: string;
}

export interface BrowserInboxPort
  extends InboxRelayPort, TradeSubscriptionRelayPort {}

export async function createBrowserTradeRuntime(
  input: CreateBrowserTradeRuntimeInput
): Promise<BrowserTradeRuntime> {
  const now = nonRegressingUnixClock(input.now);
  const currentTime = now();
  if (!Number.isSafeInteger(currentTime) || currentTime < 0) {
    throw new Error("Trade runtime clock must be a non-negative Unix timestamp");
  }
  const inboxRelay = input.inboxRelay ?? TRADE_INBOX_RELAY;
  const discoveryRelays = input.discoveryRelays ?? PUBLIC_RELAYS;
  const inboxPort = input.inboxPort ?? new NostrToolsInboxRelayPort();
  if (inboxPort instanceof NostrToolsInboxRelayPort) {
    inboxPort.warmConnections([inboxRelay]);
    window.addEventListener("pagehide", () => inboxPort.dispose(), { once: true });
  }
  const transport = new NostrTradeTransport(
    inboxPort,
    discoveryRelays,
    [inboxRelay],
    now
  );
  let probing: Promise<void> | undefined;
  let verifiedAt: number | undefined;
  const ensureRelayReady = (): Promise<void> => {
    const at = now();
    if (verifiedAt !== undefined && verifiedAt <= at + 300 && at - verifiedAt <= 86_400) return Promise.resolve();
    if (probing) return probing;
    const pending = probeTradeInboxRelay({
      relay: inboxRelay, port: inboxPort, now: at,
      ...(input.generateSecretKey ? { generateSecretKey: input.generateSecretKey } : {})
    }).then(probe => {
      transport.recordProbe(probe);
      verifiedAt = probe.checkedAt;
      if (inboxPort instanceof NostrToolsInboxRelayPort) inboxPort.warmConnections(discoveryRelays);
    }).finally(() => { if (probing === pending) probing = undefined; });
    probing = pending;
    return pending;
  };
  // Local mint recovery never waits for relay liveness or an initial network probe.
  void ensureRelayReady().catch(() => undefined);
  const sessions = new TradeSessionRepository(
    input.driver,
    (action) => withTradeSessionStorageLock(input.profile, action)
  );
  const reservations = new ProofReservationRepository(input.driver);
  const cashu = input.cashu ?? new CashuClient();
  const effects = new GranolaCoordinatorEffects({
    orderApi: input.orderApi,
    orderOutbox: input.orderOutbox,
    orderReader: input.orderService,
    nostr: transport,
    cashu: input.cashuTrade ?? new CashuTradeClient(undefined, now, input.mintClockPolicy),
    wallet: input.wallet,
    reservations,
    makerIdentity: input.makerIdentity,
    discoveryRelays,
    withWalletLock: (action) => input.wallet.runExclusive(action),
    ensureRelayReady
  });
  const coordinator = new TradeCoordinator({
    repository: sessions,
    effects,
    now,
    runAdvanceExclusive: (sessionId, action) =>
      withSharedLock(`granola-trade-${input.profile}-${sessionId}-advance`, action),
    runSessionExclusive: (sessionId, action) =>
      withTradeSessionLock(input.profile, sessionId, action),
    ...(input.profileAction ? { profileAction: input.profileAction } : {})
  });
  let repliesRunning: Promise<void> | undefined;
  const flushReplies = (): void => {
    if (repliesRunning) return;
    repliesRunning = (async () => {
      for (const reply of await input.orderOutbox.listReplies()) {
        if (reply.delivered || reply.expiresAt <= now()) continue;
        // AUTH for publishing uses a fresh transport key; the persisted seal authenticates the maker.
        const key = generateSecretKey();
        try {
          let route = await transport.discoverInbox(reply.recipient, key, reply.relays.length ? reply.relays : undefined);
          try { await transport.send(reply.wrapper, route.relays, key); }
          catch {
            route = await transport.discoverInbox(reply.recipient, key);
            await transport.send(reply.wrapper, route.relays, key);
          }
          await input.orderOutbox.acknowledgeReply(reply.proposalRumorId, reply.wrapper.id);
        } catch { /* Keep the exact encrypted reply for retry/reload. */ }
        finally { key.fill(0); }
      }
    })().finally(async () => {
      repliesRunning = undefined;
      if ((await input.orderOutbox.listReplies()).some(reply => !reply.delivered && reply.expiresAt > now())) {
        const timer = setTimeout(flushReplies, 5_000);
        (timer as unknown as { unref?: () => void }).unref?.();
      }
    });
    void repliesRunning.catch(() => undefined);
  };
  const onRejectedProposal = async (proposal: VerifiedInitialReserveProposal): Promise<void> => {
    const current = (await input.orderOutbox.list()).find(entry => entry.intent.address === proposal.message.order_address);
    if (!current) return;
    const busy = (await sessions.list()).some(session => session.role === "maker" &&
      session.orderAddress === proposal.message.order_address && session.sessionId !== proposal.message.session_id &&
      makerSessionOwnsOrder(session));
    const changed = current.publication.projection.id !== proposal.message.order_projection_id ||
      current.publication.state.status !== "open";
    if (!busy && !changed) return;
    await input.orderOutbox.stageReply(proposal.rumor.id, now(), () =>
      input.makerIdentity.useOrderSecretKey(current.intent.orderId, key =>
        createOrderResponse(proposal, current.publication.projection, busy ? "preparing" : "changed", key, now())));
    flushReplies();
  };
  flushReplies();

  return {
    ensureRelayReady,
    api: new TradeApi({
      coordinator,
      orders: input.orderService,
      orderOutbox: input.orderOutbox,
      cashu,
      wallets: input.wallet,
      reservations,
      runFundingExclusive: action => input.wallet.runExclusive(action),
      spendability: cashu,
      sessions,
      market: TEST_MARKET,
      mintClockPolicy: input.mintClockPolicy ?? "local",
      now
    }),
    onRejectedProposal,
    sessions,
    transport,
    inboxPort,
    inboxRelay
  };
}
