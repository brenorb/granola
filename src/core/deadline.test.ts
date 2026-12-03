import { afterEach, describe, expect, it, vi } from "vitest";
import { withDeadline } from "./deadline.js";

afterEach(() => vi.useRealTimers());
describe("operation deadlines", () => {
  it("aborts and rejects even when an operation ignores cancellation", async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const pending = withDeadline(async value => { signal = value; return new Promise<void>(() => undefined); }, 20, "timed out");
    const rejected = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(20);
    await rejected;
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans timers after success and respects caller cancellation", async () => {
    vi.useFakeTimers();
    await expect(withDeadline(async () => "done", 20, "timed out")).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
    const controller = new AbortController();
    const pending = withDeadline(async () => new Promise<void>(() => undefined), 20, "cancelled", controller.signal);
    const rejected = expect(pending).rejects.toThrow("cancelled");
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});
