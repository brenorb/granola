import { afterEach, describe, expect, it, vi } from "vitest";
import { TestWebSocket } from "../../tests/helpers/websocket.js";
import { ResourceLimitError } from "../core/resource-limits.js";
import { RelayWireBudget, boundedWebSocketImplementation } from "./bounded-websocket.js";

afterEach(() => { TestWebSocket.reset(); vi.useRealTimers(); });
const limits = { frameBytes: 100, windowBytes: 150, windowFrames: 4, windowMs: 1000, sockets: 2, connectTimeoutMs: 20 };

describe("bounded relay WebSocket input", () => {
  it("drops oversized or binary frames before the SDK's message handler", () => {
    const Socket = boundedWebSocketImplementation(TestWebSocket as unknown as typeof WebSocket, new RelayWireBudget(() => 0, limits));
    const socket = new Socket("wss://offline.invalid") as unknown as TestWebSocket;
    const onmessage = vi.fn(); socket.onmessage = onmessage;
    socket.message("x".repeat(101));
    socket.message("small");
    expect(onmessage).not.toHaveBeenCalled();
    expect(socket.closeCode).toBe(4009);
    const binary = new Socket("wss://offline.invalid") as unknown as TestWebSocket;
    binary.onmessage = onmessage;
    binary.message(new Uint8Array(10));
    expect(onmessage).not.toHaveBeenCalled();
    expect(binary.closeCode).toBe(4009);
  });
  it("shares byte and frame budgets across sockets and refills only after the window", () => {
    let now = 0;
    const budget = new RelayWireBudget(() => now, limits);
    expect(budget.accept("x".repeat(80))).toBe(true);
    expect(budget.accept("x".repeat(80))).toBe(false);
    now = 1000;
    for (let i = 0; i < 4; i++) expect(budget.accept("x")).toBe(true);
    expect(budget.accept("x")).toBe(false);
  });
  it("rejects excessive JSON nesting and numeric work before SDK parsing", () => {
    const budget = new RelayWireBudget(() => 0, { ...limits, frameBytes: 1024, windowBytes: 4096 });
    expect(budget.accept("[".repeat(65) + "0" + "]".repeat(65))).toBe(false);
    expect(budget.accept('{"amount":' + "9".repeat(33) + "}")).toBe(false);
    expect(budget.accept(JSON.stringify({ witness: "9".repeat(78) }))).toBe(true);
  });
  it("bounds concurrent sockets and releases capacity on close or constructor failure", () => {
    const Socket = boundedWebSocketImplementation(TestWebSocket as unknown as typeof WebSocket, new RelayWireBudget(() => 0, { ...limits, sockets: 1 }));
    TestWebSocket.failConstruction = true;
    expect(() => new Socket("wss://offline.invalid")).toThrow("construction failure");
    TestWebSocket.failConstruction = false;
    const first = new Socket("wss://offline.invalid");
    expect(() => new Socket("wss://offline.invalid")).toThrow(ResourceLimitError);
    first.close();
    const replacement = new Socket("wss://offline.invalid");
    replacement.close();
  });
  it("closes a stalled handshake and returns its socket slot", async () => {
    vi.useFakeTimers(); TestWebSocket.autoOpen = false;
    const Socket = boundedWebSocketImplementation(TestWebSocket as unknown as typeof WebSocket, new RelayWireBudget(() => 0, { ...limits, sockets: 1 }));
    const socket = new Socket("wss://offline.invalid") as unknown as TestWebSocket;
    await vi.advanceTimersByTimeAsync(20);
    expect(socket.closeCode).toBe(4008);
    const next = new Socket("wss://offline.invalid"); next.close();
  });
});
