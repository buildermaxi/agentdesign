import { describe, expect, test } from "bun:test";
import { boundedCache } from "../src/bounded-cache.ts";

describe("boundedCache", () => {
  test("computes a key once, then gives the kept value", () => {
    const cache = boundedCache<number>(10, 100);
    let calls = 0;
    expect(cache.get("a", () => ++calls)).toBe(1);
    expect(cache.get("a", () => ++calls)).toBe(1);
    expect(calls).toBe(1);
  });

  test("empties itself when full, and never keeps a key longer than its limit", () => {
    const cache = boundedCache<string>(2, 3);
    let calls = 0;
    const compute = () => String(++calls);
    cache.get("a", compute);
    cache.get("b", compute);
    // Full: `c` empties it, so `a` is computed again.
    cache.get("c", compute);
    expect(cache.get("a", compute)).toBe("4");
    expect(cache.get("long", compute)).toBe("5");
    expect(cache.get("long", compute)).toBe("6");
  });
});
