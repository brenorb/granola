import { publicOrderVerifier } from "./public-order-verifier.js";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TestWebSocket } from "../../tests/helpers/websocket.js";
import { RESOURCE_LIMITS, ResourceLimitError } from "../core/resource-limits.js";
import type { NostrEvent } from "../order/events.js";
import { BoundedRelayPool, type PublicRelayConnection } from "./bounded-pool.js";

afterEach(() => { TestWebSocket.reset(); vi.useRealTimers(); });
const event: NostrEvent = { id: "12".repeat(32), pubkey: "34".repeat(32), sig: "56".repeat(64), kind: 30078,
  created_at: 1_800_000_000, tags: [], content: "offline-public-order-marker" };

describe("bounded public relay queries", () => {
  it("never trusts a reused ID or a mutable SDK flag for changed public orders", () => {
    const verify = publicOrderVerifier();
    const key = generateSecretKey();
    const signed = finalizeEvent({ kind: 30078, created_at: 1_800_000_000,
      tags: [["d", "example"], ["s", "open"]], content: "offline" }, key);
    const oversized = finalizeEvent({ kind: 30078, created_at: signed.created_at,
      tags: [], content: "x".repeat(RESOURCE_LIMITS.eventContentBytes + 1) }, key);
    key.fill(0);
    expect(verify(oversized)).toBe(false);
    expect(publicOrderVerifier("outbox")(oversized)).toBe(true);
    expect(verify(signed)).toBe(true);
    for (const change of [
      { kind: 1 }, { content: "changed" }, { tags: [...signed.tags].reverse() }, { tags: [["d", "example"], ["s", "filled"]] },
      { sig: "f".repeat(128) }, { pubkey: "a".repeat(64) }, { created_at: signed.created_at + 1 }
    ]) expect(verify({ ...signed, ...change })).toBe(false);
    expect(verify(structuredClone(signed))).toBe(true);
  });

  it("rejects overflow rather than returning a misleading partial snapshot and closes every subscription", async () => {
    const close = vi.fn();
    const connection: PublicRelayConnection = { publish: vi.fn(), subscribe: (_filters, callbacks) => {
      queueMicrotask(() => {
        for (let i = 0; i <= RESOURCE_LIMITS.queryEvents; i++) callbacks.onevent({ ...event, id: i.toString(16).padStart(64, "0") });
      });
      return { close };
    } };
    const pool = new BoundedRelayPool({ ensureRelay: async () => connection, destroy: vi.fn() });
    await expect(pool.querySync(["wss://offline.invalid"], {}, { maxWait: 100 })).rejects.toBeInstanceOf(ResourceLimitError);
    expect(close).toHaveBeenCalledOnce();
  });
  it("bounds the whole query, ignores late acquisitions and frees its concurrency slot", async () => {
    vi.useFakeTimers();
    const subscribe = vi.fn();
    let connect!: (value: PublicRelayConnection) => void;
    const pool = new BoundedRelayPool({ ensureRelay: () => new Promise(resolve => { connect = resolve; }), destroy: vi.fn() });
    const rejected = expect(pool.querySync(["wss://offline.invalid"], {}, { maxWait: 20 })).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(20); await rejected;
    connect({ subscribe, publish: vi.fn() });
    await Promise.resolve();
    expect(subscribe).not.toHaveBeenCalled();
  });
  it("does not treat a close without EOSE as a complete snapshot", async () => {
    const pool = new BoundedRelayPool({ ensureRelay: async () => ({ publish: vi.fn(), subscribe: (_filter, callbacks) => {
      callbacks.onevent(event); callbacks.onclose("offline relay failure"); return { close: vi.fn() };
    } }), destroy: vi.fn() });
    await expect(pool.querySync(["wss://offline.invalid"], {}, { maxWait: 100 })).rejects.toThrow("snapshot unavailable");
  });
  it("verifies signatures before deduplicating IDs in the actual pinned SDK receive path", async () => {
    const signed = finalizeEvent({ kind: 30078, created_at: 1_800_000_000, tags: [], content: "bounded-valid" }, new Uint8Array(32).fill(1));
    TestWebSocket.script = (socket, message) => {
      if (message[0] !== "REQ") return;
      const id = message[1];
      socket.message(JSON.stringify(["EVENT", id, { ...signed, content: "tampered" }]));
      socket.message(JSON.stringify(["EVENT", id, signed]));
      socket.message(JSON.stringify(["EOSE", id]));
    };
    const pool = new BoundedRelayPool(undefined, TestWebSocket as unknown as typeof WebSocket);
    try {
      const result = await pool.querySync(["wss://offline.invalid"], { kinds: [30078] }, { maxWait: 1000 });
      expect(result.map(candidate => candidate.id)).toEqual([signed.id]);
      expect(result[0]!.content).toBe("bounded-valid");
    } finally { pool.destroy(); }
  });
});
