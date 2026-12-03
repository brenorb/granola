import { describe, expect, it } from "vitest";
import { normalizeMintUrl } from "./wallet.js";
import { normalizePublicRelay } from "../nostr/relay.js";
import { normalizeInboxRelay } from "../nostr/inbox.js";
import { RESOURCE_LIMITS, ResourceLimitError } from "./resource-limits.js";

describe("mint and relay URL work budgets", () => {
  it.each([
    { normalize: normalizeMintUrl, scheme: "https" },
    { normalize: normalizePublicRelay, scheme: "wss" },
    { normalize: normalizeInboxRelay, scheme: "wss" }
  ])("bounds raw and expanded $scheme URLs", ({ normalize, scheme }) => {
    const origin = `${scheme}://offline.invalid/`;
    expect(() => normalize(origin + "x".repeat(RESOURCE_LIMITS.urlCharacters))).toThrow(ResourceLimitError);
    // Trimming or URL parsing must not turn arbitrarily large input into accepted work.
    expect(() => normalize(" ".repeat(RESOURCE_LIMITS.urlCharacters) + origin)).toThrow(ResourceLimitError);
    expect(() => normalize(origin + "é".repeat(400))).toThrow(ResourceLimitError);
    expect(normalize(origin + "é")).toBe(origin + "%C3%A9");
  });
});
