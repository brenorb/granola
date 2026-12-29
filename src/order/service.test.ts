import { describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";

import type { RelayReceipt } from "../nostr/relay.js";
import type { OrderOutboxEntry } from "../storage/order-outbox.js";
import { createProjectionTemplate, orderAddress, type NostrEvent, type UnsignedNostrEvent } from "./events.js";
import {
  createOrderState,
  cancelOrder,
  reserveOrder,
  type OrderState
} from "./model.js";
import {
  NostrOrderService,
  ORDER_HEAD_RETENTION,
  type OrderRelayPort,
  type OrderSigner,
  type StagedOrderPublication
} from "./service.js";
import { RESOURCE_LIMITS } from "../core/resource-limits.js";
import { publicOrderVerifier } from "../nostr/public-order-verifier.js";

const MAKER = "a".repeat(64);
const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const ADDRESS = `30078:${MAKER}:granola:order:v1:${ORDER_ID}`;
const MARKET = { baseUnit: "sat", quoteUnit: "usd",
  baseMint: "https://mint.example", quoteMint: "https://quote.example" };

function open(): OrderState {
  return createOrderState({
    orderId: ORDER_ID,
    createdAt: 1_700_000_000,
    expiresAt: 1_700_003_600,
    side: "sell",
    baseUnit: "sat",
    quoteUnit: "usd",
    offered: { unit: "sat", mint: "https://mint.example" },
    requested: {
      unit: "usd",
      acceptableMints: ["https://quote.example"]
    },
    amount: "100",
    priceCentsPerBtc: "200000000"
  });
}

class FakeSigner implements OrderSigner {
  count = 0;
  templates: UnsignedNostrEvent[] = [];

  async publicKey() {
    return MAKER;
  }

  async sign(template: UnsignedNostrEvent): Promise<NostrEvent> {
    this.templates.push(structuredClone(template));
    this.count += 1;
    return {
      ...structuredClone(template),
      id: this.count.toString(16).padStart(64, "0"),
      pubkey: MAKER,
      sig: "b".repeat(128)
    };
  }
}

class FakeRelay implements OrderRelayPort {
  published: NostrEvent[] = [];
  marketEvents: NostrEvent[] = [];
  orderEvents: NostrEvent[] = [];
  receipts: RelayReceipt[] = [
    { relay: "wss://one.example", ok: true, message: "stored" },
    { relay: "wss://two.example", ok: false, message: "offline" }
  ];

  async publish(event: NostrEvent) {
    this.published.push(structuredClone(event));
    return structuredClone(this.receipts);
  }

  async queryProjections() {
    return structuredClone(this.marketEvents);
  }

  async queryOrder() {
    return structuredClone(this.orderEvents);
  }
}

function entry(
  publication: StagedOrderPublication,
  expectedProjectionId: string | null = null,
  expectedRevision: string | null = null,
  operation: OrderOutboxEntry["intent"]["operation"] = "create"
): OrderOutboxEntry {
  return {
    schema: "granola/order-outbox/v3",
    status: "staged",
    intent: {
      operation,
      orderId: publication.state.order_id,
      address: ADDRESS,
      expectedProjectionId,
      expectedRevision,
      compatibility: "{}",
      state: structuredClone(publication.state),
      evidence: null,
      createdAt: publication.projection.created_at
    },
    publication: structuredClone(publication)
  };
}

describe("NostrOrderService", () => {
  it("blocks deferred relay sends after cancellation without disabling other addresses", async () => {
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay, () => true);
    let check!: () => void;
    let connected!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { connected = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = await service.stage(open());
    const other = await service.stage({ ...open(), order_id: "22222222-2222-4222-8222-222222222222" });
    const extra = entry(other);
    extra.intent.address = orderAddress(MAKER, other.state.order_id);
    const publish = relay.publish.bind(relay);
    relay.publish = async (event: NostrEvent, beforeSend?: () => void) => {
      if (event.id !== original.projection.id) {
        beforeSend!();
        return publish(event);
      }
      check = beforeSend!;
      connected();
      await gate;
      check();
      return publish(event);
    };
    const delayed = service.publishNextStage(entry(original));
    await started;
    const canceled = await service.stageSuccessor(cancelOrder(open()), "cancel", original.projection, open().created_at + 1);
    await service.publishNextStage(entry(canceled, original.projection.id, "0", "cancel"));
    expect(check).toThrow(/stale/);
    expect((await service.publishNextStage(extra)).status).toBe("acknowledged");
    release();
    await expect(delayed).rejects.toThrow(/stale/);
    expect(relay.published.map(event => event.id)).toEqual([canceled.projection.id, other.projection.id]);
    expect(check).toThrow(/stale/);
  });

  it("retains a cancellation seen only during an action across relay loss", async () => {
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay, () => true);
    const initial = await service.stage(open());
    await service.rememberProjection(initial.projection);
    relay.orderEvents = [(await service.stage(cancelOrder(open()))).projection];
    await expect(service.loadCurrentProjection(ADDRESS, initial.projection.id, "0")).rejects.toThrow(/not current/);
    relay.orderEvents = [];
    relay.marketEvents = [initial.projection];
    expect((await service.loadBook(MARKET, 1_700_000_100)).book.asks).toHaveLength(0);
    await expect(service.publishNextStage(entry(initial))).rejects.toThrow(/stale/);
    expect(relay.published).toHaveLength(0);
  });

  it("isolates order contents from a verifier retaining and changing its input", async () => {
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay, event => {
      event.tags.length = 0;
      event.content = "{}";
      return true;
    });
    const staged = entry(await service.stage(open()));
    await service.publishNextStage(staged);
    expect(relay.published).toEqual([staged.publication.projection]);
    const retained = await service.loadCurrentProjection(ADDRESS, staged.publication.projection.id, "0");
    expect(retained).toEqual(staged.publication.projection);
  });

  it.each(["revocation", "caller mutation"])("protects publication from %s during a relay query", async scenario => {
    const relay = new FakeRelay();
    let allowed = true;
    const service = new NostrOrderService(new FakeSigner(), relay, () => allowed);
    const staged = entry(await service.stage(open()));
    const original = structuredClone(staged.publication.projection);
    relay.queryOrder = async () => {
      if (scenario === "revocation") allowed = false;
      else staged.publication.projection.content = "{}";
      return [];
    };
    if (scenario === "revocation") {
      await expect(service.publishNextStage(staged)).rejects.toThrow(/verifier/);
      expect(relay.published).toHaveLength(0);
    } else {
      await service.publishNextStage(staged);
      expect(relay.published).toEqual([original]);
    }
  });

  it("compares 1,024 warm signature checks with fresh verification across every wire field", async () => {
    const key = generateSecretKey();
    const signed = finalizeEvent(await createProjectionTemplate(open(), getPublicKey(key)), key);
    key.fill(0);
    const warm = publicOrderVerifier();
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay);
    await service.rememberProjection(signed);
    expect(warm(signed)).toBe(true);
    for (let i = 0; i < 1024; i++) {
      // Spread preserves the SDK's verified flag. Mutate only the copy.
      const event = { ...signed, tags: structuredClone(signed.tags) };
      const suffix = i.toString(16);
      switch (i % 8) {
        case 0: event.id = suffix.padStart(64, "0"); break;
        case 1: event.pubkey = suffix.padStart(64, "0"); break;
        case 2: event.sig = suffix.padStart(128, "0"); break;
        case 3: event.kind += i; break;
        case 4: event.created_at += i; break;
        case 5: event.content += suffix; break;
        case 6: event.tags[i % event.tags.length]![1] += suffix; break;
        case 7: event.tags.push(["x", suffix]); break;
      }
      const fresh = verifyEvent(structuredClone(event));
      expect(fresh, `cold ${i}`).toBe(false);
      expect(warm(event), `warm ${i}`).toBe(fresh);
      expect(warm(signed)).toBe(true);
      relay.marketEvents = [event];
      const { book, rejected } = await service.loadBook(MARKET, 1_700_000_100 + i);
      expect(rejected, `relay ${i}`).toBe(1);
      expect(book.topAsk?.eventId).toBe(signed.id);
    }
  }, 30_000);

  it("prevents replay after 1,024 cancellations observed via acknowledgements or action queries", async () => {
    for (let i = 0; i < 1024; i++) {
      const relay = new FakeRelay();
      const service = new NostrOrderService(new FakeSigner(), relay, () => true);
      const state = { ...open(), expires_at: open().expires_at + i };
      const initial = await service.stage(state);
      await service.rememberProjection(initial.projection);
      const canceled = await service.stageSuccessor(cancelOrder(state), "cancel", initial.projection, state.created_at + i + 1);
      let start!: () => void;
      let resume!: () => void;
      const querying = new Promise<void>(resolve => { start = resolve; });
      const gate = new Promise<void>(resolve => { resume = resolve; });
      const query = relay.queryOrder.bind(relay);
      relay.queryOrder = async () => {
        relay.queryOrder = query;
        start();
        await gate;
        return [];
      };
      const delayed = service.publishNextStage(entry(initial));
      await querying;
      if (i % 2 === 0) {
        const result = await service.publishNextStage(entry(canceled, initial.projection.id, "0", "cancel"));
        expect(result.status).toBe("acknowledged");
      } else {
        relay.orderEvents = [canceled.projection];
        await service.loadLatestPublishedProjection(ADDRESS);
      }
      resume();
      await expect(delayed).rejects.toThrow(/stale/);
      relay.orderEvents = i % 4 < 2 ? [initial.projection] : [];
      relay.marketEvents = i % 8 < 4 ? [initial.projection] : [];
      expect((await service.loadBook(MARKET, state.created_at + i + 2)).book.asks.length, `replay ${i}`).toBe(0);
      await expect(service.publishNextStage(entry(initial))).rejects.toThrow(/stale/);
    }
  }, 30_000);

  it("enforces 1,024 policy changes across retained, replayed and missing projections", async () => {
    const relay = new FakeRelay();
    let mode = 0;
    const service = new NostrOrderService(new FakeSigner(), relay, () => {
      if (mode === 2) throw new Error("policy offline");
      return mode === 0;
    });
    const event = (await service.stage(open())).projection;
    await service.rememberProjection(event);
    for (let i = 0; i < 1024; i++) {
      mode = i % 3;
      relay.orderEvents = relay.marketEvents = i % 2 ? [event] : [];
      const result = await service.loadBook(MARKET, 1_700_000_100 + i);
      expect(result.book.asks.length, `book ${i}`).toBe(mode === 0 ? 1 : 0);
      const current = await service.loadCurrentProjection(ADDRESS, event.id, "0").then(
        value => value.id, () => undefined);
      expect(current, `action ${i}`).toBe(mode === 0 ? event.id : undefined);
    }
  }, 30_000);

  it("bounds custom relay results before cloning or verifying either query path", async () => {
    const relay = new FakeRelay();
    const verify = vi.fn(() => true);
    const service = new NostrOrderService(new FakeSigner(), relay, verify);
    const publication = await service.stage(open());
    verify.mockClear();
    relay.queryProjections = async () => Array.from({ length: RESOURCE_LIMITS.queryEvents + 1 }, () => publication.projection);
    await expect(service.loadBook({ baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" }, 1_700_000_100)).rejects.toThrow("Resource limit");
    relay.queryOrder = async () => [{ ...publication.projection, content: "x".repeat(RESOURCE_LIMITS.eventContentBytes + 1) }];
    await expect(service.loadCurrentProjection(ADDRESS, publication.projection.id, "0")).rejects.toThrow("Resource limit");
    expect(verify).not.toHaveBeenCalled();
    await expect(service.rememberProjection((await relay.queryOrder())[0]!)).rejects.toThrow("Resource limit");
    // Duplicate IDs cannot hide aggregate raw bytes before the verifier deduplicates.
    relay.queryProjections = async () => Array.from({ length: 300 }, () => ({
      ...publication.projection, content: "x".repeat(RESOURCE_LIMITS.eventContentBytes)
    }));
    await expect(service.loadBook({ baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" }, 1_700_000_100)).rejects.toThrow("Resource limit");
    expect(verify).not.toHaveBeenCalled();
  });

  it("reserves room for cancellation heads at capacity, retains them through relay loss, and reclaims expired slots", async () => {
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay, () => true);
    const market = { baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" };
    const initial = await service.stage(open());
    await service.rememberProjection(initial.projection);
    for (let index = 1; index < ORDER_HEAD_RETENTION.records; index++) {
      const state = { ...open(), order_id: `${(index + 1).toString(16).padStart(8, "0")}-1111-4111-8111-111111111111` };
      await service.rememberProjection((await service.stage(state)).projection);
    }
    const extra = await service.stage({ ...open(), order_id: "ffffffff-1111-4111-8111-111111111111" });
    await expect(service.rememberProjection(extra.projection)).rejects.toThrow("Resource limit");
    const extraEntry = entry(extra);
    extraEntry.intent.address = orderAddress(MAKER, extra.state.order_id);
    relay.orderEvents = [extra.projection];
    expect((await service.publishNextStage(extraEntry)).status).toBe("acknowledged");
    relay.orderEvents = [];
    const canceled = await service.stage(cancelOrder(open()));
    await service.rememberProjection(canceled.projection);
    relay.marketEvents = [initial.projection]; // An older relay response cannot resurrect it.
    const full = await service.loadBook(market, 1_700_000_100);
    expect(full.book.asks).toHaveLength(ORDER_HEAD_RETENTION.records - 1);
    expect(full.book.asks.some(row => row.eventId === initial.projection.id)).toBe(false);
    relay.marketEvents = [];
    expect((await service.loadBook(market, open().expires_at)).book.asks).toHaveLength(0);
    const later = await service.stage({ ...extra.state, expires_at: open().expires_at + 3600 });
    await service.rememberProjection(later.projection);
    expect((await service.loadBook(market, open().expires_at)).book.asks).toHaveLength(1);
    // Rolling the display clock back cannot reintroduce expired cached data.
    expect((await service.loadBook(market, 1_700_000_100)).book.asks).toHaveLength(1);
  });

  it("validates bounded batches concurrently and retains cancellations despite invalid candidates", async () => {
    const relay = new FakeRelay();
    const verify = vi.fn(() => true);
    const service = new NostrOrderService(new FakeSigner(), relay, verify);
    const initial = await service.stage(open());
    const canceled = await service.stage(cancelOrder(open()));
    relay.marketEvents = [
      ...Array.from({ length: 33 }, (_, index) => ({
        ...initial.projection, id: (index + 100).toString(16).padStart(64, "0")
      })),
      canceled.projection,
      { ...initial.projection, id: "e".repeat(64), tags: initial.projection.tags.filter(tag => tag[0] !== "m") }
    ];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let calls = 0;
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
      if (++calls > 1) await gate; // Allow the query's market ID to resolve first.
      return digest(algorithm, data);
    });
    try {
      const pending = service.loadBook({
        baseUnit: "sat", baseMint: "https://mint.example",
        quoteUnit: "usd", quoteMint: "https://quote.example"
      }, 1_700_000_100);
      await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(32));
      release();
      const result = await pending;
      expect(result.book.asks).toEqual([]);
      expect(result.rejected).toBe(34);
      // Only the winner needs a final policy check after async parsing.
      expect(verify).toHaveBeenCalledTimes(36);
      expect(verify).toHaveBeenLastCalledWith(canceled.projection);
      relay.marketEvents = [];
      expect((await service.loadBook(result.book.market, 1_700_000_100)).book.asks).toEqual([]);
    } finally { release(); spy.mockRestore(); }
  });

  it("waits for a delayed cancellation rather than accepting a fast stale book or current-order response", async () => {
    const relay = new FakeRelay();
    const testKey = generateSecretKey();
    const author = getPublicKey(testKey);
    const signer: OrderSigner = { publicKey: async () => author,
      sign: async template => structuredClone(finalizeEvent(template, testKey)) };
    const service = new NostrOrderService(signer, relay);
    const initial = await service.stage(open());
    const canceled = await service.stage(cancelOrder(open()));
    testKey.fill(0);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const responses = async () => [...[initial.projection], ...await gate.then(() => [canceled.projection])];
    relay.queryOrder = responses; relay.queryProjections = responses;
    const exact = service.loadCurrentProjection(orderAddress(author, ORDER_ID), initial.projection.id, "0");
    const book = service.loadBook({ baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" }, 1_700_000_100);
    let finished = false;
    void book.then(() => { finished = true; });
    await Promise.resolve(); expect(finished).toBe(false);
    release();
    await expect(exact).rejects.toThrow("not current");
    expect((await book).book.asks).toHaveLength(0);
  });

  it("signs and stages only one complete kind 30078 projection", async () => {
    const signer = new FakeSigner();
    const service = new NostrOrderService(signer, new FakeRelay(), () => true);
    const publication = await service.stage(open());

    expect(signer.templates).toHaveLength(1);
    expect(signer.templates[0]?.kind).toBe(30078);
    expect(publication).toEqual({
      schema: "granola/order-publication/v1",
      state: open(),
      projection: expect.objectContaining({ kind: 30078 }),
      receipts: []
    });
  });

  it("acknowledges after any one configured relay accepts the exact event", async () => {
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay, () => true);
    const staged = entry(await service.stage(open()));

    const result = await service.publishNextStage(staged);

    expect(result.status).toBe("acknowledged");
    expect(relay.published).toEqual([staged.publication.projection]);
    expect(result.publication.receipts.filter((receipt) => receipt.ok)).toHaveLength(1);
  });

  it("retries the exact signed projection after publication failure", async () => {
    const relay = new FakeRelay();
    relay.receipts = [
      { relay: "wss://one.example", ok: false, message: "offline" }
    ];
    const service = new NostrOrderService(new FakeSigner(), relay, () => true);
    const staged = entry(await service.stage(open()));
    const failed = await service.publishNextStage(staged);
    relay.receipts = [
      { relay: "wss://one.example", ok: true, message: "stored" }
    ];

    const retried = await service.publishNextStage(failed);

    expect(retried.status).toBe("acknowledged");
    expect(relay.published.map((event) => event.id)).toEqual([
      staged.publication.projection.id,
      staged.publication.projection.id
    ]);
  });

  it("replaces the same d tag with a monotonic reserved revision", async () => {
    const signer = new FakeSigner();
    const relay = new FakeRelay();
    const service = new NostrOrderService(signer, relay, () => true);
    const initial = await service.stage(open());
    relay.orderEvents = [initial.projection];
    const reserved = reserveOrder(open(), {
      reservationId: "22222222-2222-4222-8222-222222222222",
      amount: "100",
      acceptedAt: 1_700_000_001,
      expiresAt: 1_700_000_600,
      proposalEventId: "d".repeat(64),
      takerCommitment: "e".repeat(64)
    });

    const successor = await service.stageSuccessor(
      reserved,
      "reserve",
      initial.projection,
      1_700_000_001
    );

    expect(successor.state.revision).toBe("1");
    expect(successor.projection.tags.find((tag) => tag[0] === "d")).toEqual(
      initial.projection.tags.find((tag) => tag[0] === "d")
    );
    expect(successor.projection.tags.some((tag) => tag[0] === "e")).toBe(false);
  });

  it("rejects stale successor publication before contacting relays", async () => {
    const signer = new FakeSigner();
    const relay = new FakeRelay();
    const service = new NostrOrderService(signer, relay, () => true);
    const initial = await service.stage(open());
    const reserved = reserveOrder(open(), {
      reservationId: "22222222-2222-4222-8222-222222222222",
      amount: "100",
      acceptedAt: 1_700_000_001,
      expiresAt: 1_700_000_600,
      proposalEventId: "d".repeat(64),
      takerCommitment: "e".repeat(64)
    });
    const successor = await service.stageSuccessor(
      reserved,
      "reserve",
      initial.projection,
      1_700_000_001
    );
    relay.orderEvents = [{ ...initial.projection, id: "f".repeat(64) }];

    await expect(service.publishNextStage(entry(
      successor,
      initial.projection.id,
      "0",
      "reserve"
    ))).rejects.toThrow(/stale/i);
    expect(relay.published).toEqual([]);
  });

  it("builds the book from the newest verified replacement only", async () => {
    const signer = new FakeSigner();
    const relay = new FakeRelay();
    const service = new NostrOrderService(signer, relay, () => true);
    const initial = await service.stage(open());
    const later = {
      ...initial.projection,
      id: "f".repeat(64),
      created_at: initial.projection.created_at + 1,
      content: JSON.stringify({ ...open(), revision: "1" })
    };
    relay.marketEvents = [initial.projection, later];

    const result = await service.loadBook({
      baseUnit: "sat",
      baseMint: "https://mint.example",
      quoteUnit: "usd",
      quoteMint: "https://quote.example"
    }, 1_700_000_100);

    expect(result.book.asks[0]?.eventId).toBe(later.id);
    expect(result.rejected).toBe(1);
  });
  it.each(["unchanged", "empty"])("honors a revoked verifier policy with an %s relay result", async result => {
    const relay = new FakeRelay();
    let allowed = true;
    const service = new NostrOrderService(new FakeSigner(), relay, () => allowed);
    const market = { baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" };
    const event = (await service.stage(open())).projection;
    relay.marketEvents = [event];
    expect((await service.loadBook(market, 1_700_000_100)).book.asks).toHaveLength(1);
    allowed = false;
    if (result === "empty") relay.marketEvents = [];
    relay.orderEvents = relay.marketEvents;
    expect((await service.loadBook(market, 1_700_000_101)).book.asks).toHaveLength(0);
    await expect(service.loadCurrentProjection(ADDRESS, event.id, "0")).rejects.toThrow(/verifier/);
    await expect(service.loadLatestPublishedProjection(ADDRESS)).rejects.toThrow(/verifier/);
  });

  it("blocks replay and publication when policy rejects a retained cancellation", async () => {
    const relay = new FakeRelay();
    let revoked: string | undefined;
    const service = new NostrOrderService(new FakeSigner(), relay, event => event.id !== revoked);
    const initial = await service.stage(open());
    const canceled = await service.stage(cancelOrder(open()));
    await service.rememberProjection(canceled.projection);
    revoked = canceled.projection.id;
    relay.marketEvents = relay.orderEvents = [initial.projection];
    const market = { baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" };
    expect((await service.loadBook(market, 1_700_000_100)).book.asks).toHaveLength(0);
    await expect(service.publishNextStage(entry(initial))).rejects.toThrow(/verifier/);
    expect(relay.published).toEqual([]);
  });

  it("checks custom policy on each read and isolates nested rows from callers", async () => {
    const relay = new FakeRelay();
    const verify = vi.fn((event: NostrEvent) => event.sig === "b".repeat(128));
    const service = new NostrOrderService(new FakeSigner(), relay, verify, ["wss://inbox.example"]);
    const market = { baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" };
    const event = (await service.stage(open())).projection;
    relay.marketEvents = [event];
    const first = await service.loadBook(market, 1_700_000_100);
    const second = await service.loadBook(market, 1_700_000_101);
    expect(verify).toHaveBeenCalledTimes(3);
    verify.mockClear();
    const row = second.book.asks[0]!;
    row.state.offered.mint = "https://other.example";
    row.state.requested.acceptable_mints.length = 0;
    row.inboxRelays!.length = 0;
    relay.marketEvents = [{ ...event, sig: "a".repeat(128) }];
    const third = await service.loadBook(market, 1_700_000_102);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(third.book).toEqual(first.book);
    expect(third.rejected).toBe(1);
  });

  it("keeps verified snapshots through relay loss and accepts cancellation after reconnect", async () => {
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay, () => true);
    const market = { baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" };
    const initial = await service.stage(open());
    const canceled = await service.stage(cancelOrder(open()));
    relay.marketEvents = [initial.projection];
    expect((await service.loadBook(market, 1_700_000_100)).book.asks).toHaveLength(1);
    relay.marketEvents = [];
    expect((await service.loadBook(market, 1_700_000_100)).book.asks[0]?.eventId).toBe(initial.projection.id);
    relay.marketEvents = [canceled.projection];
    expect((await service.loadBook(market, 1_700_000_100)).book.asks).toHaveLength(0);
    relay.marketEvents = [initial.projection];
    expect((await service.loadBook(market, 1_700_000_100)).book.asks).toHaveLength(0);
  });

  it("expires retained orders even when a later query returns no events", async () => {
    const relay = new FakeRelay();
    const service = new NostrOrderService(new FakeSigner(), relay, () => true);
    const market = { baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" };
    relay.marketEvents = [(await service.stage(open())).projection];
    expect((await service.loadBook(market, 1_700_000_100)).book.asks).toHaveLength(1);
    relay.marketEvents = [];
    expect((await service.loadBook(market, open().expires_at)).book.asks).toHaveLength(0);
  });

});
