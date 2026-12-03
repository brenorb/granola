import { afterEach, describe, expect, it, vi } from "vitest";
import { isMintOperationError } from "@cashu/cashu-ts";
import { boundedMintRequest } from "./request.js";
import { HTTP_LIMITS } from "../core/http-budget.js";
import { ResourceLimitError } from "../core/resource-limits.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("bounded mint HTTP", () => {
  it("rejects aggregate concurrency immediately without queueing a delayed financial POST", async () => {
    const release: Array<(response: Response) => void> = [];
    const fetch = vi.fn(() => new Promise<Response>(resolve => release.push(resolve)));
    vi.stubGlobal("fetch", fetch);
    const pending = Array.from({ length: HTTP_LIMITS.active }, () => boundedMintRequest({ endpoint: "https://mint.invalid/v1/info" }));
    await expect(boundedMintRequest({ endpoint: "https://mint.invalid/v1/swap", requestBody: {} })).rejects.toThrow(ResourceLimitError);
    expect(fetch).toHaveBeenCalledTimes(HTTP_LIMITS.active);
    for (const resolve of release) resolve(new Response("{}"));
    await Promise.all(pending);
    expect(fetch).toHaveBeenCalledTimes(HTTP_LIMITS.active);
    vi.stubGlobal("fetch", async () => new Response("{}"));
    await expect(boundedMintRequest({ endpoint: "https://mint.invalid/v1/info" })).resolves.toEqual({});
  });
  it("rejects excessive request structure before submission and response work before SDK use", async () => {
    const fetch = vi.fn(async () => new Response('{"amount":' + "9".repeat(33) + "}"));
    vi.stubGlobal("fetch", fetch);
    await expect(boundedMintRequest({ endpoint: "https://mint.invalid/v1/swap",
      requestBody: { inputs: Array(4097).fill(null) } })).rejects.toThrow(ResourceLimitError);
    expect(fetch).not.toHaveBeenCalled();
    await expect(boundedMintRequest({ endpoint: "https://mint.invalid/v1/info" })).rejects.toThrow(ResourceLimitError);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ keys: Array(4097).fill(null) })));
    await expect(boundedMintRequest({ endpoint: "https://mint.invalid/v1/keys" })).rejects.toThrow(ResourceLimitError);
  });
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
      body: '{"amount":9007199254740993}', credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store"
    }));
  });
});
