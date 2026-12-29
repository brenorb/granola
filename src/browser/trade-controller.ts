import { nonRegressingUnixClock, type NonRegressingUnixClock } from "../core/clock.js";
import type {
  TakeOrderInput,
  TradeApi
} from "../api/trade-api.js";
import { PublicOperationError, publicErrorMessage } from "../core/public-error.js";
import type { BrowserInboxPort } from "./trade-runtime.js";
import type { MakerIdentity } from "../nostr/identity.js";
import {
  startTradeSubscription,
  type StartTradeSubscriptionInput,
  type TradeSubscription,
  type TradeSubscriptionError
} from "../nostr/trade-subscription.js";
import type { NostrTradeTransport } from "../nostr/trade-transport.js";
import type { NostrEvent } from "../order/events.js";
import type { TradeSessionRepository } from "../storage/trade-session.js";
import {
  unwrapInitialReserveProposalForMaker,
  type VerifiedInitialReserveProposal
} from "../trade/messages.js";
import {
  requiresFrozenRecovery,
  type PublicTradeView,
  type TradeSession
} from "../trade/session.js";
import { nextCoordinatorAction } from "../trade/coordinator-plan.js";
import { TradeRecoveryPendingError } from "../trade/model.js";

const GIFT_WRAP_LOOKBACK = 172_800;
const INBOX_BACKFILL_WATCHDOG_MS = 5_000;
// Avoid an immediate relay-visible close on settlement. Draw independently
// per inbox so unrelated sessions don't all disconnect on the same tick.
function inboxCloseDelayMs(): number {
  const sample = crypto.getRandomValues(new Uint32Array(1))[0]!;
  return 60_000 + Math.floor(sample / 2 ** 32 * 120_000);
}
const HEX_SECRET = /^[0-9a-f]{64}$/;

function bytes(hex: string): Uint8Array {
  if (!HEX_SECRET.test(hex)) {
    throw new Error("Trade session contains an invalid Nostr key");
  }
  return Uint8Array.from(
    hex.match(/../g) ?? [],
    (part) => Number.parseInt(part, 16)
  );
}

export interface MakerInboxStatus {
  makerPubkey: string;
  inboxRelay: string;
}

export interface RedactedTradeCheckpoint {
  revision: number;
  phase: PublicTradeView["phase"];
  role: PublicTradeView["role"];
}

export interface RunUntilSettledResult {
  sessionId: string;
  finalPhase: "filled";
  checkpoints: readonly RedactedTradeCheckpoint[];
}

export interface InboxWaitProfile {
  sessionId: string;
  outcome: "event" | "watchdog";
  startedAt: number;
  endedAt: number;
}

type StartSubscription = (
  input: StartTradeSubscriptionInput
) => Promise<TradeSubscription>;

export interface BrowserTradeControllerOptions {
  api: Pick<
    TradeApi,
    | "listTrades"
    | "getTrade"
    | "takeOrder"
    | "acceptReserveProposal"
    | "advanceTrade"
  >;
  sessions: Pick<TradeSessionRepository, "get">;
  transport: Pick<
    NostrTradeTransport,
    | "createRegistration"
    | "publishRegistration"
    | "bufferLiveEvent"
    | "hasBufferedLiveEvent"
  >;
  inboxPort: BrowserInboxPort;
  inboxRelay: string;
  makerIdentity: Pick<MakerIdentity, "listOrderAuthorities" | "useOrderSecretKey">;
  ensureRelayReady?: () => Promise<void>;
  now?: () => number;
  startSubscription?: StartSubscription;
  openProposal?: (
    event: NostrEvent,
    makerOrderSecretKey: Uint8Array,
    options: { now: number }
  ) => Promise<VerifiedInitialReserveProposal>;
  onChange?: (trade: PublicTradeView) => void;
  onMakerAccepted?: (trade: PublicTradeView) => void;
  onRejectedProposal?: (proposal: VerifiedInitialReserveProposal) => Promise<void>;
  onError?: (message: string) => void;
  onMakerError?: (message: string) => void;
  wait?: (delayMs: number) => Promise<void>;
  profileInboxWait?: (profile: InboxWaitProfile) => void;
}

function messageOf(error: unknown): string {
  return publicErrorMessage(error);
}

const PEER_WAIT_MESSAGES = new Set([
  "No private trade message is available",
  "No next private trade message is available"
]);

const MAKER_PHASE_PROGRESS: Record<PublicTradeView["phase"], number> = {
  negotiating: 0,
  reserved: 10,
  base_locked: 20,
  quote_locked: 30,
  quote_claimed: 40,
  base_claimed: 50,
  waiting_quote_refund: 60,
  waiting_base_refund: 60,
  waiting_base_claim: 60,
  released: 70,
  filled: 70,
  frozen: 70
};

function makerProgress(trade: PublicTradeView): number {
  const pending = trade.pendingOrderPublication?.operation;
  const pendingProgress = pending === "reserve"
    ? 5
    : pending === "fill" || pending === "release"
      ? 55
      : 0;
  return Math.max(MAKER_PHASE_PROGRESS[trade.phase], pendingProgress);
}

export class BrowserTradeController {
  private readonly api: BrowserTradeControllerOptions["api"];
  private readonly sessions: BrowserTradeControllerOptions["sessions"];
  private readonly transport: BrowserTradeControllerOptions["transport"];
  private readonly inboxPort: BrowserTradeControllerOptions["inboxPort"];
  private readonly inboxRelay: string;
  private readonly makerIdentity: BrowserTradeControllerOptions["makerIdentity"];
  private readonly ensureRelayReady: (() => Promise<void>) | undefined;
  private readonly now: NonRegressingUnixClock;
  private readonly startSubscription: StartSubscription;
  private readonly openProposal: NonNullable<
    BrowserTradeControllerOptions["openProposal"]
  >;
  private readonly onChange: (trade: PublicTradeView) => void;
  private readonly onMakerAccepted: (trade: PublicTradeView) => void;
  private readonly onRejectedProposal: BrowserTradeControllerOptions["onRejectedProposal"];
  private readonly onError: (message: string) => void;
  private readonly onMakerError: (message: string) => void;
  private readonly wait: (delayMs: number) => Promise<void>;
  private readonly profileInboxWait: ((profile: InboxWaitProfile) => void) | undefined;
  private readonly subscriptions = new Map<string, TradeSubscription>();
  private readonly pendingCloses = new Map<string, ReturnType<typeof globalThis.setTimeout>>();
  private readonly settlementRuns = new Map<string, Promise<RunUntilSettledResult>>();
  private readonly settlementSignals = new Map<string, number>();
  private readonly settlementWaiters = new Map<string, Set<() => void>>();
  private readonly backgroundSettlementRuns = new Set<string>();
  private readonly makerSettlementOrders = new Map<string, string>();
  private readonly subscriptionReconnects = new Map<string, Promise<void>>();
  private makerSubscriptionKeys = new Set<string>();
  private readonly subscriptionStarts = new Map<string, Promise<void>>();
  private subscriptionGeneration = 0;

  constructor(options: BrowserTradeControllerOptions) {
    this.api = options.api;
    this.sessions = options.sessions;
    this.transport = options.transport;
    this.inboxPort = options.inboxPort;
    this.inboxRelay = options.inboxRelay;
    this.makerIdentity = options.makerIdentity;
    this.ensureRelayReady = options.ensureRelayReady;
    this.now = nonRegressingUnixClock(options.now);
    this.startSubscription = options.startSubscription ?? startTradeSubscription;
    this.openProposal = options.openProposal ??
      ((event, secretKey, openOptions) =>
        unwrapInitialReserveProposalForMaker(event, secretKey, openOptions));
    this.onChange = options.onChange ?? (() => undefined);
    this.onRejectedProposal = options.onRejectedProposal;
    this.onMakerAccepted = options.onMakerAccepted ?? (() => undefined);
    this.onError = message => options.onError?.(publicErrorMessage(message));
    this.onMakerError = message => (options.onMakerError ?? this.onError)(publicErrorMessage(message));
    this.wait = options.wait ?? ((delayMs) =>
      new Promise((resolve) => globalThis.setTimeout(resolve, delayMs)));
    this.profileInboxWait = options.profileInboxWait;
  }

  listTrades(): Promise<PublicTradeView[]> {
    return this.api.listTrades();
  }

  getTrade(sessionId: string): Promise<PublicTradeView | undefined> {
    return this.api.getTrade(sessionId);
  }

  async takeOrder(input: TakeOrderInput): Promise<PublicTradeView> {
    const trade = await this.api.takeOrder(input);
    try {
      if (this.isActive(trade)) await this.ensureSessionSubscription(trade.sessionId);
    } catch (error) {
      this.onError(messageOf(error));
    }
    this.onChange(trade);
    return trade;
  }

  async advanceTrade(sessionId: string): Promise<PublicTradeView> {
    const trade = await this.api.advanceTrade(sessionId);
    this.syncSessionSubscription(trade);
    this.onChange(trade);
    return trade;
  }

  async resume(): Promise<PublicTradeView[]> {
    const trades = await this.api.listTrades();
    const makerWinners = this.makerSettlementWinners(trades);
    for (const trade of trades) {
      this.syncSessionSubscription(trade,
        trade.role === "maker" ? this.onMakerError : this.onError);
      if (makerWinners.has(trade.sessionId)) {
        this.startSettlementInBackground(trade);
      } else if (trade.role === "taker" && this.isActive(trade)) {
        this.startSettlementInBackground(trade);
      }
    }
    return trades;
  }

  runUntilSettled(
    sessionId: string,
    reportError: (message: string) => void = this.onError
  ): Promise<RunUntilSettledResult> {
    const existing = this.settlementRuns.get(sessionId);
    if (existing !== undefined) return existing;
    let run!: Promise<RunUntilSettledResult>;
    run = this.driveUntilSettled(sessionId, message => reportError(publicErrorMessage(message))).finally(() => {
      if (this.settlementRuns.get(sessionId) === run) {
        this.settlementRuns.delete(sessionId);
      }
    });
    this.settlementRuns.set(sessionId, run);
    return run;
  }

  private async driveUntilSettled(
    sessionId: string,
    reportError: (message: string) => void
  ): Promise<RunUntilSettledResult> {
    let current = await this.api.getTrade(sessionId);
    if (current === undefined) throw new Error("Trade session does not exist");
    this.syncSessionSubscription(current, reportError);
    const checkpoints: RedactedTradeCheckpoint[] = [];
    const record = (trade: PublicTradeView): void => {
      const latest = checkpoints.at(-1);
      if (latest?.revision === trade.revision) return;
      checkpoints.push({
        revision: trade.revision,
        phase: trade.phase,
        role: trade.role
      });
    };
    record(current);
    let actions = 0;
    let idlePolls = 0;
    while (current.phase !== "filled") {
      if ((current.phase === "frozen" && !current.recoveryRequired) || current.phase === "released") {
        throw new Error(`Trade stopped in terminal phase ${current.phase}`);
      }
      if (actions >= 200) {
        throw new Error("Trade did not settle within 200 coordinator actions");
      }
      const observedSignal = this.settlementSignals.get(sessionId) ?? 0;
      await this.waitForLiveInboxEvent(sessionId, observedSignal);
      try {
        const previousRevision = current.revision;
        current = await this.api.advanceTrade(sessionId);
        this.syncSessionSubscription(current, reportError);
        this.onChange(current);
        record(current);
        if (current.revision === previousRevision) {
          // A refund deadline can be minutes away. Idle checkpoints consume no
          // action budget, and the watchdog wakes us even without a peer event.
          await this.waitForSettlementSignal(sessionId, observedSignal);
          continue;
        }
        actions += 1;
        idlePolls = 0;
      } catch (error) {
        const recovering = ["waiting_base_refund", "waiting_quote_refund", "waiting_base_claim"].includes(current.phase) ||
          error instanceof TradeRecoveryPendingError || (error instanceof PublicOperationError && error.code === "recovery_pending");
        if (!recovering && !(error instanceof TradeRecoveryPendingError) &&
          !(error instanceof PublicOperationError && error.code === "recovery_pending") && !PEER_WAIT_MESSAGES.has(messageOf(error))) {
          throw error;
        }
        idlePolls += 1;
        if (idlePolls >= 2_400) {
          throw new Error(recovering
            ? "Trade recovery did not finish before the agent deadline; its checkpoints remain saved"
            : "Trade peer did not respond before the agent deadline");
        }
        await this.waitForSettlementSignal(sessionId, observedSignal);
        const observed = await this.api.getTrade(sessionId);
        if (observed === undefined) {
          throw new Error("Trade session disappeared while settling");
        }
        current = observed;
        record(current);
        this.syncSessionSubscription(current, reportError);
      }
    }
    return Object.freeze({
      sessionId,
      finalPhase: "filled" as const,
      checkpoints: Object.freeze(checkpoints.map((checkpoint) =>
        Object.freeze({ ...checkpoint })
      ))
    });
  }

  private syncSessionSubscription(
    trade: PublicTradeView,
    reportError: (message: string) => void = this.onError
  ): void {
    const { sessionId } = trade;
    const key = `session:${sessionId}`;
    if (!this.isActive(trade)) {
      this.settlementSignals.delete(sessionId);
      if (this.pendingCloses.has(key) ||
          (!this.subscriptions.has(key) && !this.subscriptionStarts.has(key))) return;
      // Keep the existing AUTH session only. Never open one for old history.
      const timer = globalThis.setTimeout(() => {
        this.pendingCloses.delete(key);
        this.subscriptionStarts.delete(key);
        this.subscriptions.get(key)?.stop();
        this.subscriptions.delete(key);
      }, inboxCloseDelayMs());
      this.pendingCloses.set(key, timer);
      return;
    }
    this.cancelPendingClose(key);
    void this.ensureSessionSubscription(sessionId).catch((error: unknown) => {
      reportError(messageOf(error));
    });
  }

  private cancelPendingClose(key: string): void {
    const timer = this.pendingCloses.get(key);
    if (timer === undefined) return;
    globalThis.clearTimeout(timer);
    this.pendingCloses.delete(key);
  }

  private makerSettlementWinners(trades: PublicTradeView[]): Set<string> {
    const winners = new Map<string, PublicTradeView>();
    for (const trade of trades) {
      if (trade.role !== "maker" || !this.isActive(trade)) continue;
      const current = winners.get(trade.orderAddress);
      if (
        current === undefined ||
        makerProgress(trade) > makerProgress(current) ||
        (makerProgress(trade) === makerProgress(current) &&
          (trade.updatedAt > current.updatedAt ||
            (trade.updatedAt === current.updatedAt &&
              trade.createdAt > current.createdAt)))
      ) {
        winners.set(trade.orderAddress, trade);
      }
    }
    return new Set([...winners.values()].map((trade) => trade.sessionId));
  }

  private isActive(trade: PublicTradeView): boolean {
    return (
      trade.phase !== "filled" &&
      (trade.phase !== "frozen" || trade.recoveryRequired === true) &&
      trade.phase !== "released"
    );
  }

  private startSettlementInBackground(trade: PublicTradeView): void {
    if (!this.isActive(trade)) return;
    if (
      this.backgroundSettlementRuns.has(trade.sessionId) ||
      (trade.role === "maker" &&
        this.makerSettlementOrders.has(trade.orderAddress))
    ) return;
    const reportError = trade.role === "maker"
      ? this.onMakerError
      : this.onError;
    this.backgroundSettlementRuns.add(trade.sessionId);
    if (trade.role === "maker") {
      this.makerSettlementOrders.set(trade.orderAddress, trade.sessionId);
    }
    const run = this.runUntilSettled(trade.sessionId, reportError);
    void run
      .catch((error: unknown) => {
        reportError(messageOf(error));
      })
      .finally(() => {
        this.backgroundSettlementRuns.delete(trade.sessionId);
        if (
          this.makerSettlementOrders.get(trade.orderAddress) === trade.sessionId
        ) {
          this.makerSettlementOrders.delete(trade.orderAddress);
        }
      });
  }

  private async startWinningMakerSettlement(orderAddress: string): Promise<void> {
    const trades = await this.api.listTrades();
    const winnerIds = this.makerSettlementWinners(trades);
    const winner = trades.find(
      (trade) =>
        trade.orderAddress === orderAddress &&
        winnerIds.has(trade.sessionId)
    );
    if (winner === undefined) return;
    await this.ensureSessionSubscription(winner.sessionId);
    this.startSettlementInBackground(winner);
  }

  async enableMaker(): Promise<MakerInboxStatus> {
    await this.ensureRelayReady?.();
    const authorities = await this.makerIdentity.listOrderAuthorities();
    const orderIds = [...authorities.keys()].sort();
    const makerSubscriptionKeys = new Set(
      orderIds.map((orderId) =>
        `maker-order-key:${orderId}`
      )
    );
    for (const key of this.makerSubscriptionKeys) {
      if (makerSubscriptionKeys.has(key)) continue;
      this.subscriptions.get(key)?.stop();
      this.subscriptions.delete(key);
    }
    this.makerSubscriptionKeys = makerSubscriptionKeys;
    await Promise.all(orderIds.map(async (orderId) => {
      const makerPubkey = authorities.get(orderId)!;
      const subscriptionKey = `maker-order-key:${orderId}`;
      await this.startSubscriptionOnce(subscriptionKey, () =>
        this.makerIdentity.useOrderSecretKey(orderId, async (secretKey) => {
        const subscription = await this.startSubscription({
          recipientPubkey: makerPubkey,
          recipientSecretKey: secretKey,
          inboxRelays: [this.inboxRelay],
          cursor: { since: Math.max(0, this.now() - GIFT_WRAP_LOOKBACK) },
          port: this.inboxPort,
          now: this.now,
          onEvent: async (event) => {
            try {
              const proposal = await this.makerIdentity.useOrderSecretKey(orderId,
                (makerOrderSecretKey) => this.openProposal(
                  event,
                  makerOrderSecretKey,
                  { now: this.now() }
                )
              );
              const trade = await this.api.acceptReserveProposal(proposal).catch(async error => {
                await this.onRejectedProposal?.(proposal);
                throw error;
              });
              this.onMakerAccepted(trade);
              this.onChange(trade);
              await this.startWinningMakerSettlement(trade.orderAddress);
            } catch (error) {
              this.onMakerError(messageOf(error));
            }
          },
          onError: (error) => this.handleSubscriptionError(
            subscriptionKey,
            error,
            async () => {
              await this.enableMaker();
            },
            this.onMakerError
          )
        });
        // The persisted order identity lets startup retry this replaceable announcement.
        // Receiving is ready independently of public discovery.
        void this.makerIdentity.useOrderSecretKey(orderId, async key => {
          const registration = this.transport.createRegistration(key);
          await this.transport.publishRegistration(registration, key);
        }).catch(error => this.onMakerError(messageOf(error)));
        return subscription;
        })
      );
    }));
    return {
      makerPubkey: orderIds.length ? authorities.get(orderIds[0]!)! : "",
      inboxRelay: this.inboxRelay
    };
  }

  stop(): void {
    this.subscriptionGeneration += 1;
    for (const key of this.pendingCloses.keys()) this.cancelPendingClose(key);
    this.subscriptionStarts.clear();
    for (const subscription of this.subscriptions.values()) {
      subscription.stop();
    }
    this.subscriptions.clear();
    this.makerSubscriptionKeys.clear();
  }

  private async ensureSessionSubscription(sessionId: string): Promise<void> {
    const key = `session:${sessionId}`;
    await this.startSubscriptionOnce(key, async () => {
      const session = await this.sessions.get(sessionId);
      if (
        session === undefined ||
        session.phase === "filled" || session.phase === "released" ||
        (session.phase === "frozen" && !requiresFrozenRecovery(session)) ||
        session.privateState.inbox.status === "unregistered"
      ) return undefined;
      const secretKey = bytes(session.privateState.nostrPrivateKey);
      try {
        return await this.startSubscription({
          recipientPubkey: this.sessionPubkey(session),
          recipientSecretKey: secretKey,
          inboxRelays: session.privateState.inbox.inboxRelays,
          cursor: {
            since: Math.max(0, session.createdAt - GIFT_WRAP_LOOKBACK)
          },
          port: this.inboxPort,
          now: this.now,
          onEvent: async (event) => {
            try {
              const trade = await this.api.getTrade(sessionId);
              if (trade === undefined || !this.isActive(trade)) return;
              this.cancelPendingClose(key);
              this.transport.bufferLiveEvent(
                this.sessionPubkey(session),
                event
              );
              this.signalSettlement(sessionId);
              if (trade.role === "maker") {
                await this.startWinningMakerSettlement(trade.orderAddress);
              } else {
                this.startSettlementInBackground(trade);
              }
            } catch (error) {
              this.onError(messageOf(error));
            }
          },
          onError: (error) => this.handleSubscriptionError(
            key,
            error,
            () => this.ensureSessionSubscription(sessionId)
          )
        });
      } finally {
        secretKey.fill(0);
      }
    });
  }

  private signalSettlement(sessionId: string): void {
    this.settlementSignals.set(
      sessionId,
      (this.settlementSignals.get(sessionId) ?? 0) + 1
    );
    const waiters = this.settlementWaiters.get(sessionId);
    if (waiters === undefined) return;
    this.settlementWaiters.delete(sessionId);
    for (const resolve of waiters) resolve();
  }

  private async waitForSettlementSignal(
    sessionId: string,
    observedSignal: number
  ): Promise<void> {
    if ((this.settlementSignals.get(sessionId) ?? 0) !== observedSignal) return;
    let resolveSignal!: () => void;
    const signal = new Promise<void>((resolve) => {
      resolveSignal = resolve;
      const waiters = this.settlementWaiters.get(sessionId) ?? new Set();
      waiters.add(resolve);
      this.settlementWaiters.set(sessionId, waiters);
      if ((this.settlementSignals.get(sessionId) ?? 0) !== observedSignal) {
        resolve();
      }
    });
    const startedAt = performance.now();
    try {
      const outcome = await Promise.race([
        signal.then(() => "event" as const),
        this.wait(INBOX_BACKFILL_WATCHDOG_MS).then(() => "watchdog" as const)
      ]);
      try {
        this.profileInboxWait?.({
          sessionId,
          outcome,
          startedAt,
          endedAt: performance.now()
        });
      } catch {
        // Diagnostics must never change settlement behavior.
      }
    } finally {
      const waiters = this.settlementWaiters.get(sessionId);
      waiters?.delete(resolveSignal);
      if (waiters?.size === 0) this.settlementWaiters.delete(sessionId);
    }
  }

  private async waitForLiveInboxEvent(
    sessionId: string,
    observedSignal: number
  ): Promise<void> {
    const session = await this.sessions.get(sessionId);
    if (
      session === undefined ||
      nextCoordinatorAction(session, this.now(session.updatedAt)).kind !== "poll_inbox"
    ) return;
    if (this.transport.hasBufferedLiveEvent(this.sessionPubkey(session))) return;
    await this.waitForSettlementSignal(sessionId, observedSignal);
  }

  private startSubscriptionOnce(
    key: string,
    create: () => Promise<TradeSubscription | undefined>
  ): Promise<void> {
    if (this.subscriptions.has(key)) return Promise.resolve();
    const existing = this.subscriptionStarts.get(key);
    if (existing !== undefined) return existing;
    const generation = this.subscriptionGeneration;
    let start!: Promise<void>;
    start = (async () => {
      const subscription = await create();
      if (subscription === undefined) return;
      if (
        this.subscriptionGeneration !== generation ||
        this.subscriptionStarts.get(key) !== start ||
        this.subscriptions.has(key)
      ) {
        subscription.stop();
        return;
      }
      this.subscriptions.set(key, subscription);
    })().finally(() => {
      if (this.subscriptionStarts.get(key) === start) {
        this.subscriptionStarts.delete(key);
      }
    });
    this.subscriptionStarts.set(key, start);
    return start;
  }

  private handleSubscriptionError(
    key: string,
    error: TradeSubscriptionError,
    restart: () => Promise<void>,
    reportError: (message: string) => void = this.onError
  ): void {
    if (error.kind === "relay_start") return;
    if (error.kind !== "relay_closed") {
      reportError(publicErrorMessage(error.message));
      return;
    }
    if (this.pendingCloses.has(key)) {
      this.cancelPendingClose(key);
      this.subscriptions.get(key)?.stop();
      this.subscriptions.delete(key);
      this.subscriptionStarts.delete(key);
      return;
    }
    this.reconnectSubscription(key, restart, reportError);
  }

  private reconnectSubscription(
    key: string,
    restart: () => Promise<void>,
    reportError: (message: string) => void
  ): void {
    if (this.subscriptionReconnects.has(key)) return;
    const generation = this.subscriptionGeneration;
    let reconnect!: Promise<void>;
    reconnect = (async () => {
      const starting = this.subscriptionStarts.get(key);
      if (starting !== undefined) {
        await starting.catch(() => undefined);
      }
      if (this.subscriptionGeneration !== generation) return;
      this.subscriptions.get(key)?.stop();
      this.subscriptions.delete(key);
      let attempts = 0;
      while (this.subscriptionGeneration === generation) {
        if (attempts > 0) {
          await this.wait(Math.min(10_000, 250 * (2 ** Math.min(attempts, 5))));
          if (this.subscriptionGeneration !== generation) return;
        }
        try {
          await restart();
          return;
        } catch {
          attempts += 1;
          if (attempts === 4) {
            reportError("Inbox relay is unavailable; reconnecting automatically");
          }
        }
      }
    })().finally(() => {
      if (this.subscriptionReconnects.get(key) === reconnect) {
        this.subscriptionReconnects.delete(key);
      }
    });
    this.subscriptionReconnects.set(key, reconnect);
  }

  private sessionPubkey(session: TradeSession): string {
    const event = session.privateState.inbox.event;
    if (event === null || event.pubkey.length !== 64) {
      throw new Error("Registered trade inbox lacks its exact public key");
    }
    return event.pubkey;
  }
}
