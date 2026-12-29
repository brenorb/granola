import { naddrEncode } from "nostr-tools/nip19";
import { verifyEvent } from "nostr-tools/pure";
import { eventBytes } from "../nostr/event-budget.js";
import { parseProjectionEvent, type NostrEvent, type UnsignedNostrEvent } from "./events.js";
import { isSupportedOrderTimestamp, type OrderRecord } from "./model.js";
import type { OrderRelayPort, OrderSigner } from "./service.js";

/** Read the latest verified projection and consent synchronously, including at dispatch.
 * Return undefined on unknown head, expired consent, or unconfirmed testnet mint policy. */
export interface DiscoveryScope {
  current(address: string): { eventId: string; testnetMint: string } | undefined;
  now(): number;
}

function snapshot(event: NostrEvent) {
  eventBytes(event);
  return structuredClone(event);
}

function mirror(record: OrderRecord, timestamp: number, scope: DiscoveryScope): UnsignedNostrEvent {
  const s = record.state;
  const current = scope.current(record.address);
  const now = scope.now();
  if (!current || current.eventId !== record.eventId ||
    !isSupportedOrderTimestamp(now) || !isSupportedOrderTimestamp(timestamp) ||
    timestamp > now || now >= s.expires_at) throw new Error("Stale or unauthorized discovery");
  if (s.base_unit !== "sat" || s.quote_unit !== "usd" || s.execution !== "all_or_none" ||
    s.status === "partially_filled" || s.status === "expired" ||
    s.offered.mint !== current.testnetMint || s.requested.acceptable_mints.length !== 1 ||
    s.requested.acceptable_mints[0] !== current.testnetMint ||
    (s.status === "reserved" && (s.reserved_amount !== s.original_amount ||
      s.reservation!.expires_at <= now || s.remaining_amount !== s.original_amount))) {
    throw new Error("Unsupported discovery terms");
  }
  // Refuse the fractional cents that ordinary Granola settlement would truncate.
  const product = BigInt(s.original_amount) * BigInt(s.price_cents_per_btc);
  if (product % 100_000_000n) throw new Error("Inexact discovery amount");
  const cents = product / 100_000_000n;
  const usd = String(cents / 100n) + "." + String(cents % 100n).padStart(2, "0");
  const status = { open: "pending", reserved: "in-progress", filled: "success", canceled: "canceled" }[s.status];
  const address = naddrEncode({
    kind: 30078, pubkey: record.makerPubkey, identifier: "granola:order:v1:" + s.order_id
  });
  return {
    kind: 38383, created_at: timestamp, content: "",
    tags: [
      ["d", s.order_id], ["k", s.side], ["f", "USD"], ["s", status],
      ["amt", s.original_amount], ["fa", usd], ["pm", "Cashu"], ["premium", "0"],
      ["network", "testnet"], ["layer", "cashu"], ["bond", "0"],
      ["expires_at", String(s.expires_at)], ["expiration", String(s.expires_at)],
      ["y", "granola"], ["z", "order"], ["source", "nostr:" + address], ["e", record.eventId]
    ]
  };
}

function check(event: NostrEvent, template: UnsignedNostrEvent, author: string) {
  if (event.pubkey !== author || event.kind !== template.kind ||
    event.created_at !== template.created_at || event.content !== "" ||
    JSON.stringify(event.tags) !== JSON.stringify(template.tags) ||
    !verifyEvent(structuredClone(event))) throw new Error("Invalid discovery mirror");
}

/** Resolve source first, then pass the latest canonical projection, never a cached mirror. */
export async function resolveDiscovery(candidate: NostrEvent, projection: NostrEvent, scope: DiscoveryScope) {
  const event = snapshot(candidate);
  const source = snapshot(projection);
  const record = await parseProjectionEvent(source, verifyEvent);
  check(event, mirror(record, source.created_at, scope), record.makerPubkey);
  return record;
}

/** Explicit opt-in only. No autonomous retries or new durable queue. */
export async function publishDiscovery(
  projection: NostrEvent, signer: Pick<OrderSigner, "sign">,
  relay: Pick<OrderRelayPort, "publish">, scope?: DiscoveryScope
) {
  if (!scope) return [];
  const source = snapshot(projection);
  const record = await parseProjectionEvent(source, verifyEvent);
  const expected = mirror(record, source.created_at, scope);
  const event = snapshot(await signer.sign(structuredClone(expected), record.state.order_id));
  check(event, expected, record.makerPubkey);
  const beforeSend = () => {
    mirror(record, source.created_at, scope);
  };
  beforeSend();
  return relay.publish(event, beforeSend);
}
