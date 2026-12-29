import { describe, expect, test } from "bun:test";
import { cpuMs, growthRatio } from "./helpers.ts";

/** Keeps the thread busy for `ms` milliseconds of CPU time. */
function busy(ms: number): void {
  const until = cpuMs() + ms;
  while (cpuMs() < until) {
    // Spinning: the work of a measured run, or a pause such as a collection landing in it.
  }
}

/**
 * A run that takes `small` ms at size 1 and `large` ms at size 8, with 50 ms more on the first run
 * of the pairs (counted per size, from 0: pairs 0 and 1 warm up) listed in `stalled`. A pair runs size
 * 1 eight times, size 8 once: for a side of any length (`sideMs` 0).
 */
function scripted(small: number, large: number, stalled: { 1?: number[]; 8?: number[] }) {
  const turns = { 1: 0, 8: 0 };
  return (size: number) => {
    const at = size === 1 ? 1 : 8;
    const pair = turns[at]++ / (8 / at);
    busy((at === 1 ? small : large) + ((stalled[at] ?? []).includes(pair) ? 50 : 0));
  };
}

/** A linear run that fills memory: 1 ms per unit of `size`, and a 16 ms collection every 4 units. */
function collecting() {
  let units = 0;
  return (size: number) => {
    for (let i = 0; i < size; i++) busy(++units % 4 === 0 ? 17 : 1);
  };
}

describe("growthRatio", () => {
  test("a quadratic run still shows when a pause lands on two of its small runs", () => {
    // Sixty-four times as long, as eight times the size gives when quadratic.
    expect(growthRatio(scripted(4, 256, { 1: [2, 3] }), 1, 8, 0)).toBeGreaterThan(24);
  });

  test("a linear run stays linear when a pause lands on two of its large runs", () => {
    // Eight times as long, as eight times the size gives when linear.
    expect(growthRatio(scripted(4, 32, { 8: [2, 3] }), 1, 8, 0)).toBeLessThan(24);
  });

  test("a linear run stays linear when most of its small runs end before a collection (#178)", () => {
    expect(growthRatio(collecting(), 1, 8, 0)).toBeLessThan(24);
  });

  test("a quick linear run stays linear when a pause lands on each of its large sides (#80)", () => {
    // 0.1 ms per unit of size, and 30 ms more in each side: the runs of one follow each other.
    let last = 0;
    const paused = (size: number) => {
      busy(size / 10 + (size === 8 && last !== 8 ? 30 : 0));
      last = size;
    };
    expect(growthRatio(paused, 1, 8)).toBeLessThan(24);
  });
});
