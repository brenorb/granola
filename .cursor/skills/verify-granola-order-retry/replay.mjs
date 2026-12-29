// Offline only. Use real order validation and signatures with an in-memory relay.
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { createOrderState } from "../../../src/order/model.ts";
import { OrderApi } from "../../../src/api/order-api.ts";
import { OrderOutboxRepository } from "../../../src/storage/order-outbox.ts";
import { MemoryStorageDriver } from "../../../src/storage/wallet-repository.ts";
import { orderAddress } from "../../../src/order/events.ts";
import { NostrOrderService, ORDER_HEAD_RETENTION } from "../../../src/order/service.ts";

async function replay(full, timing) {
  const key = generateSecretKey();
  try {
    const maker = getPublicKey(key);
    const signer = { publicKey: async () => maker, sign: async template => finalizeEvent(template, key) };
    const state = createOrderState({
      orderId: "11111111-1111-4111-8111-111111111111",
      createdAt: 1700000000, expiresAt: 1700003600, side: "sell",
      baseUnit: "sat", quoteUnit: "usd",
      offered: { unit: "sat", mint: "https://mint.example" },
      requested: { unit: "usd", acceptableMints: ["https://quote.example"] },
      amount: "100", priceCentsPerBtc: "200000000"
    });
    const queryStarted = Promise.withResolvers();
    const emptyQuery = Promise.withResolvers();
    const cancelSent = Promise.withResolvers();
    const ack = Promise.withResolvers();
    const receipts = [{ relay: "wss://relay.example", ok: true, message: "stored" }];
    const trace = [];
    let queries = 0;
    const relay = {
      queryOrder() {
        if (++queries > 1) return Promise.resolve([]);
        queryStarted.resolve();
        return emptyQuery.promise;
      },
      publish(event) {
        if (JSON.parse(event.content).status === "canceled") {
          trace.push("cancel sent");
          cancelSent.resolve();
          return ack.promise;
        }
        trace.push("open sent");
        return Promise.resolve(receipts);
      }
    };
    const service = new NostrOrderService(signer, relay);
    if (full) {
      for (let i = 0; i < ORDER_HEAD_RETENTION.records; i++) {
        const order_id = i.toString(16).padStart(8, "0") + "-1111-4111-8111-111111111111";
        await service.rememberProjection((await service.stage({ ...state, order_id })).projection);
      }
    }
    const outbox = new OrderOutboxRepository(new MemoryStorageDriver());
    const api = new OrderApi(signer, service, () => state.created_at, () => state.order_id, outbox);
    // Observe completion synchronously. A promise handler would run one turn late.
    const record = service.rememberActionHead.bind(service);
    service.rememberActionHead = (event, row) => {
      record(event, row);
      if (row.state.status === "canceled") trace.push("cancel recorded");
    };
    // Hold the first attempt in queryOrder while the retry succeeds.
    const delayed = api.publishOrder({ side: "sell", amount: "100", priceCentsPerBtc: "200000000" })
      .then(() => "resolved", () => "rejected");
    await queryStarted.promise;
    const initial = await api.retryOrderPublication(state.order_id);
    assert.equal(initial.status, "committed");
    const cancel = api.cancelOrder({
      address: orderAddress(maker, state.order_id),
      expectedProjectionId: initial.projectionId, expectedRevision: "0"
    });
    await cancelSent.promise;
    if (timing !== "early") {
      emptyQuery.resolve([]);
      // After queryOrder, the selection runs ahead of the ACK. The service
      // now checks and dispatches in one turn immediately after selection.
      await Promise.resolve();
      if (timing === "after send") await Promise.resolve();
    }
    ack.resolve(receipts);
    assert.equal((await cancel).status, "acknowledged");
    if (timing === "early") emptyQuery.resolve([]);
    const result = await delayed;
    assert.equal((await outbox.load(state.order_id)).publication.state.status, "canceled");
    if (timing === "after send") {
      assert.deepEqual(trace.slice(0, 4), ["open sent", "cancel sent", "open sent", "cancel recorded"]);
      return "already sent";
    }
    assert.deepEqual(trace.slice(0, 3), ["open sent", "cancel sent", "cancel recorded"]);
    const resent = trace.slice(3).includes("open sent");
    if (!resent) assert.equal(result, "rejected");
    return resent ? "sent" : "blocked";
  } finally {
    key.fill(0);
  }
}

for (const [name, full, timing] of [
  ["Early ACK with space (control)", false, "early"],
  ["NoForgottenCancellation", true, "early"],
  ["NoOvertakenSend", false, "late"],
  ["Late ACK at capacity", true, "late"],
  ["ACK after dispatch (control)", false, "after send"]
]) {
  const outcome = await replay(full, timing);
  console.log(name, outcome);
  if (outcome === "sent") process.exitCode = 1;
}
