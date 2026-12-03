import { Amount, getEncodedToken } from "@cashu/cashu-ts";
import { describe, expect, it, vi } from "vitest";
import { assertTokenDecodeBudget, TOKEN_DECODE_LIMIT } from "./token-budget.js";
import { CashuClient } from "./client.js";

const jsonToken = (text: string) => "cashuA" + btoa(text);
const cborToken = (bytes: number[]) => "cashuB" + btoa(String.fromCharCode(...bytes));

describe("token decoding resource boundary", () => {
  it.each(["", "cashu://", "web+cashu://", "cashu:"])("accepts SDK tokens with supported URI prefixes (%s)", prefix => {
    const token = getEncodedToken({ mint: "https://mint.example", unit: "sat", proofs: [{
      amount: Amount.from("9007199254740993"), id: "01" + "23".repeat(32),
      secret: "synthetic-token-budget", C: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
    }] });
    expect(() => assertTokenDecodeBudget(prefix + token)).not.toThrow();
    expect(new CashuClient().inspectToken(prefix + token).amount).toBe("9007199254740993");
  });

  it.each([
    () => "x".repeat(TOKEN_DECODE_LIMIT + 1),
    () => jsonToken("[".repeat(65) + "0" + "]".repeat(65)),
    () => jsonToken("1".repeat(33)),
    () => jsonToken(JSON.stringify(Array(4097).fill(0))),
    () => jsonToken(JSON.stringify("x".repeat(65537))),
    () => cborToken([...Array(65).fill(0x81), 0]),
    () => cborToken([0x9b, ...Array(8).fill(0xff)]), // Declared array size must not allocate.
    () => cborToken([0x7b, ...Array(8).fill(0xff)]), // Declared text size must not allocate.
    () => cborToken([0x82, 0]), // Truncated array.
    () => cborToken([0, 0]), // Trailing second root.
    () => cborToken([0x9f, 0xff]) // Unsupported indefinite arrays.
  ])("rejects excessive or invalid framing before invoking SDK decode or mint I/O (%#)", make => {
    const client = new CashuClient();
    expect(() => client.inspectToken(make())).toThrow("Resource limit");
  });

  it("retains full-width CBOR integer framing without converting it through Number", () => {
    expect(() => assertTokenDecodeBudget(cborToken([0x1b, ...Array(8).fill(0xff)]))).not.toThrow();
  });

  it("preserves exact large JSON integer amounts through the SDK after the framing check", () => {
    const text = JSON.stringify({ unit: "sat", token: [{ mint: "https://mint.example", proofs: [{
      amount: "9007199254740993", id: "00deadbeefcafeee", secret: "synthetic-json-budget",
      C: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
    }] }] }).replace('"amount":"9007199254740993"', '"amount":9007199254740993');
    expect(new CashuClient().inspectToken(jsonToken(text)).amount).toBe("9007199254740993");
  });

  it("rejects a new oversized import before wallet acquisition or checkpoint preparation", async () => {
    const wallet = vi.fn();
    const savePrepared = vi.fn();
    const client = new CashuClient();
    Object.assign(client, { wallet });
    await expect(client.receiveToken("x".repeat(TOKEN_DECODE_LIMIT + 1), { savePrepared })).rejects.toThrow("Resource limit");
    expect(wallet).not.toHaveBeenCalled();
    expect(savePrepared).not.toHaveBeenCalled();
  });
});
