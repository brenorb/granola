export type NonRegressingUnixClock = (notBefore?: number) => number;
const clocks = new WeakSet<NonRegressingUnixClock>();

/** Elapsed time survives wall-clock rollback; a durable local timestamp seeds reload recovery. */
export function nonRegressingUnixClock(
  wall: () => number = () => Math.floor(Date.now() / 1000),
  elapsed: () => number = () => performance.now()
): NonRegressingUnixClock {
  // Runtime components must share the same floor and elapsed-time anchor.
  if (clocks.has(wall)) return wall as NonRegressingUnixClock;
  let anchor: number | undefined;
  let anchorTick = 0;
  let previousTick: number | undefined;
  const clock: NonRegressingUnixClock = (notBefore = 0) => {
    const sample = wall();
    const tick = elapsed();
    if (!Number.isSafeInteger(sample) || sample < 0 || !Number.isSafeInteger(notBefore) || notBefore < 0 ||
      !Number.isFinite(tick) || tick < 0) throw new Error("Clock sample is invalid");
    const highTick = Math.max(previousTick ?? tick, tick);
    if (anchor === undefined) { anchor = Math.max(sample, notBefore); anchorTick = highTick; }
    const projected = anchor + (highTick - anchorTick) / 1000;
    const next = Math.max(sample, projected, notBefore);
    if (!Number.isSafeInteger(Math.floor(next))) throw new Error("Clock sample is invalid");
    // Keep one elapsed-time anchor; accumulating tiny deltas loses precision at epoch scale.
    if (next > projected) { anchor = next; anchorTick = highTick; }
    previousTick = highTick;
    return Math.floor(next);
  };
  clocks.add(clock);
  return clock;
}
