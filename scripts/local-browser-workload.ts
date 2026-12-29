import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { MakerIdentity } from "../src/nostr/identity.js";
import { createProjectionTemplate, type NostrEvent } from "../src/order/events.js";
import { createOrderState } from "../src/order/model.js";
import { NostrOrderService } from "../src/order/service.js";
import { EncryptedStorageDriver } from "../src/storage/encrypted-storage.js";
import { IndexedDbStorageDriver } from "../src/storage/wallet-repository.js";
import { createTakerSession } from "../src/trade/session-factory.js";
import { publicTradeView } from "../src/trade/session.js";
import { TradeSessionRepository } from "../src/storage/trade-session.js";
import * as activityUI from "../src/ui/activity-log.js";
import { renderTrades } from "../src/ui/trades.js";

async function time(action: () => Promise<void> | void) {
  await action();
  const samples = [];
  for (let i = 0; i < 7; ++i) {
    const start = performance.now();
    await action();
    samples.push(Number((performance.now() - start).toFixed(3)));
  }
  return { medianMs: [...samples].sort((a, b) => a - b)[3], samples };
}

async function run() {
  const now = 1_800_000_000;
  const market = { baseUnit: "sat", baseMint: "https://base.invalid", quoteUnit: "usd", quoteMint: "https://quote.invalid" };
  const driver = new IndexedDbStorageDriver("offline-history");
  const keys: Record<string, string> = {};
  const events: NostrEvent[] = [];
  for (let i = 0; i < 120; i++) {
    const key = generateSecretKey();
    try {
      const orderId = crypto.randomUUID();
      keys[orderId] = Array.from(key, n => n.toString(16).padStart(2, "0")).join("");
      const state = createOrderState({
        orderId, createdAt: now - 60, expiresAt: now + 3600, side: "sell",
        baseUnit: "sat", quoteUnit: "usd", offered: { unit: "sat", mint: market.baseMint },
        requested: { unit: "usd", acceptableMints: [market.quoteMint] },
        amount: "100", priceCentsPerBtc: "200000000"
      });
      events.push(finalizeEvent(await createProjectionTemplate(state, getPublicKey(key)), key));
    } finally { key.fill(0); }
  }
  await new EncryptedStorageDriver(driver, "granola-order-keys").set("granola.nostr.order-keys.v1", { version: 1, keys });
  const maker = new MakerIdentity(driver);
  const service = new NostrOrderService(maker, {
    async queryProjections() { return structuredClone(events); },
    async publish() { throw new Error("offline"); },
    async queryOrder() { throw new Error("offline"); }
  });
  const book = (await service.loadBook(market, now)).book;
  const bookRefresh = await time(async () => {
    const refreshed = (await service.loadBook(market, now)).book;
    if (refreshed.asks.length !== events.length || refreshed.bids.length) throw new Error("incorrect book");
  });
  const makerKeys = await time(async () => {
    if ((await maker.listPublicKeys()).length !== events.length) throw new Error("incorrect key count");
  });
  const sessions = await Promise.all(book.asks.map(order => createTakerSession({
    order, expectedOrderProjectionId: order.eventId, expectedOrderRevision: "0",
    fillBaseAmount: "100", market: { ...market, baseKeyset: "00deadbeefcafeee", quoteKeyset: "00deadbeefcafeff" },
    clocks: { localNow: now, baseMintNow: now, quoteMintNow: now }
  })));
  const trades = sessions.map(publicTradeView);
  for (const session of sessions.slice(1)) {
    session.phase = "frozen";
    session.privateState.transcript.choreography.phase = "failed";
  }
  const storage = new EncryptedStorageDriver(driver, "granola-trade-sessions");
  await storage.set("granola.trade-sessions.v2", { schema: "granola/trade-session-store/v1", sessions, takerStarts: [] });
  const journal = new TradeSessionRepository(driver);
  const sessionRead = await time(async () => {
    const id = sessions[0]!.sessionId;
    if ((await journal.get(id))?.sessionId !== id) throw new Error("missing session");
  });
  const cards = document.createElement("section");
  const activity = document.createElement("ol");
  document.body.append(cards, activity);
  const tradeRefresh = await time(() => {
    const current = structuredClone(trades);
    current[0]!.revision = ++trades[0]!.revision;
    current[0]!.phase = current[0]!.revision % 2 ? "reserved" : "negotiating";
    renderTrades(cards, current);
    if (cards.childElementCount !== trades.length) throw new Error("incorrect trade count");
  });
  // Exercise each checkout's actual page behavior with the same activity stream.
  const log = activityUI as {
    prependActivity?: (root: HTMLOListElement, entry: activityUI.ActivityEntry) => void;
    renderActivityLog?: (root: HTMLOListElement, entries: activityUI.ActivityEntry[]) => void;
  };
  const entries: activityUI.ActivityEntry[] = [];
  const activityLog = await time(() => {
    for (const trade of trades) {
      const entry = { at: now * 1000, label: "Protocol", title: "Trade state accepted",
        details: [{ label: "role", value: trade.role }, { label: "phase", value: trade.phase }] };
      if (log.prependActivity) log.prependActivity(activity, entry);
      else {
        entries.unshift(entry);
        entries.splice(100);
        log.renderActivityLog!(activity, entries);
      }
    }
    if (activity.childElementCount !== 100) throw new Error("incorrect activity count");
  });
  return { count: events.length, bookRefresh, makerKeys, sessionRead, tradeRefresh, activityLog };
}
Object.assign(window, { localBenchmark: run() });
