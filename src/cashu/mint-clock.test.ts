import type { RequestFn } from "@cashu/cashu-ts";
import { describe, expect, it, vi } from "vitest";
import { assertAlignedMintClock, MintClockSampler, mintClockBounds, MINT_CLOCK_LIMITS } from "./mint-clock.js";

const mint = "https://offline.invalid";
const now = 1_800_000_000;
function setup(time: unknown = now) {
  let tick = 0;
  const request = vi.fn(async () => ({ time }));
  const sampler = new MintClockSampler(request as unknown as RequestFn, () => tick);
  return { request, sampler, tick: (value: number) => { tick = value; } };
}

describe("independent NUT-06 mint clock evidence", () => {
  it("samples the exact mint afresh and never substitutes local time or cached metadata", async () => {
    const h = setup(now + 10);
    const sample = await h.sampler.sample(mint + "/");
    expect(sample).toEqual({ mintUrl: mint, serverTime: now + 10 });
    expect(Object.isFrozen(sample)).toBe(true);
    expect(assertAlignedMintClock(sample, mint, now)).toBe(now + 11);
    await h.sampler.sample(mint);
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.request).toHaveBeenCalledWith({ endpoint: `${mint}/v1/info`, requestTimeout: MINT_CLOCK_LIMITS.requestMs });
  });
  it.each([undefined, null, "1800000000", NaN, -1, 1.5, 8_640_000_000_001])("rejects unsupported or invalid server time %s", async time => {
    const h = setup(time);
    if (time === undefined) h.request.mockResolvedValueOnce({} as { time: unknown });
    await expect(h.sampler.sample(mint)).rejects.toThrow("valid NUT-06 server clock");
  });
  it("bounds request/body-read uncertainty and includes it when checking the full drift interval", async () => {
    const h = setup(now + 25);
    h.request.mockImplementationOnce(async () => { h.tick(5000); return { time: now + 25 }; });
    const sample = await h.sampler.sample(mint);
    expect(mintClockBounds(sample, mint)).toEqual({ earliest: now + 25, latest: now + 31 });
    expect(() => assertAlignedMintClock(sample, mint, now)).toThrow("more than 30 seconds");
    h.request.mockImplementationOnce(async () => { h.tick(10001); return { time: now }; });
    await expect(h.sampler.sample(mint)).rejects.toThrow("uncertainty");
  });
  it("rejects a slow/stale sample, another mint's sample, and copied or manufactured evidence", async () => {
    const h = setup();
    const sample = await h.sampler.sample(mint);
    expect(() => mintClockBounds(sample, "https://other.invalid")).toThrow("another mint");
    expect(() => mintClockBounds({ ...sample }, mint)).toThrow("evidence is stale");
    expect(() => mintClockBounds({ mintUrl: mint, serverTime: now }, mint)).toThrow("evidence is stale");
    h.tick(MINT_CLOCK_LIMITS.freshnessMs + 1);
    expect(() => mintClockBounds(sample, mint)).toThrow("evidence is stale");
  });
});
