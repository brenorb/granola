import { describe, expect, it, vi } from "vitest";
import { decode } from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { createProjectionTemplate, type NostrEvent, type UnsignedNostrEvent } from "./events.js";
import { cancelOrder, createOrderState, fillOrder, reserveOrder, type OrderState } from "./model.js";
import { publishDiscovery, resolveDiscovery } from "./nip69.js";

const mint = "https://mint.example";
const now = 1_800_000_000;
const input = {
  orderId: "11111111-1111-4111-8111-111111111111",
  createdAt: now, expiresAt: now + 100, side: "sell" as const,
  baseUnit: "sat", quoteUnit: "usd", amount: "2000", priceCentsPerBtc: "5050000",
  offered: { unit: "sat", mint }, requested: { unit: "usd", acceptableMints: [mint] }
};

async function fixture(state: OrderState = createOrderState(input), timestamp = now) {
  const key = generateSecretKey();
  const pubkey = getPublicKey(key);
  const source = finalizeEvent(await createProjectionTemplate(state, pubkey, timestamp), key);
  const sign = vi.fn(async (template: UnsignedNostrEvent) => finalizeEvent(template, key));
  const head = { eventId: source.id, testnetMint: mint };
  const scope = { current: () => head, now: () => timestamp };
  const publish = vi.fn(async (_event: NostrEvent, guard?: () => void) => { guard?.(); return []; });
  const send = () => publishDiscovery(source, { sign }, { publish }, scope);
  return { source, sign, publish, scope, head, send };
}

describe("NIP-69 discovery", () => {
  it("does nothing by default and resolves the signed mirror to the same order", async () => {
    const f = await fixture();
    await publishDiscovery(f.source, f, f);
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    await f.send();
    const event = f.publish.mock.calls[0]![0];
    expect(event.kind).toBe(38383);
    const tags = Object.fromEntries(event.tags);
    expect(tags).toMatchObject({ k: "sell", s: "pending", amt: "2000", fa: "1.01", f: "USD" });
    expect(decode(tags.source.slice(6)).data).toMatchObject({
      kind: 30078, identifier: "granola:order:v1:" + input.orderId, pubkey: f.source.pubkey
    });
    expect((await resolveDiscovery(event, f.source, f.scope)).eventId).toBe(f.source.id);
    f.head.eventId = "b".repeat(64);
    await expect(resolveDiscovery(event, f.source, f.scope)).rejects.toThrow();
    await expect(f.send()).rejects.toThrow();
    expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it("maps maker buy, reservation, cancellation and completion without private fields", async () => {
    const buy = createOrderState({ ...input, side: "buy", offered: { unit: "usd", mint },
      requested: { unit: "sat", acceptableMints: [mint] } });
    const reservationId = "22222222-2222-4222-8222-222222222222";
    const held = reserveOrder(buy, { reservationId, amount: input.amount, acceptedAt: now + 1,
      expiresAt: now + 20, proposalEventId: "b".repeat(64), takerCommitment: "a".repeat(64) });
    const sold = fillOrder(held, { reservationId, amount: input.amount });
    for (const [order, status] of [[held, "in-progress"], [sold, "success"],
      [cancelOrder(buy), "canceled"]] as const) {
      const f = await fixture(order, now + 1);
      await f.send();
      const event = f.publish.mock.calls[0]![0];
      expect(Object.fromEntries(event.tags)).toMatchObject({ s: status, k: "buy" });
      expect(event.content).toBe("");
      for (const secret of [reservationId, "a".repeat(64), "b".repeat(64), mint]) {
        expect(JSON.stringify(event)).not.toContain(secret);
      }
    }
    const stale = await fixture(held, now + 1);
    stale.scope.now = () => now + 20;
    await expect(stale.send()).rejects.toThrow();
  });

  it("never signs incompatible markets, ambiguous mints, partial fills or rounded amounts", async () => {
    for (const state of [
      createOrderState({ ...input, amount: "2001" }),
      createOrderState({ ...input, execution: "partial", minimumFillAmount: "100" }),
      createOrderState({ ...input, quoteUnit: "eur", requested: { ...input.requested, unit: "eur" } }),
      ...[["https://other.example"], [mint, "https://other.example"]].map(acceptableMints =>
        createOrderState({ ...input, requested: { unit: "usd", acceptableMints } }))
    ]) {
      const f = await fixture(state);
      await expect(f.send()).rejects.toThrow();
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.publish).not.toHaveBeenCalled();
    }
  });

  it("rejects re-signed distortions and stale SDK verification flags", async () => {
    const f = await fixture();
    await f.send();
    const event = f.publish.mock.calls[0]![0];
    for (const tags of [event.tags.slice(1), [...event.tags, ["proof", "private"]],
      event.tags.map(tag => tag[0] === "fa" ? ["fa", "1.02"] : tag)]) {
      const changed = await f.sign({ kind: 38383, created_at: now, tags, content: "" });
      await expect(resolveDiscovery(changed, f.source, f.scope)).rejects.toThrow();
    }
    event.sig = "0".repeat(128);
    await expect(resolveDiscovery(event, f.source, f.scope)).rejects.toThrow();
    f.source.sig = "0".repeat(128);
    await expect(f.send()).rejects.toThrow();
    const other = await fixture();
    await expect(publishDiscovery(other.source, f, other, other.scope)).rejects.toThrow();
    expect(other.publish).not.toHaveBeenCalled();
  });

  it("rechecks head, scope and expiry after signing and on deferred dispatch", async () => {
    const f = await fixture();
    f.publish.mockImplementationOnce(async (_, guard) => {
      f.head.eventId = "c".repeat(64);
      guard!();
      return [];
    });
    await expect(f.send()).rejects.toThrow();
    const other = await fixture();
    const late = { sign: async (template: UnsignedNostrEvent) => {
      other.scope.now = () => input.expiresAt;
      return other.sign(template);
    } };
    await expect(publishDiscovery(other.source, late, other, other.scope)).rejects.toThrow();
    expect(other.publish).not.toHaveBeenCalled();
    const revoked = await fixture();
    revoked.head.testnetMint = "https://other.example";
    await expect(revoked.send()).rejects.toThrow();
  });
});
