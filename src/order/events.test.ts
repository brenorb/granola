import { describe, expect, it, vi } from "vitest";
import orderSchema from "../../schemas/order-v1.json";
import { RESOURCE_LIMITS, ResourceLimitError } from "../core/resource-limits.js";

import {
  createProjectionTemplate,
  parseProjectionEvent,
  type NostrEvent
} from "./events.js";
import { createOrderState, marketId, reserveOrder } from "./model.js";

const maker = "a".repeat(64);
const signature = "b".repeat(128);
const orderId = "11111111-1111-4111-8111-111111111111";

function open() {
  return createOrderState({
    orderId,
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

async function signed(
  state = open(),
  id = "c".repeat(64),
  createdAt = state.reservation?.accepted_at ?? state.created_at
): Promise<NostrEvent> {
  return {
    ...await createProjectionTemplate(state, maker, createdAt),
    id,
    pubkey: maker,
    sig: signature
  };
}

describe("order projection events", () => {
  it("rejects oversized and deeply nested direct ingress before signature verification", async () => {
    const valid = await signed();
    const verify = vi.fn(() => true);
    for (const event of [
      { ...valid, content: "x".repeat(RESOURCE_LIMITS.eventContentBytes + 1) },
      { ...valid, content: "[".repeat(65) + "0" + "]".repeat(65) },
      { ...valid, tags: Array(RESOURCE_LIMITS.eventTags + 1).fill(["marker"]) }
    ]) await expect(parseProjectionEvent(event, verify)).rejects.toThrow(ResourceLimitError);
    expect(verify).not.toHaveBeenCalled();
  });

  it("bounds outgoing state before recursive canonical serialization", async () => {
    const state = open();
    const corrupt = Object.assign(state, { extra: { loop: null as unknown } });
    corrupt.extra.loop = corrupt;
    await expect(createProjectionTemplate(corrupt, maker)).rejects.toThrow(ResourceLimitError);
  });
  it("uses validated signed order routing hints and ignores malformed optional hints", async () => {
    const projection = await signed();
    projection.tags.push(["inbox", "wss://inbox.example"]);
    expect((await parseProjectionEvent(projection, () => true)).inboxRelays).toEqual(["wss://inbox.example"]);
    projection.tags.push(["inbox", "wss://inbox.example"]);
    expect((await parseProjectionEvent(projection, () => true)).inboxRelays).toBeUndefined();
    await expect(parseProjectionEvent(projection, () => false)).rejects.toThrow(/signature/i);
  });

  it.each([{ inbox: [] }, { inbox: ["wss://inbox.example"] }])("publishes only v1 tags with inbox $inbox", async ({ inbox }) => {
    const state = open();
    const projection = await createProjectionTemplate(state, maker, state.created_at, inbox);
    const market = await marketId({ baseUnit: "sat", quoteUnit: "usd",
      baseMint: "https://mint.example", quoteMint: "https://quote.example" });

    expect(projection.kind).toBe(30078);
    const expectedTags = [
      ["d", `granola:order:v1:${orderId}`],
      ["t", "granola-order"],
      ["v", "1"],
      ["s", "open"],
      ["side", "sell"],
      ...inbox.map(relay => ["inbox", relay]),
      ["m", market],
      ["expiration", String(state.expires_at)]
    ];
    expect(projection.tags).toHaveLength(expectedTags.length);
    expect(projection.tags).toEqual(expect.arrayContaining(expectedTags));
    expect(JSON.parse(projection.content)).toEqual(state);
    expect(JSON.parse(projection.content)).not.toHaveProperty("head");
  });

  it("uses one standard expiration tag bound to the signed order deadline", async () => {
    const event = await signed();
    expect(event.tags.filter(tag => tag[0] === "expiration")).toEqual([
      ["expiration", String(open().expires_at)]
    ]);
    expect(event.tags.some(tag => tag[0] === "expires_at")).toBe(false);
    await expect(parseProjectionEvent(event, () => true)).resolves.toMatchObject({ state: open() });

    const withoutExpiration = event.tags.filter(tag => tag[0] !== "expiration");
    for (const tags of [
      withoutExpiration,
      [...event.tags, ["expiration", String(open().expires_at)]],
      [...withoutExpiration, ["expiration", String(open().expires_at + 1)]]
    ]) {
      await expect(parseProjectionEvent({ ...event, tags }, () => true))
        .rejects.toThrow(/expiration/i);
    }
  });

  function reservedOrder() {
    return reserveOrder(open(), {
      reservationId: "22222222-2222-4222-8222-222222222222",
      amount: "100",
      acceptedAt: 1_700_000_001,
      expiresAt: 1_700_000_600,
      proposalEventId: "d".repeat(64),
      takerCommitment: "e".repeat(64)
    });
  }

  it("limits public fields to the order schema, including nested reservation data", async () => {
    const state = JSON.parse((await signed(reservedOrder())).content);
    expect(Object.keys(state).sort()).toEqual([...orderSchema.required].sort());
    expect(Object.keys(state.offered).sort()).toEqual([...orderSchema.$defs.asset.required].sort());
    expect(Object.keys(state.requested).sort()).toEqual([...orderSchema.properties.requested.required].sort());
    expect(Object.keys(state.reservation).sort()).toEqual([...orderSchema.$defs.reservation.required].sort());
  });

  it("rejects extra reservation metadata on both publication and ingestion", async () => {
    const state = reservedOrder();
    const valid = await signed(state);
    Object.assign(state.reservation!, { privateNote: "synthetic" });
    await expect(createProjectionTemplate(state, maker, valid.created_at)).rejects.toThrow(/canonical/i);
    await expect(parseProjectionEvent({ ...valid, content: JSON.stringify(state) }, () => true))
      .rejects.toThrow(/canonical/i);
  });

  it("keeps the same d tag while event ID and revision change", async () => {
    const initial = await signed();
    const reservedState = reservedOrder();
    const reserved = await signed(
      reservedState,
      "f".repeat(64),
      reservedState.reservation!.accepted_at
    );

    expect(reserved.id).not.toBe(initial.id);
    expect(reservedState.revision).toBe("1");
    expect(reserved.tags.find((tag) => tag[0] === "d")).toEqual(
      initial.tags.find((tag) => tag[0] === "d")
    );
  });

  it("parses a signed canonical projection as authoritative current state", async () => {
    const event = await signed();
    await expect(parseProjectionEvent(event, () => true)).resolves.toEqual({
      address: `30078:${maker}:granola:order:v1:${orderId}`,
      eventId: event.id,
      makerPubkey: maker,
      verified: true,
      state: open()
    });
  });

  it("rejects chain tags, embedded heads, and noncanonical state", async () => {
    const event = await signed();
    await expect(parseProjectionEvent({
      ...event,
      tags: [...event.tags, ["e", "d".repeat(64)]]
    }, () => true)).rejects.toThrow(/predecessor/i);

    await expect(parseProjectionEvent({
      ...event,
      content: JSON.stringify({ ...open(), head: "d".repeat(64) })
    }, () => true)).rejects.toThrow(/canonical/i);

    await expect(parseProjectionEvent({
      ...event,
      content: JSON.stringify({ ...open(), revision: "01" })
    }, () => true)).rejects.toThrow(/canonical/i);
  });

  it("rejects invalid signatures and mismatched indexes", async () => {
    const event = await signed();
    await expect(parseProjectionEvent(event, () => false))
      .rejects.toThrow(/signature/i);
    await expect(parseProjectionEvent({
      ...event,
      tags: event.tags.map((tag) =>
        tag[0] === "s" ? ["s", "filled"] : tag
      )
    }, () => true)).rejects.toThrow(/status/i);
  });
});
