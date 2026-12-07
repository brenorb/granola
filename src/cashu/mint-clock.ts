import type { RequestFn } from "@cashu/cashu-ts";
import { normalizeMintUrl } from "../core/wallet.js";
import { boundedMintRequest } from "./request.js";

export const MINT_CLOCK_LIMITS = Object.freeze({ requestMs: 5000, freshnessMs: 5000, skewSeconds: 30 });
/** Local mode assumes an accurate host clock; required mode also gates on mint time. */
export type MintClockPolicy = "local" | "required";
export interface MintClockSample {
  readonly mintUrl: string;
  readonly serverTime: number;
}
interface ClockEvidence { elapsed: () => number; receivedAt: number; duration: number }
const evidence = new WeakMap<MintClockSample, ClockEvidence>();

/** Fresh NUT-06 time from the mint's HTTPS endpoint, never the SDK metadata cache or HTTP Date. */
export class MintClockSampler {
  constructor(private readonly request: RequestFn = boundedMintRequest,
    private readonly elapsed: () => number = () => performance.now()) {}

  async sample(mintUrl: string): Promise<MintClockSample> {
    const mint = normalizeMintUrl(mintUrl);
    const startedAt = this.elapsed();
    const info = await this.request<unknown>({ endpoint: `${mint}/v1/info`, requestTimeout: MINT_CLOCK_LIMITS.requestMs });
    const receivedAt = this.elapsed();
    const duration = receivedAt - startedAt;
    if (!Number.isFinite(duration) || duration < 0 || duration > MINT_CLOCK_LIMITS.requestMs) {
      throw new Error("Mint clock request uncertainty exceeds five seconds");
    }
    const serverTime = info && typeof info === "object" && !Array.isArray(info)
      ? (info as { time?: unknown }).time : undefined;
    if (typeof serverTime !== "number" || !Number.isSafeInteger(serverTime) || serverTime < 0 || serverTime > 8_640_000_000_000) {
      throw new Error("Mint does not report a valid NUT-06 server clock");
    }
    const sample = Object.freeze({ mintUrl: mint, serverTime });
    evidence.set(sample, { elapsed: this.elapsed, receivedAt, duration });
    return sample;
  }
}

/** Include integer-second quantization and the whole request/body-read interval in uncertainty. */
export function mintClockBounds(sample: MintClockSample, mintUrl: string): { earliest: number; latest: number } {
  const observed = evidence.get(sample);
  if (!observed || sample.mintUrl !== normalizeMintUrl(mintUrl)) {
    throw new Error("Mint clock evidence is stale or belongs to another mint");
  }
  const age = observed.elapsed() - observed.receivedAt;
  if (!Number.isFinite(age) || age < 0 || age > MINT_CLOCK_LIMITS.freshnessMs) {
    throw new Error("Mint clock evidence is stale or belongs to another mint");
  }
  return { earliest: sample.serverTime + Math.floor(age / 1000),
    latest: sample.serverTime + 1 + Math.ceil((observed.duration + age) / 1000) };
}

export function assertAlignedMintClock(sample: MintClockSample, mintUrl: string, localNow: number): number {
  const bounds = mintClockBounds(sample, mintUrl);
  if (!Number.isSafeInteger(localNow) || localNow < 0 ||
    bounds.earliest < localNow - MINT_CLOCK_LIMITS.skewSeconds || bounds.latest > localNow + MINT_CLOCK_LIMITS.skewSeconds) {
    throw new Error("Mint clock differs from the local clock by more than 30 seconds");
  }
  return bounds.latest;
}
