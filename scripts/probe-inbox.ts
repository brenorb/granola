import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";

import { createInboxList, probeInboxRelayLive } from "../src/nostr/inbox.js";
import { NostrToolsInboxRelayPort } from "../src/nostr/inbox-relay.js";
import { TRADE_INBOX_RELAY as relay } from "../src/browser/trade-runtime.js";

// A random test event may happen to meet a relay's admission threshold.
// Require reliable delivery for ordinary signatures before testing readback.
const info = await fetch(relay.replace(/^wss:/, "https:"), {
  headers: { Accept: "application/nostr+json" }, signal: AbortSignal.timeout(8000)
});
if (!info.ok) throw new Error(`Inbox relay metadata unavailable (HTTP ${info.status})`);
const { limitation } = await info.json() as {
  limitation?: { min_pow_difficulty?: number; payment_required?: boolean };
};
if (limitation?.payment_required || (limitation?.min_pow_difficulty ?? 0) > 0) {
  throw new Error("Inbox relay requires payment or proof of work");
}

const now = Math.floor(Date.now() / 1000);
const recipientKey = generateSecretKey();
const senderKey = generateSecretKey();
const otherKey = generateSecretKey();
const wrapperKey = generateSecretKey();
const recipient = getPublicKey(recipientKey);
const inboxList = createInboxList([relay], recipientKey, now);
const wrapper = finalizeEvent({
  kind: 1059,
  created_at: now - 30,
  tags: [["p", recipient], ["expiration", String(now + 3_600)]],
  content: "granola encrypted inbox capability probe"
}, wrapperKey);

const result = await probeInboxRelayLive({
  relay,
  inboxList,
  wrapper,
  recipientProtocolSecretKey: recipientKey,
  senderProtocolSecretKey: senderKey,
  otherProtocolSecretKey: otherKey,
  port: new NostrToolsInboxRelayPort(),
  now
});

console.log(JSON.stringify({
  ...result,
  inboxListEventId: inboxList.id,
  giftWrapEventId: wrapper.id,
  recipientPubkey: recipient
}, null, 2));
