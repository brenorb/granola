import { describe, expect, it } from "vitest";

import {
  createSettlementPlan,
  assertAcceptedSettlementPlan,
  settlementAmounts
} from "./model.js";

describe("Granola settlement model", () => {
  it("bounds accepted deadlines to the saved order and negotiation horizon", () => {
    const plan = createSettlementPlan({ localNow: 100, baseMintNow: 100, quoteMintNow: 100, orderExpiresAt: 4000 });
    const input = { now: 130, createdAt: 100, proposedAnchor: 100, orderExpiresAt: 4000 };
    expect(() => assertAcceptedSettlementPlan(plan, input)).not.toThrow();
    for (const offset of [31_536_000, 301, -31]) {
      const shifted = Object.fromEntries(Object.entries(plan).map(([key, value]) =>
        [key, key === "refundGuardSeconds" ? value : value + offset])) as unknown as typeof plan;
      expect(() => assertAcceptedSettlementPlan(shifted, input)).toThrow(/policy/);
    }
    expect(() => assertAcceptedSettlementPlan(plan, { ...input, orderExpiresAt: 1899 })).toThrow(/policy/);
    expect(() => assertAcceptedSettlementPlan(plan, { ...input, now: plan.makerClaimCutoff })).toThrow(/policy/);
    const delayed = createSettlementPlan({ localNow: 401, baseMintNow: 401, quoteMintNow: 401, orderExpiresAt: 4000 });
    expect(() => assertAcceptedSettlementPlan(delayed, { ...input, now: 430 })).toThrow(/policy/);
  });
  it("derives asymmetric deadlines from the slowest accepted clock", () => {
    expect(createSettlementPlan({
      localNow: 1_700_000_000,
      baseMintNow: 1_700_000_012,
      quoteMintNow: 1_699_999_990,
      orderExpiresAt: 1_700_086_400
    })).toEqual({
      anchor: 1_700_000_012,
      shortLocktime: 1_700_000_612,
      makerClaimCutoff: 1_700_000_492,
      longLocktime: 1_700_001_212,
      takerClaimCutoff: 1_700_001_092,
      reservationExpiresAt: 1_700_001_812,
      refundGuardSeconds: 60
    });
  });

  it("fails closed on unsafe clocks or an order that expires too soon", () => {
    expect(() => createSettlementPlan({
      localNow: 100,
      baseMintNow: 131,
      quoteMintNow: 100,
      orderExpiresAt: 2_000
    })).toThrow("clock differs");

    expect(() => createSettlementPlan({
      localNow: 100,
      baseMintNow: 100,
      quoteMintNow: 100,
      orderExpiresAt: 1_899
    })).toThrow("order expires before");
  });

  it("computes truncated integer quote amounts without floating point", () => {
    expect(settlementAmounts({
      remainingBaseAmount: "20",
      fillBaseAmount: "20",
      priceCentsPerBtc: "5000000",
      execution: "all_or_none",
      minimumFillAmount: "20"
    })).toEqual({ base: "20", quote: "1" });

    expect(() => settlementAmounts({
      remainingBaseAmount: "20",
      fillBaseAmount: "19",
      priceCentsPerBtc: "5000000",
      execution: "all_or_none",
      minimumFillAmount: "20"
    })).toThrow("all-or-none");

    expect(settlementAmounts({
      remainingBaseAmount: "20",
      fillBaseAmount: "10",
      priceCentsPerBtc: "15000000",
      execution: "partial",
      minimumFillAmount: "5"
    })).toEqual({ base: "10", quote: "1" });

    expect(settlementAmounts({
      remainingBaseAmount: "200",
      fillBaseAmount: "200",
      priceCentsPerBtc: "4950000",
      execution: "all_or_none",
      minimumFillAmount: "200"
    })).toEqual({ base: "200", quote: "9" });
  });

});
