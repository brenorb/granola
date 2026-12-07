import { describe, expect, it, vi } from "vitest";

import { createProjectionTemplate, type NostrEvent } from "../order/events.js";
import { createOrderState } from "../order/model.js";
import type { StagedOrderPublication } from "../order/service.js";
import {
  OrderOutboxConflictError,
  OrderOutboxRepository,
  ORDER_OUTBOX_RETENTION,
  canonicalOrderPublicationCompatibility,
  type OrderPublicationIntent,
  type OrderOutboxEntry
} from "./order-outbox.js";
import type { StorageDriver } from "./wallet-repository.js";

const MAKER = "a".repeat(64);
const ORDER_ID = "11111111-1111-4111-8111-111111111111";

class MemoryDriver implements StorageDriver {
  data = new Map<string, unknown>();
  writes: unknown[] = [];

  async get(key: string) {
    return structuredClone(this.data.get(key));
  }

  async set(key: string, value: unknown) {
    this.writes.push(structuredClone(value));
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string) {
    this.data.delete(key);
  }
}

function state() {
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

async function publication(): Promise<StagedOrderPublication> {
  const projection: NostrEvent = {
    ...await createProjectionTemplate(state(), MAKER),
    id: "b".repeat(64),
    pubkey: MAKER,
    sig: "c".repeat(128)
  };
  return {
    schema: "granola/order-publication/v1",
    state: state(),
    projection,
    receipts: []
  };
}

function intent(): OrderPublicationIntent {
  return {
    operation: "create",
    orderId: ORDER_ID,
    address: `30078:${MAKER}:granola:order:v1:${ORDER_ID}`,
    expectedProjectionId: null,
    expectedRevision: null,
    compatibility: canonicalOrderPublicationCompatibility({
      operation: "create",
      orderId: ORDER_ID
    }),
    state: state(),
    evidence: null,
    createdAt: state().created_at
  };
}

describe("OrderOutboxRepository", () => {
  async function retained(index: number, status: "staged" | "committed" = "committed"): Promise<OrderOutboxEntry> {
    const orderId = `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
    const order = { ...state(), order_id: orderId };
    const projection = { ...await createProjectionTemplate(order, MAKER),
      id: index.toString(16).padStart(64, "0"), pubkey: MAKER, sig: "c".repeat(128) };
    return { schema: "granola/order-outbox/v3", status,
      intent: { ...intent(), orderId, state: order, address: `30078:${MAKER}:granola:order:v1:${orderId}` },
      publication: { schema: "granola/order-publication/v1", state: order, projection,
        receipts: status === "staged" ? [] : [{ relay: "wss://one.example", ok: true, message: "stored" }] } };
  }

  it("refuses new orders at the pending-work byte limit while retries and acknowledgements still finish", async () => {
    const driver = new MemoryDriver();
    const count = Math.floor((ORDER_OUTBOX_RETENTION.bytes - 2048) / ORDER_OUTBOX_RETENTION.recordBytes);
    const entries = await Promise.all(Array.from({ length: count }, (_, index) => retained(index + 1, "staged")));
    await driver.set("granola.order-outbox.v3", entries);
    const repository = new OrderOutboxRepository(driver, undefined, () => true);
    const stage = vi.fn(publication);
    await expect(repository.ensureStaged(intent(), stage)).rejects.toThrow("Resource limit");
    expect(stage).not.toHaveBeenCalled();
    expect((await repository.ensureStaged(entries[0]!.intent, stage)).publication.projection.id).toBe(entries[0]!.publication.projection.id);
    expect(stage).not.toHaveBeenCalled();
    await repository.recordProgress({ ...entries[0]!, status: "acknowledged",
      publication: { ...entries[0]!.publication, receipts: [{ relay: "wss://two.example", ok: true, message: "stored" }] } });
    await repository.clearAcknowledged(entries[0]!.intent.orderId);
    expect((await repository.list())).toHaveLength(count);
    await repository.ensureStaged(intent(), stage);
    expect((await repository.load(entries[0]!.intent.orderId))?.status).toBe("committed");
  });

  it("serializes competing direct admissions across repositories at the last pending-work slot", async () => {
    const driver = new MemoryDriver();
    const count = Math.floor((ORDER_OUTBOX_RETENTION.bytes - 2048) / ORDER_OUTBOX_RETENTION.recordBytes);
    await driver.set("granola.order-outbox.v3", await Promise.all(Array.from({ length: count - 1 },
      (_, index) => retained(index + 1, "staged"))));
    const second = await retained(10000);
    let stages = 0;
    const results = await Promise.allSettled([
      new OrderOutboxRepository(driver, undefined, () => true).ensureStaged(intent(), async () => { stages++; return publication(); }),
      new OrderOutboxRepository(driver, undefined, () => true).ensureStaged(second.intent, async () => {
        stages++; return { ...second.publication, receipts: [] };
      })
    ]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(stages).toBe(1);
    expect(await new OrderOutboxRepository(driver, undefined, () => true).list()).toHaveLength(count);
  });

  it("admits new orders beyond the former lifetime cap without dropping committed publications", async () => {
    const driver = new MemoryDriver();
    const history = await Promise.all(Array.from({ length: 129 }, (_, index) => retained(index + 1)));
    await driver.set("granola.order-outbox.v3", history);
    const repository = new OrderOutboxRepository(driver, undefined, () => true);
    const stage = vi.fn(publication);
    await repository.ensureStaged(intent(), stage);
    expect(stage).toHaveBeenCalledOnce();
    expect((await repository.list()).slice(0, history.length)).toEqual(history);
    expect(await repository.list()).toHaveLength(history.length + 1);
  });

  it("rejects oversized new publication state without persisting a partial entry", async () => {
    const driver = new MemoryDriver();
    const repository = new OrderOutboxRepository(driver, undefined, () => true);
    await expect(repository.ensureStaged(intent(), async () => ({ ...await publication(),
      projection: { ...(await publication()).projection, content: "x".repeat(ORDER_OUTBOX_RETENTION.recordBytes + 1) }
    }))).rejects.toThrow("Resource limit");
    expect(await repository.list()).toHaveLength(0);
  });

  it("bounds direct compatibility serialization before recursive canonicalization", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => canonicalOrderPublicationCompatibility(cycle)).toThrow("Resource limit");
    expect(() => canonicalOrderPublicationCompatibility({ value: "x".repeat(65537) })).toThrow("Resource limit");
  });

  it("persists the exact signed projection before returning it to the publisher", async () => {
    const driver = new MemoryDriver();
    const repository = new OrderOutboxRepository(driver, undefined, () => true);
    const signed = await publication();

    const staged = await repository.ensureStaged(intent(), async () => signed);

    expect(driver.writes).toHaveLength(1);
    expect(staged.publication.projection).toEqual(signed.projection);
    await expect(repository.load(ORDER_ID)).resolves.toEqual(staged);
  });

  it("returns the persisted signed event for an idempotent repeated intent", async () => {
    const repository = new OrderOutboxRepository(
      new MemoryDriver(),
      undefined,
      () => true
    );
    const first = await repository.ensureStaged(intent(), publication);
    let resigned = false;
    const second = await repository.ensureStaged(intent(), async () => {
      resigned = true;
      return publication();
    });

    expect(resigned).toBe(false);
    expect(second.publication.projection.id).toBe(first.publication.projection.id);
  });

  it("records one-relay acknowledgement without changing the event", async () => {
    const repository = new OrderOutboxRepository(
      new MemoryDriver(),
      undefined,
      () => true
    );
    const staged = await repository.ensureStaged(intent(), publication);
    const acknowledged = await repository.recordProgress({
      ...staged,
      status: "acknowledged",
      publication: {
        ...staged.publication,
        receipts: [
          { relay: "wss://one.example", ok: true, message: "stored" }
        ]
      }
    });

    expect(acknowledged.status).toBe("acknowledged");
    expect(acknowledged.publication.projection).toEqual(
      staged.publication.projection
    );
    await expect(repository.clearAcknowledged(ORDER_ID))
      .resolves.toMatchObject({ status: "committed" });
  });

  it("rejects a different signed projection for the same durable intent", async () => {
    const repository = new OrderOutboxRepository(
      new MemoryDriver(),
      undefined,
      () => true
    );
    const staged = await repository.ensureStaged(intent(), publication);
    await expect(repository.recordProgress({
      ...staged,
      publication: {
        ...staged.publication,
        projection: {
          ...staged.publication.projection,
          id: "d".repeat(64)
        }
      }
    })).rejects.toBeInstanceOf(OrderOutboxConflictError);
  });

  it("rejects forged acknowledgements and predecessor tags in storage", async () => {
    const driver = new MemoryDriver();
    const repository = new OrderOutboxRepository(driver, undefined, () => true);
    const staged = await repository.ensureStaged(intent(), publication);
    const corrupt = [{
      ...staged,
      status: "acknowledged",
      publication: {
        ...staged.publication,
        projection: {
          ...staged.publication.projection,
          tags: [
            ...staged.publication.projection.tags,
            ["e", "f".repeat(64)]
          ]
        },
        receipts: []
      }
    }];
    driver.data.set("granola.order-outbox.v3", corrupt);

    await expect(repository.list()).rejects.toThrow(/corrupt/i);
  });

  it("does not read records outside the active outbox namespace", async () => {
    const driver = new MemoryDriver();
    driver.data.set("granola.order-outbox.unrecognized", [{ schema: "unrecognized" }]);
    const repository = new OrderOutboxRepository(driver, undefined, () => true);

    await expect(repository.list()).resolves.toEqual([]);
  });
});
