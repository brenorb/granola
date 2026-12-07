import { describe, expect, it, vi } from "vitest";
import { TradeRecoveryPendingError } from "../trade/model.js";
import { PUBLIC_ERROR_MESSAGES } from "./public-error-messages.js";
import { PublicOperationError, UNKNOWN_PUBLIC_ERROR, protectPublicMethods, publicErrorMessage, publicOperation } from "./public-error.js";

const marker = "offline-private-error-sentinel";

describe("public error containment", () => {
  it.each([marker, new Error(marker), { detail: marker }])("redacts unknown thrown values", error => {
    expect(publicErrorMessage(error)).toBe(UNKNOWN_PUBLIC_ERROR);
  });

  it("never invokes an untrusted message getter or string conversion", () => {
    const getter = vi.fn(() => { throw new Error(marker); });
    const error = new Error();
    Object.defineProperty(error, "message", { get: getter });
    expect(publicErrorMessage(error)).toBe(UNKNOWN_PUBLIC_ERROR);
    expect(publicErrorMessage({ toString: getter })).toBe(UNKNOWN_PUBLIC_ERROR);
    expect(getter).not.toHaveBeenCalled();
    expect(publicErrorMessage(new Proxy({}, { getPrototypeOf: () => { throw new Error(marker); } }))).toBe(UNKNOWN_PUBLIC_ERROR);
    expect(publicErrorMessage(marker.repeat(10_000))).toBe(UNKNOWN_PUBLIC_ERROR);
  });

  it("accepts only exact approved messages and discards causes, extra fields and original stacks", async () => {
    const allowed = "Wallet revision changed; reload before retrying";
    expect(publicErrorMessage(`${allowed}: ${marker}`)).toBe(UNKNOWN_PUBLIC_ERROR);
    const raw = Object.assign(new Error(allowed, { cause: new Error(marker) }), { detail: marker, input: marker });
    raw.stack = marker;
    const operation = publicOperation(async () => { throw raw; });
    const error = await operation.catch(value => value as PublicOperationError);
    expect(error.message).toBe(allowed);
    expect(error).not.toBe(raw);
    expect("cause" in error).toBe(false);
    expect("detail" in error).toBe(false);
    expect("input" in error).toBe(false);
    expect(String(error.stack).includes(marker)).toBe(false);
    expect(JSON.stringify(error).includes(marker)).toBe(false);
  });

  it("protects both synchronous calls and asynchronous rejections without changing successful results or this binding", async () => {
    class Boundary {
      private readonly value = 42;
      constructor() { protectPublicMethods<Boundary>(this, { sync: true, async: true, success: true }); }
      sync(): never { throw new Error(marker); }
      async async(): Promise<never> { throw new Error(marker); }
      success(): number { return this.value; }
    }
    const api = new Boundary();
    expect(api.success()).toBe(42);
    expect(() => api.sync()).toThrow(UNKNOWN_PUBLIC_ERROR);
    await expect(api.async()).rejects.toThrow(UNKNOWN_PUBLIC_ERROR);
  });

  it("preserves the recovery-pending code without retaining the original error", async () => {
    const raw = new TradeRecoveryPendingError();
    const error = await publicOperation(async () => { throw raw; }).catch(value => value as PublicOperationError);
    expect(error).toBeInstanceOf(PublicOperationError);
    expect(error.code).toBe("recovery_pending");
    expect(error).not.toBe(raw);
  });

  it("keeps the approved catalog free of encoded private-material fixtures", () => {
    for (const message of PUBLIC_ERROR_MESSAGES) {
      expect(/nsec1|cashu[AB][a-zA-Z0-9_-]{20}|[a-f0-9]{64}/.test(message)).toBe(false);
    }
  });

  it.each(["Private storage migration conflict; preserve this profile", "Private storage migration requires atomic cleanup"])(
    "shows actionable migration errors without private details: %s", async message => {
      const error = await publicOperation(async () => { throw new Error(message, { cause: new Error(marker) }); })
        .catch(value => value as PublicOperationError);
      expect(error.message).toBe(message);
      expect("cause" in error).toBe(false);
      expect(publicErrorMessage(`${message}: ${marker}`)).toBe(UNKNOWN_PUBLIC_ERROR);
    }
  );
});
