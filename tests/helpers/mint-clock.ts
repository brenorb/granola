import { MintClockSampler } from "../../src/cashu/mint-clock.js";

/** Synthetic NUT-06 response through the real sampler; no network or bypass of evidence validation. */
export function offlineMintClock(mintUrl: string, time: number, elapsed: () => number = () => 0) {
  return new MintClockSampler(async <T>() => ({ time } as T), elapsed).sample(mintUrl);
}
