import { describe, expect, it, vi } from "vitest";
import { RESOURCE_LIMITS, ResourceLimitError } from "../core/resource-limits.js";

import {
  createProjectionTemplate,
  parseProjectionEvent,
  type NostrEvent
} from "./events.js";
import { createOrderState, reserveOrder } from "./model.js";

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
  createdAt = state.created_at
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

  it("publishes the complete v1 state in one parameterized replaceable event", async () => {
    const state = open();
    const projection = await createProjectionTemplate(state, maker);

    expect(projection.kind).toBe(30078);
    expect(projection.tags).toEqual(expect.arrayContaining([
      ["d", `granola:order:v1:${orderId}`],
      ["t", "granola-order"],
      ["v", "1"],
      ["s", "open"],
      ["side", "sell"]
    ]));
    expect(projection.tags.some((tag) => tag[0] === "e")).toBe(false);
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

  it("keeps the same d tag while event ID and revision change", async () => {
    const initial = await signed();
    const reservedState = reserveOrder(open(), {
      reservationId: "22222222-2222-4222-8222-222222222222",
      amount: "100",
      acceptedAt: 1_700_000_001,
      expiresAt: 1_700_000_600,
      proposalEventId: "d".repeat(64),
      takerCommitment: "e".repeat(64)
    });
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
