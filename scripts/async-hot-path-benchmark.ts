import { generateSecretKey, getPublicKey, finalizeEvent } from "nostr-tools/pure";

import { NostrToolsInboxRelayPort, type InboxRelayConnection } from "../src/nostr/inbox-relay.js";
import { createInboxList, createNip42AuthEvent, probeInboxRelayLive, type InboxRelayPort } from "../src/nostr/inbox.js";
import { startTradeSubscription } from "../src/nostr/trade-subscription.js";
import { createProjectionTemplate, type NostrEvent } from "../src/order/events.js";
import { createOrderState } from "../src/order/model.js";
import { NostrOrderService, type OrderRelayPort, type OrderSigner } from "../src/order/service.js";

// Offline scheduling measurements. No keys, proofs, or events leave the process.
const delayMs = 20;
const delay = () => new Promise<void>(resolve => setTimeout(resolve, delayMs));
const now = 1_800_000_000;
const relay = "wss://benchmark.invalid";
const keys = Array.from({ length: 4 }, () => generateSecretKey());
const recipientKey = keys[0]!;
const senderKey = keys[1]!;
const otherKey = keys[2]!;
const signerKey = keys[3]!;
function check(condition: boolean): void {
  if (!condition) throw new Error("Offline benchmark result changed");
}
const recipient = getPublicKey(recipientKey);
const gift = finalizeEvent({
  kind: 1059, created_at: now,
  tags: [["p", recipient], ["expiration", String(now + 3600)]], content: "offline-probe"
}, signerKey);

async function measure(action: () => Promise<void>): Promise<{ medianMs: number; samplesMs: number[] }> {
  await action();
  const samplesMs: number[] = [];
  for (let index = 0; index < 7; index++) {
    const start = performance.now();
    await action();
    samplesMs.push(Number((performance.now() - start).toFixed(3)));
  }
  return { medianMs: [...samplesMs].sort((a, b) => a - b)[3]!, samplesMs };
}

try {
  const coldRelay = await measure(async () => {
    const connection: InboxRelayConnection = {
      onauth: undefined,
      async auth() { return "unused"; },
      async publish() { return "stored"; },
      subscribe() { throw new Error("unused"); },
      close() {}
    };
    const port = new NostrToolsInboxRelayPort(
      async () => { await delay(); return connection; },
      async () => {
        await delay();
        return new Response(JSON.stringify({ supported_nips: [17, 40, 42] }));
      }
    );
    check(await port.publish(relay, gift,
      async challenge => createNip42AuthEvent(relay, challenge, recipientKey, now)) === "stored");
    port.dispose();
  });

  const liveProbe = await measure(async () => {
    const stored: NostrEvent[] = [];
    const port: InboxRelayPort = {
      async info() { return { supportedNips: [17, 40, 42], authRequired: true }; },
      async publish(_relay, value, auth) {
        await delay();
        await auth("offline-challenge");
        stored.push(value);
        return "stored";
      },
      async query(_relay, filter, auth) {
        await delay();
        const authenticated = await auth("offline-challenge");
        const ids = filter.ids as string[];
        const target = (filter["#p"] as string[] | undefined)?.[0];
        if (target && target !== authenticated.pubkey) return [];
        return stored.filter(value => ids.includes(value.id));
      }
    };
    const result = await probeInboxRelayLive({
      relay, inboxList: createInboxList([relay], recipientKey, now), wrapper: gift,
      recipientProtocolSecretKey: recipientKey, senderProtocolSecretKey: senderKey,
      otherProtocolSecretKey: otherKey, port, now
    });
    check(result.listReadback && result.recipientReadback && result.otherKeyExcluded);
  });

  const subscriptions = await measure(async () => {
    let opened = 0;
    let closed = 0;
    const subscription = await startTradeSubscription({
      recipientPubkey: recipient, recipientSecretKey: recipientKey,
      inboxRelays: [relay, "wss://second.invalid", "wss://third.invalid"],
      cursor: { since: now }, now: () => now,
      onEvent() {}, onError() {},
      port: {
        async subscribe(_relay, _filter, auth) {
          await delay();
          check((await auth("offline-challenge")).pubkey === recipient);
          opened++;
          return { close() { closed++; } };
        }
      }
    });
    check(opened === 3);
    subscription.stop();
    check(closed === 3);
  });

  const market = {
    baseUnit: "sat", baseMint: "https://base.invalid",
    quoteUnit: "usd", quoteMint: "https://quote.invalid"
  };
  const signer: OrderSigner = {
    async publicKey() { return getPublicKey(signerKey); },
    async sign(template) { return finalizeEvent(template, signerKey); }
  };
  const events = await Promise.all(Array.from({ length: 500 }, async (_, index) => {
    const state = createOrderState({
      orderId: `${(index + 1).toString().padStart(8, "0")}-1111-4111-8111-111111111111`,
      createdAt: now - 100, expiresAt: now + 3600, side: "sell",
      baseUnit: "sat", quoteUnit: "usd",
      offered: { unit: "sat", mint: market.baseMint },
      requested: { unit: "usd", acceptableMints: [market.quoteMint] },
      amount: "100", priceCentsPerBtc: "200000000"
    });
    return finalizeEvent(await createProjectionTemplate(state, getPublicKey(signerKey)), signerKey);
  }));
  const orderBooks = [];
  for (const count of [50, 500]) {
    const relays: OrderRelayPort = {
      async publish() { return []; },
      async queryOrder() { return []; },
      async queryProjections() { return events.slice(0, count); }
    };
    orderBooks.push({ count, ...await measure(async () => {
      // Isolate parsing/index hashing from synchronous signature verification.
      const service = new NostrOrderService(signer, relays, () => true);
      const result = await service.loadBook(market, now);
      check(result.book.asks.length === count);
      check(result.rejected === 0);
    }) });
  }
  console.log(JSON.stringify({ delayMs, coldRelay, liveProbe, subscriptions, orderBooks }, null, 2));
} finally {
  for (const key of keys) key.fill(0);
}
