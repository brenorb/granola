import { describe, expect, it } from "vitest";
import { RESOURCE_LIMITS, ResourceLimitError } from "../core/resource-limits.js";
import type { NostrEvent } from "../order/events.js";
import { EventCollectionBudget, eventBytes, withinEventBudget } from "./event-budget.js";

function event(id = "ab".repeat(32)): NostrEvent {
  return { id, pubkey: "cd".repeat(32), sig: "ef".repeat(64), kind: 1059, created_at: 1_800_000_000,
    content: "offline-opaque-envelope", tags: [["p", "12".repeat(32)]] };
}

describe("Nostr event budgets", () => {
  it.each(["content", "tags", "tag value", "extra field"])("rejects oversized %s before cloning or crypto", field => {
    const value = event();
    if (field === "content") value.content = "x".repeat(RESOURCE_LIMITS.eventContentBytes + 1);
    if (field === "tags") value.tags = Array.from({ length: RESOURCE_LIMITS.eventTags + 1 }, () => ["x"]);
    if (field === "tag value") value.tags = [["x", "x".repeat(RESOURCE_LIMITS.urlCharacters + 1)]];
    if (field === "extra field") Object.assign(value, { unexpected: ["opaque"] });
    expect(withinEventBudget(value)).toBe(false);
  });
  it("enforces independent count and aggregate byte ceilings", () => {
    const count = new EventCollectionBudget(1, 10000);
    expect(count.add(event())).toBe(true);
    expect(count.add(event())).toBe(false);
    expect(() => count.add(event("12".repeat(32)))).toThrow(ResourceLimitError);
    const bytes = new EventCollectionBudget(100, eventBytes(event()));
    bytes.add(event());
    expect(() => bytes.add(event("34".repeat(32)))).toThrow(ResourceLimitError);
  });
  it("counts unverified duplicate IDs without masking a valid later readback", () => {
    const budget = new EventCollectionBudget(2, 10000, false);
    expect(budget.add({ ...event(), content: "tampered" })).toBe(true);
    expect(budget.add(event())).toBe(true);
    expect(() => budget.add(event())).toThrow(ResourceLimitError);
  });
});
