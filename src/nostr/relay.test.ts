import { describe, expect, it, vi } from "vitest";

import type { NostrEvent } from "../order/events.js";
import { LOCAL_MESH_RELAY, PUBLIC_RELAYS, RelayClient, type RelayPoolPort } from "./relay.js";

const EVENT: NostrEvent = {
  id: "a".repeat(64),
  pubkey: "b".repeat(64),
  sig: "c".repeat(128),
  kind: 30078,
  created_at: 1_700_000_000,
  tags: [["m", "d".repeat(64)]],
  content: "{}"
};
const ADDRESS = `30078:${"b".repeat(64)}:granola:order:v1:11111111-1111-4111-8111-111111111111`;

class FakePool implements RelayPoolPort {
  destroyed = false;
  readonly queries: Array<{ relays: string[]; filter: Record<string, unknown>; maxWait: number }> = [];

  mode: "events" | "silent" | "closed" | "empty" = "events";
  close = vi.fn();
  async ensureRelay(url: string, options?: { connectionTimeout?: number }): ReturnType<RelayPoolPort["ensureRelay"]> {
    if (url.includes("down")) throw new Error("offline");
    return {
      subscribe: ([filter], callbacks) => {
        this.queries.push({ relays: [url], filter: filter!, maxWait: options!.connectionTimeout! });
        queueMicrotask(() => {
          if (this.mode === "closed") return callbacks.onclose("disconnected");
          if (this.mode === "silent") return;
          if (this.mode === "events") {
            callbacks.onevent(EVENT);
            callbacks.onevent(EVENT);
          }
          callbacks.oneose();
        });
        return { close: this.close };
      },
      publish: async () => {
        if (url.includes("two")) throw new Error("blocked");
        return "stored";
      }
    };
  }

  async querySync(
    relays: string[],
    filter: Record<string, unknown>,
    options: { maxWait: number }
  ): Promise<NostrEvent[]> {
    this.queries.push({ relays, filter, maxWait: options.maxWait });
    if (relays[0]?.includes("two")) return [];
    return [EVENT, EVENT];
  }

  destroy(): void {
    this.destroyed = true;
  }
}

describe("relay client", () => {
  it("includes and accepts the local mesh relay", () => {
    expect(PUBLIC_RELAYS).toContain(LOCAL_MESH_RELAY);

    const client = new RelayClient({
      relays: [`${LOCAL_MESH_RELAY}/`],
      pool: new FakePool()
    });

    expect(client.relays).toEqual([LOCAL_MESH_RELAY]);
  });

  it("records an unambiguous receipt for every allowlisted relay", async () => {
    const pool = new FakePool();
    const client = new RelayClient({
      relays: ["wss://one.example", "wss://two.example", "wss://three.example"],
      pool
    });

    await expect(client.publish(EVENT)).resolves.toEqual([
      { relay: "wss://one.example", ok: true, message: "stored" },
      { relay: "wss://two.example", ok: false, message: "blocked" },
      { relay: "wss://three.example", ok: true, message: "stored" }
    ]);
  });

  it("queries only current projections in the exact issuer-specific market", async () => {
    const pool = new FakePool();
    const client = new RelayClient({ relays: ["wss://one.example"], pool, maxWait: 3210 });

    const events = await client.queryProjections("d".repeat(64), 1_699_000_000);

    expect(events).toEqual([EVENT]);
    expect(pool.queries).toEqual([{
      relays: ["wss://one.example"],
      filter: {
        kinds: [30078],
        "#t": ["granola-order"],
        "#m": ["d".repeat(64)],
        since: 1_699_000_000,
        limit: 500
      },
      maxWait: 3210
    }]);
  });

  it("distinguishes an empty reply from complete relay failure", async () => {
    const pool = new FakePool();
    const client = new RelayClient({ relays: ["wss://down.example", "wss://one.example"], pool });
    pool.mode = "empty";
    await expect(client.queryProjections("d".repeat(64), 0)).resolves.toEqual([]);
    expect(pool.close).toHaveBeenCalledOnce();
    pool.mode = "closed";
    await expect(client.queryProjections("d".repeat(64), 0)).rejects.toThrow("No relay completed");
    pool.mode = "events";
    await expect(client.queryProjections("d".repeat(64), 0)).resolves.toEqual([EVENT]);
  });

  it("closes a silent subscription at the deadline", async () => {
    const pool = new FakePool();
    pool.mode = "silent";
    const client = new RelayClient({ relays: ["wss://one.example"], pool, maxWait: 10 });
    await expect(client.queryProjections("d".repeat(64), 0)).rejects.toThrow("No relay completed");
    expect(pool.close).toHaveBeenCalledOnce();
  });

  it("verifies publication readback independently on each relay", async () => {
    const pool = new FakePool();
    const client = new RelayClient({
      relays: ["wss://one.example", "wss://two.example", "wss://three.example"],
      pool
    });

    await expect(client.readback(EVENT)).resolves.toEqual([
      { relay: "wss://one.example", found: true },
      { relay: "wss://two.example", found: false },
      { relay: "wss://three.example", found: true }
    ]);
  });

  it("queries the replaceable projection by exact order address", async () => {
    const pool = new FakePool();
    const client = new RelayClient({ relays: ["wss://one.example"], pool, maxWait: 3210 });

    await expect(client.queryOrder(ADDRESS)).resolves.toEqual([EVENT]);
    expect(pool.queries).toEqual([{
      relays: ["wss://one.example"],
      filter: {
        kinds: [30078],
        authors: ["b".repeat(64)],
        "#d": ["granola:order:v1:11111111-1111-4111-8111-111111111111"],
        limit: 10
      },
      maxWait: 3210
    }]);
  });

  it("destroys pooled sockets when disposed", () => {
    const pool = new FakePool();
    const client = new RelayClient({ relays: ["wss://one.example"], pool });

    client.dispose();

    expect(pool.destroyed).toBe(true);
  });
});
