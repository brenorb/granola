import { Mint, MintInfo, Wallet, injectWebSocketImpl, type Proof } from "@cashu/cashu-ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TestWebSocket } from "../../tests/helpers/websocket.js";
import { RELAY_WIRE_LIMITS } from "../nostr/bounded-websocket.js";
import { waitForProofsSpent } from "./proof-subscription.js";

const nativeWebSocket = globalThis.WebSocket;
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("WebSocket", TestWebSocket); });
afterEach(() => {
  TestWebSocket.reset(); injectWebSocketImpl(nativeWebSocket);
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});

function wallet() {
  const value = new Wallet(new Mint("https://testnut.cashu.space"), { unit: "sat" });
  vi.spyOn(value, "getMintInfo").mockReturnValue(new MintInfo({
    name: "offline fixture", pubkey: "", version: "test", contact: [],
    nuts: { "4": { disabled: false, methods: [] }, "5": { disabled: false, methods: [] },
      "17": { supported: [{ unit: "sat", method: "bolt11", commands: ["proof_state"] }] } }
  }));
  return value;
}
type Rpc = { method: string; id: number; params: { kind: string; filters: string[]; subId: string } };

describe("bounded mint notifications through the pinned Cashu SDK", () => {
  it("delivers a successful proof notification and cleans up without HTTP fallback", async () => {
    const requests: Rpc[] = [];
    TestWebSocket.script = (socket, raw) => {
      const request = raw as unknown as Rpc;
      requests.push(request);
      if (request.method !== "subscribe") return;
      socket.message(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { status: "OK", subId: request.params.subId } }));
      socket.message(JSON.stringify({ jsonrpc: "2.0", method: "subscribe", params: {
        subId: request.params.subId, payload: { Y: request.params.filters[0], state: "SPENT", witness: null }
      } }));
    };
    const value = wallet();
    const disconnect = vi.spyOn(value.mint, "disconnectWebSocket");
    const http = vi.spyOn(value, "checkProofsStates");
    const wait = waitForProofsSpent(value, [{ secret: "offline-notification-fixture" }] as Proof[]);
    await vi.advanceTimersByTimeAsync(20);
    await wait;
    expect(requests.map(request => request.method)).toEqual(["subscribe", "unsubscribe"]);
    expect(requests[0]!.params.kind).toBe("proof_state");
    expect(TestWebSocket.instances[0]!.url).toBe("wss://testnut.cashu.space/v1/ws");
    expect(disconnect).toHaveBeenCalledOnce();
    expect(value.mint.webSocketConnection?.activeSubscriptions).toEqual([]);
    expect(http).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes oversized input before the SDK can queue or parse a notification", async () => {
    TestWebSocket.script = (socket, raw) => {
      const request = raw as unknown as Rpc;
      if (request.method !== "subscribe") return;
      socket.message("x".repeat(RELAY_WIRE_LIMITS.frameBytes + 1));
    };
    const value = wallet();
    const wait = waitForProofsSpent(value, [{ secret: "offline-overflow-fixture" }] as Proof[]);
    await vi.advanceTimersByTimeAsync(20);
    await wait;
    expect(TestWebSocket.instances[0]!.closeCode).toBe(4009);
    expect(value.mint.webSocketConnection?.activeSubscriptions).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves notification-free hosts available for authoritative HTTP checks", async () => {
    vi.stubGlobal("WebSocket", undefined);
    const value = wallet();
    const subscribe = vi.spyOn(value.on, "proofStateUpdates");
    await waitForProofsSpent(value, [{ secret: "offline-no-websocket-fixture" }] as Proof[]);
    expect(subscribe).not.toHaveBeenCalled();
    expect(TestWebSocket.instances).toHaveLength(0);
  });
});
