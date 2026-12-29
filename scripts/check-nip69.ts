/** Manual interop with an empty disposable loopback relay only. */
import { Relay } from "nostr-tools/relay";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { createOrderState } from "../src/order/model.js";
import { createProjectionTemplate, type NostrEvent, type UnsignedNostrEvent } from "../src/order/events.js";
import { publishDiscovery, resolveDiscovery } from "../src/order/nip69.js";

const url = "ws://127.0.0.1:48971";
const relay = await Relay.connect(url, { enableReconnect: false });
const now = Math.floor(Date.now() / 1000);
const mint = "https://mint.example";
const wanted = new Map<string, NostrEvent>();
const receipts: string[] = [];
try {
  for (const amount of ["2000", "2001"]) {
    const key = generateSecretKey();
    try {
      const author = getPublicKey(key);
      const state = createOrderState({
        orderId: crypto.randomUUID(), createdAt: now, expiresAt: now + 300,
        baseUnit: "sat", quoteUnit: "usd", amount, priceCentsPerBtc: "5050000", side: "sell",
        offered: { unit: "sat", mint }, requested: { unit: "usd", acceptableMints: [mint] }
      });
      const source = finalizeEvent(await createProjectionTemplate(state, author), key);
      if (source.pubkey !== author) throw new Error("Wrong test signer");
      await relay.publish(source);
      receipts.push(source.id);
      const signer = { sign: async (template: UnsignedNostrEvent) => finalizeEvent(template, key) };
      const transport = {
        async publish(event: NostrEvent, beforeSend?: () => void) {
          beforeSend!();
          await relay.publish(event);
          receipts.push(event.id);
          return [{ relay: url, ok: true, message: "accepted" }];
        }
      };
      const scope = { current: () => ({ eventId: source.id, testnetMint: mint }), now: () => now };
      if (amount === "2000") {
        wanted.set(author, source);
        await publishDiscovery(source, signer, transport, scope);
      } else {
        try {
          await publishDiscovery(source, signer, transport, scope);
          throw new Error("Unexpected publish");
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "Inexact discovery amount") throw error;
        }
      }
    } finally { key.fill(0); }
  }

  const results: NostrEvent[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Relay timeout")), 5000);
    relay.subscribe([{ kinds: [38383], "#f": ["USD"], "#s": ["pending"], "#z": ["order"] }], {
      onevent: event => results.push(event),
      oneose: () => { clearTimeout(timer); resolve(); }
    });
  });
  if (results.length !== 1 || receipts.length !== 3) throw new Error("Wrong discovery count");
  const event = results[0]!;
  const projection = wanted.get(event.pubkey);
  if (!projection) throw new Error("Incompatible order advertised");
  await resolveDiscovery(event, projection, {
    current: () => ({ eventId: projection.id, testnetMint: mint }), now: () => now
  });
  console.log({ url, acknowledged: receipts, discovered: results.length });
} finally { relay.close(); }
