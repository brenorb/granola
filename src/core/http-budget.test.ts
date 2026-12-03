import { describe, expect, it, vi } from "vitest";
import { checkJsonWork, HTTP_LIMITS, readBoundedResponseText } from "./http-budget.js";
import { ResourceLimitError } from "./resource-limits.js";

describe("HTTP body budgets", () => {
  it("cancels an oversized stream instead of reading to completion", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(33)); }, cancel
    }));
    await expect(readBoundedResponseText(response, 32, new AbortController().signal)).rejects.toThrow(ResourceLimitError);
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });
  it("rejects an advertised oversized body before reading it", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { headers: { "Content-Length": "33" } });
    await expect(readBoundedResponseText(response, 32, new AbortController().signal)).rejects.toThrow(ResourceLimitError);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("bounds empty or tiny chunk work and cancels a stalled read on abort", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array()); }, cancel
    }));
    await expect(readBoundedResponseText(response, HTTP_LIMITS.mintBytes, new AbortController().signal))
      .rejects.toThrow(ResourceLimitError);
    expect(cancel).toHaveBeenCalledOnce();
    const abort = new AbortController();
    const stalledCancel = vi.fn();
    const stalled = new Response(new ReadableStream({ cancel: stalledCancel }));
    const read = readBoundedResponseText(stalled, 32, abort.signal);
    abort.abort();
    await expect(read).rejects.toThrow();
    expect(stalledCancel).toHaveBeenCalledOnce();
    expect(stalled.body?.locked).toBe(false);
  });
  it("preserves split UTF-8 and rejects excessive nesting and numeric literals before parsing", async () => {
    const response = new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array([0xc3])); controller.enqueue(new Uint8Array([0xa9])); controller.close();
    } }));
    expect(await readBoundedResponseText(response, 2, new AbortController().signal)).toBe("é");
    expect(() => checkJsonWork("[".repeat(65) + "0" + "]".repeat(65))).toThrow(ResourceLimitError);
    expect(() => checkJsonWork('{"amount":' + "9".repeat(33) + "}")).toThrow(ResourceLimitError);
    // Scalars and hashes are strings, not financial numeric literals.
    expect(() => checkJsonWork(JSON.stringify({ secret: '"[\\' + "9".repeat(78) }))).not.toThrow();
  });
});
