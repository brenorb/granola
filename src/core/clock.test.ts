import { describe, expect, it } from "vitest";
import { nonRegressingUnixClock } from "./clock.js";

describe("non-regressing settlement scheduling clock", () => {
  it("continues through wall-clock rollback and preserves elapsed fractions across frequent reads", () => {
    let wall = 1_800_000_000;
    let tick = 0;
    const clock = nonRegressingUnixClock(() => wall, () => tick);
    expect(clock()).toBe(wall);
    wall -= 3600;
    for (let i = 1; i <= 2000; i++) { tick = i; clock(); }
    expect(clock()).toBe(1_800_000_002);
    tick = 600_000;
    expect(clock()).toBe(1_800_000_600);
  });
  it("seeds a reload from a durable floor and shares that floor across runtime components", () => {
    let tick = 50;
    const clock = nonRegressingUnixClock(() => 1_799_996_400, () => tick);
    const other = nonRegressingUnixClock(clock);
    expect(other).toBe(clock);
    expect(clock(1_800_000_600)).toBe(1_800_000_600);
    tick += 60_000;
    expect(other()).toBe(1_800_000_660);
  });
  it("honors forward wall adjustments without counting the elapsed interval twice", () => {
    let wall = 1000;
    let tick = 0;
    const clock = nonRegressingUnixClock(() => wall, () => tick);
    expect(clock()).toBe(1000);
    tick = 1000; wall = 2000;
    expect(clock()).toBe(2000);
    tick = 2000;
    expect(clock()).toBe(2001);
    tick = 1000;
    expect(clock()).toBe(2001);
    tick = 2000;
    expect(clock()).toBe(2001);
  });
  it("rejects invalid samples or durable floors without poisoning future reads", () => {
    let wall = NaN;
    const clock = nonRegressingUnixClock(() => wall, () => 0);
    expect(() => clock()).toThrow("Clock sample is invalid");
    wall = 1000;
    expect(() => clock(Infinity)).toThrow("Clock sample is invalid");
    expect(clock()).toBe(1000);
  });
});
