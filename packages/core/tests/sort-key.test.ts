import { describe, expect, test } from "bun:test";
import { isSortKey, keyBetween, keysBetween, type SortKey } from "../src/index.ts";

const SMALLEST_INTEGER = "A" + "0".repeat(26);
const LARGEST_INTEGER = "z".repeat(27);

/** Deterministic PRNG (mulberry32), so the random-insertion test is reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function expectBetween(key: SortKey, before: SortKey | null, after: SortKey | null): void {
  expect(isSortKey(key)).toBe(true);
  if (before !== null) expect(before < key).toBe(true);
  if (after !== null) expect(key < after).toBe(true);
}

function expectStrictlySorted(keys: SortKey[]): void {
  for (let i = 1; i < keys.length; i++) {
    expect((keys[i - 1] as SortKey) < (keys[i] as SortKey)).toBe(true);
  }
}

function longest(keys: SortKey[]): number {
  return Math.max(...keys.map((key) => key.length));
}

/** Bound pairs covering every null / non-null combination, plus integer-part edge cases. */
const BOUNDS: [SortKey | null, SortKey | null][] = [
  [null, null],
  ["a0", null],
  [null, "a0"],
  ["a0", "a1"],
  ["a0V", "a0W"],
  ["Zz", "a0"],
  ["a0zzz", "a1"],
  [null, "A" + "0".repeat(25) + "1"],
  [null, SMALLEST_INTEGER + "1"],
  [LARGEST_INTEGER, null],
];

describe("keyBetween", () => {
  test.each(BOUNDS)("returns a valid key strictly between %p and %p", (before, after) => {
    expectBetween(keyBetween(before, after), before, after);
  });

  test("starts an empty list at the zero key and moves by whole integers at the ends", () => {
    expect(keyBetween(null, null)).toBe("a0");
    expect(keyBetween("a0", null)).toBe("a1");
    expect(keyBetween(null, "a0")).toBe("Zz");
    expect(keyBetween("az", null)).toBe("b00");
    expect(keyBetween(null, "Z0")).toBe("Yzz");
  });

  test("handles a very long valid key without overflowing the stack", () => {
    const long = "a0" + "z".repeat(100_000);
    expectBetween(keyBetween(long, "a1"), long, "a1");
    expectBetween(keyBetween(long, null), long, null);
    expectBetween(keyBetween("a0", long), "a0", long);
  });

  test("is deterministic", () => {
    expect(keyBetween("a0", "a1")).toBe(keyBetween("a0", "a1"));
  });

  test("2,000 insertions at random positions keep the list strictly sorted (fixed seed)", () => {
    const random = seededRandom(42);
    const keys: SortKey[] = [];
    for (let i = 0; i < 2000; i++) {
      const index = Math.floor(random() * (keys.length + 1));
      const key = keyBetween(keys[index - 1] ?? null, keys[index] ?? null);
      expect(isSortKey(key)).toBe(true);
      keys.splice(index, 0, key);
    }
    expect(keys).toHaveLength(2000);
    expectStrictlySorted(keys);
    expect(new Set(keys).size).toBe(2000);
  });

  test("1,000 appends then 1,000 prepends keep every key within 8 characters", () => {
    const keys: SortKey[] = [];
    for (let i = 0; i < 1000; i++) keys.push(keyBetween(keys.at(-1) ?? null, null));
    for (let i = 0; i < 1000; i++) keys.unshift(keyBetween(null, keys[0] ?? null));
    expectStrictlySorted(keys);
    expect(longest(keys)).toBeLessThanOrEqual(8);
  });

  test.each(["after the left neighbor", "before the right neighbor"])(
    "200 successive insertions between the same two neighbors succeed (%s)",
    (side) => {
      let left: SortKey = "a0";
      let right: SortKey = "a1";
      for (let i = 0; i < 200; i++) {
        const key = keyBetween(left, right);
        expectBetween(key, left, right);
        if (side === "after the left neighbor") right = key;
        else left = key;
      }
    },
  );

  test.each([
    ["a1", "a0"],
    ["a0", "a0"],
    ["b00", "az"],
  ])("throws when before %p is not below after %p", (before, after) => {
    expect(() => keyBetween(before, after)).toThrow(RangeError);
  });

  test.each([
    ["", null],
    [null, "a00"],
    ["a0-", "a1"],
    [SMALLEST_INTEGER, null],
  ])("throws on invalid bounds %p, %p", (before, after) => {
    expect(() => keyBetween(before, after)).toThrow(TypeError);
  });

  test("throws on a bound that is not a string at runtime", () => {
    expect(() => keyBetween(undefined as unknown as null, null)).toThrow(TypeError);
    expect(() => keyBetween(null, 7 as unknown as SortKey)).toThrow(TypeError);
  });
});

describe("keysBetween", () => {
  for (const count of [0, 1, 50]) {
    test.each(BOUNDS)(
      `returns ${count} increasing valid keys strictly between %p and %p`,
      (before, after) => {
        const keys = keysBetween(before, after, count);
        expect(keys).toHaveLength(count);
        expectStrictlySorted(keys);
        for (const key of keys) expectBetween(key, before, after);
      },
    );
  }

  test("keeps keys shorter than 50 chained keyBetween calls between neighboring bounds", () => {
    const before = "a0";
    const after = "a1";
    const chained: SortKey[] = [];
    let key = before;
    for (let i = 0; i < 50; i++) chained.push((key = keyBetween(key, after)));

    expect(longest(keysBetween(before, after, 50))).toBeLessThan(longest(chained));
    // Absolute bound too: chaining towards either bound also beats chaining towards the other one.
    expect(longest(keysBetween(before, after, 50))).toBeLessThanOrEqual(4);
  });

  test("returns [] for a count of 0", () => {
    expect(keysBetween("a0", "a1", 0)).toEqual([]);
  });

  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("throws on count %p", (count) => {
    expect(() => keysBetween(null, null, count)).toThrow(RangeError);
  });

  test("throws on invalid or misordered bounds, even for a count of 0", () => {
    expect(() => keysBetween("a1", "a0", 0)).toThrow(RangeError);
    expect(() => keysBetween("a1", "a1", 3)).toThrow(RangeError);
    expect(() => keysBetween("x", null, 0)).toThrow(TypeError);
    expect(() => keysBetween(null, "a0 ", 2)).toThrow(TypeError);
  });
});

describe("isSortKey", () => {
  test.each([
    "a0",
    "a1",
    "Zz",
    "b00",
    "a0V",
    "a00V",
    "Yzz",
    SMALLEST_INTEGER + "V",
    LARGEST_INTEGER,
  ])("accepts %p", (key) => {
    expect(isSortKey(key)).toBe(true);
  });

  // Each case is wrapped in an array: `test.each` spreads array cases into arguments.
  test.each([[undefined], [null], [0], [1], [true], [{}], [["a0"]], [new String("a0")]])(
    "rejects the non-string %p",
    (value) => {
      expect(isSortKey(value)).toBe(false);
    },
  );

  test("rejects the empty string", () => {
    expect(isSortKey("")).toBe(false);
  });

  test.each(["a0-", "a0 ", "a0é", "a0_", "a😀", "a0\n"])(
    "rejects %p, which has a character outside the alphabet",
    (value) => {
      expect(isSortKey(value)).toBe(false);
    },
  );

  test.each([
    ["a", "integer part too short"],
    ["b0", "integer part too short"],
    ["Y0", "integer part too short"],
    ["0a", "no integer head"],
    ["a00", "fraction ends with 0"],
    ["a0V0", "fraction ends with 0"],
    [SMALLEST_INTEGER, "smallest integer: nothing fits below it"],
  ])("rejects %p (%s)", (value) => {
    expect(isSortKey(value)).toBe(false);
  });

  test("never throws", () => {
    const hostile = {
      toString() {
        throw new Error("boom");
      },
    };
    expect(isSortKey(hostile)).toBe(false);
    expect(isSortKey(Symbol("a0"))).toBe(false);
  });
});
