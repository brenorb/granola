import { afterEach, describe, expect, it, vi } from "vitest";
import { isMintOperationError } from "@cashu/cashu-ts";
import { boundedMintRequest } from "./request.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("bounded mint HTTP", () => {
  it.each(["connection", "response body"])("times out a stalled %s", async stall => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
      signal = init.signal;
      if (stall === "connection") return new Promise<Response>(() => undefined);
      return { ok: true, status: 200, text: () => new Promise<string>(() => undefined) };
    }));
    const rejected = expect(boundedMintRequest({ endpoint: "https://mint.invalid/v1/info", requestTimeout: 20 }))
      .rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(20);
    await rejected;
    expect(signal?.aborted).toBe(true);
  });
  it("preserves protocol error codes without reflecting remote detail", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: 11001, detail: "remote-secret-sentinel" }), { status: 400 }));
    try { await boundedMintRequest({ endpoint: "https://mint.invalid/v1/swap", requestBody: {} }); }
    catch (error) {
      expect(isMintOperationError(error)).toBe(true);
      expect((error as { code: number }).code).toBe(11001);
      expect(String(error).includes("remote-secret-sentinel")).toBe(false);
      return;
    }
    throw new Error("Expected a mint protocol error");
  });
  it("preserves exact JSON integers and private request defaults", async () => {
    const fetch = vi.fn(async () => new Response('{"amount":9007199254740993}'));
    vi.stubGlobal("fetch", fetch);
    const result = await boundedMintRequest<{ amount: bigint }>({ endpoint: "https://mint.invalid/v1/swap", requestBody: { amount: 9007199254740993n } });
    expect(result.amount).toBe(9007199254740993n);
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      body: '{"amount":9007199254740993}', credentials: "omit", referrerPolicy: "no-referrer"
    }));
  });
});
