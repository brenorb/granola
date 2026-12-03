import { describe, expect, it } from "vitest";
import { createOrderState, PublicOperationError } from "../index.js";

describe("standalone SDK function errors", () => {
  it("discards a URL parser's attached input field at the exported boundary", () => {
    const marker = "cashuBoffline-private-wrong-field-sentinel";
    let captured: unknown;
    try {
      createOrderState({ orderId: "11111111-1111-4111-8111-111111111111", createdAt: 1_800_000_000,
        side: "sell", baseUnit: "sat", quoteUnit: "usd", amount: "1000", priceCentsPerBtc: "2000000",
        offered: { unit: "sat", mint: marker }, requested: { unit: "usd", acceptableMints: ["https://mint.invalid"] } });
    } catch (error) { captured = error; }
    expect(captured).toBeInstanceOf(PublicOperationError);
    expect("input" in (captured as Error)).toBe(false);
    expect("cause" in (captured as Error)).toBe(false);
    expect(JSON.stringify(captured).includes(marker)).toBe(false);
    expect(String((captured as Error).stack).includes(marker)).toBe(false);
  });
});
