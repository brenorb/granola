import { describe, expect, it, vi } from "vitest";
import { createOrderState, type OrderRecord } from "../order/model.js";
import { confirmTakeOrder } from "./trade-confirmation.js";
import { createSettlementPlan } from "../trade/model.js";

const market = { baseMint: "https://sat-mint.invalid", baseUnit: "sat", quoteMint: "https://usd-mint.invalid", quoteUnit: "usd" };
function order(side: "buy" | "sell" = "sell"): OrderRecord {
  return { address: "order-address", eventId: "ab".repeat(32), makerPubkey: "cd".repeat(32), verified: true,
    state: createOrderState({ orderId: "11111111-1111-4111-8111-111111111111", createdAt: 1_800_000_000,
      side, baseUnit: "sat", quoteUnit: "usd", amount: "2000", priceCentsPerBtc: "4950000",
      offered: { unit: side === "sell" ? "sat" : "usd", mint: side === "sell" ? market.baseMint : market.quoteMint },
      requested: { unit: side === "sell" ? "usd" : "sat", acceptableMints: [side === "sell" ? market.quoteMint : market.baseMint] } }) };
}

describe("final take authorization", () => {
  it.each(["buy", "sell"] as const)("shows exact amounts, issuers and bounded policy for a %s order", side => {
    const current = order(side);
    const confirm = vi.fn((_message: string) => true);
    const intent = confirmTakeOrder(current, "2000", market, confirm);
    const message = confirm.mock.calls[0]![0];
    expect(message).toContain(`${side === "sell" ? "Buy" : "Sell"} 2000 SAT for exactly 99 USD cents`);
    for (const part of [market.baseMint, market.quoteMint, "10 minutes", "20 minutes", "30 minutes", "5 minutes", "2 minutes", "1 minute", "Mint fees are additional"]) expect(message).toContain(part);
    expect(intent).toEqual({ address: current.address, expectedProjectionId: current.eventId, expectedRevision: "0", fillBaseAmount: "2000" });
    const plan = createSettlementPlan({ localNow: 0, baseMintNow: 0, quoteMintNow: 0, orderExpiresAt: 1800 });
    expect([plan.shortLocktime, plan.longLocktime, plan.reservationExpiresAt, plan.refundGuardSeconds]).toEqual([600, 1200, 1800, 60]);
  });

  it("returns no executable intent when confirmation is dismissed", () => {
    expect(confirmTakeOrder(order(), "2000", market, () => false)).toBeUndefined();
  });

  it("confirms generic raw-unit amounts and price scale without BTC/USD labels", () => {
    const current = order();
    current.state.base_unit = current.state.offered.unit = "eur";
    current.state.quote_unit = current.state.requested.unit = "usdt";
    const genericMarket = { ...market, baseUnit: "eur", quoteUnit: "usdt" };
    const confirm = vi.fn((_message: string) => true);
    expect(confirmTakeOrder(current, "2000", genericMarket, confirm)).toBeDefined();
    const message = confirm.mock.calls[0]![0];
    expect(message).toContain("2000 eur atoms for exactly 99 usdt atoms");
    expect(message).toContain("4950000 usdt atoms per 100000000 eur atoms");
    expect(message).not.toMatch(/SAT|USD cents|BTC/);
  });

  it("binds the request to the displayed snapshot even if the live record changes", () => {
    const current = order();
    const before = structuredClone(current);
    const intent = confirmTakeOrder(current, "2000", market, () => {
      current.eventId = "ef".repeat(32); current.state.revision = "1"; current.state.price_cents_per_btc = "9900000";
      return true;
    });
    expect(intent?.expectedProjectionId).toBe(before.eventId);
    expect(intent?.expectedRevision).toBe(before.state.revision);
  });
});
