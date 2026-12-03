import { describe, expect, it, vi } from "vitest";
import { RESOURCE_LIMITS, ResourceLimitError, boundedJsonBytes, boundedTextBytes,
  CANONICAL_INTEGER_TEXT, POSITIVE_INTEGER_TEXT } from "./resource-limits.js";

describe("resource budgets", () => {
  it("counts UTF-8 bytes and JSON escaping before accepting text", () => {
    expect(boundedTextBytes("é", 2)).toBe(2);
    expect(() => boundedTextBytes("é", 1)).toThrow(ResourceLimitError);
    expect(() => boundedJsonBytes({ value: "\n".repeat(100) }, 150)).toThrow(ResourceLimitError);
  });
  it("bounds cycles, nesting and container fanout without recursive traversal", () => {
    const cyclic: unknown[] = []; cyclic.push(cyclic);
    expect(() => boundedJsonBytes(cyclic, 10000)).toThrow(ResourceLimitError);
    expect(() => boundedJsonBytes(Array(RESOURCE_LIMITS.containerItems + 1).fill(null), 10000)).toThrow(ResourceLimitError);
  });
  it("never invokes getters while checking a structured value", () => {
    const getter = vi.fn(() => "offline-private-marker");
    const value = Object.defineProperty({}, "value", { enumerable: true, get: getter });
    expect(() => boundedJsonBytes(value, 1000)).toThrow(ResourceLimitError);
    const array = Object.defineProperty(["placeholder"], 0, { get: getter });
    expect(() => boundedJsonBytes(array, 1000)).toThrow(ResourceLimitError);
    expect(getter).not.toHaveBeenCalled();
  });
  it("permits exact protocol integers but bounds their decimal work", () => {
    expect(boundedJsonBytes({ amount: 9007199254740993n }, 100)).toBeLessThan(100);
    expect(() => boundedJsonBytes({ amount: 10n ** 32n }, 100)).toThrow(ResourceLimitError);
  });
  it("bounds financial/counter strings without truncation or losing integer precision", () => {
    for (const pattern of [CANONICAL_INTEGER_TEXT, POSITIVE_INTEGER_TEXT]) {
      expect(pattern.test("9".repeat(RESOURCE_LIMITS.integerDigits))).toBe(true);
      expect(pattern.test("9".repeat(RESOURCE_LIMITS.integerDigits + 1))).toBe(false);
      expect(pattern.test("9".repeat(100_000))).toBe(false);
      for (const bad of ["01", "-1", "1.0", "1e3", "1\n"]) expect(pattern.test(bad)).toBe(false);
    }
    expect(CANONICAL_INTEGER_TEXT.test("0")).toBe(true);
    expect(POSITIVE_INTEGER_TEXT.test("0")).toBe(false);
  });
});
