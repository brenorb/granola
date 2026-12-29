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

  async ensureRelay(url: string): Promise<{ publish(event: NostrEvent): Promise<string> }> {
    return {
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
  it("rechecks publication permission separately when each relay connects", async () => {
    const pool = new FakePool();
    const sent: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    pool.ensureRelay = async url => {
      if (url === "wss://two.example") await slow;
      return { publish: async () => { sent.push(url); return "stored"; } };
    };
    const client = new RelayClient({ pool, relays: ["wss://one.example", "wss://two.example"] });
    let current = true;
    try {
      const pending = client.publish(EVENT, () => {
        if (!current) throw new Error("Staged order projection is stale");
      });
      await vi.waitFor(() => expect(sent).toEqual(["wss://one.example"]));
      current = false;
      release();
      expect((await pending).map(receipt => receipt.ok)).toEqual([true, false]);
      expect(sent).toEqual(["wss://one.example"]);
    } finally { release(); client.dispose(); }
  });

  it("never returns remote ACK or rejection strings in public receipts", async () => {
    const marker = "offline-relay-private-sentinel";
    const pool = new FakePool();
    pool.ensureRelay = async url => ({ publish: async () => {
      if (url.includes("two")) throw new Error(marker);
      return marker;
    } });
    const client = new RelayClient({ pool, relays: ["wss://one.example", "wss://two.example"] });
    const receipts = await client.publish(EVENT);
    expect(receipts.map(receipt => receipt.ok)).toEqual([true, false]);
    expect(JSON.stringify(receipts).includes(marker)).toBe(false);
    client.dispose();
  });

  it("bounds a publication even if its connection ignores the pool deadline", async () => {
    vi.useFakeTimers();
    const pool = new FakePool();
    let release!: () => void;
    const send = vi.fn(async () => "stored");
    pool.ensureRelay = () => new Promise(resolve => { release = () => resolve({ publish: send }); });
    const client = new RelayClient({ pool, relays: ["wss://one.example"], maxWait: 20 });
    try {
      const pending = client.publish(EVENT);
      await vi.advanceTimersByTimeAsync(20);
      expect(await pending).toEqual([{ relay: "wss://one.example", ok: false, message: "Relay publication timed out" }]);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(send).not.toHaveBeenCalled();
    } finally { client.dispose(); vi.useRealTimers(); }
  });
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
      { relay: "wss://one.example", ok: true, message: "Relay acknowledged event" },
      { relay: "wss://two.example", ok: false, message: "Relay did not acknowledge event" },
      { relay: "wss://three.example", ok: true, message: "Relay acknowledged event" }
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
