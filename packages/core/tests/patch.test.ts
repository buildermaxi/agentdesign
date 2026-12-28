import { describe, expect, test } from "bun:test";
import {
  applyPatches,
  type JsonObject,
  type JsonValue,
  type Patch,
  patchesOverlap,
  type PathSegment,
} from "../src/index.ts";

/** Deterministic PRNG (mulberry32), so the property test is reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clone<T extends JsonValue>(value: T): T {
  return structuredClone(value);
}

function expectRejected(
  target: JsonValue,
  patches: Patch[],
  reason: string,
  index = patches.length - 1,
): void {
  const before = clone(target);
  const result = applyPatches(target, patches);
  expect(result).toMatchObject({ ok: false, index, reason });
  if (!result.ok) expect(result.message.length).toBeGreaterThan(0);
  expect(target).toStrictEqual(before);
}

function sample(): JsonObject {
  return { a: { b: 1, list: [10, { c: "x" }] }, s: "text", n: null };
}

describe("add", () => {
  test("inserts an absent key and inverts to remove", () => {
    const doc = sample();
    const result = applyPatches(doc, [{ op: "add", path: ["a", "new"], value: { d: [1] } }]);
    expect(result).toStrictEqual({ ok: true, inverse: [{ op: "remove", path: ["a", "new"] }] });
    expect(doc.a).toStrictEqual({ b: 1, list: [10, { c: "x" }], new: { d: [1] } });
  });

  test("rejects a key that is already present", () => {
    expectRejected(sample(), [{ op: "add", path: ["a", "b"], value: 2 }], "key-exists");
  });

  test("rejects an array index: no insertion into arrays", () => {
    expectRejected(
      sample(),
      [{ op: "add", path: ["a", "list", 2], value: 2 }],
      "array-insert-remove",
    );
  });
});

describe("update", () => {
  test("replaces a present key and inverts to the old value", () => {
    const doc = sample();
    const result = applyPatches(doc, [{ op: "update", path: ["a", "b"], value: [true] }]);
    expect(result).toStrictEqual({
      ok: true,
      inverse: [{ op: "update", path: ["a", "b"], value: 1 }],
    });
    expect(doc).toStrictEqual({ a: { b: [true], list: [10, { c: "x" }] }, s: "text", n: null });
  });

  test("replaces a present array index", () => {
    const doc = sample();
    const result = applyPatches(doc, [{ op: "update", path: ["a", "list", 1], value: "y" }]);
    expect(result).toStrictEqual({
      ok: true,
      inverse: [{ op: "update", path: ["a", "list", 1], value: { c: "x" } }],
    });
    expect(doc.a).toStrictEqual({ b: 1, list: [10, "y"] });
  });

  test("rejects an absent key", () => {
    expectRejected(sample(), [{ op: "update", path: ["a", "zz"], value: 1 }], "key-missing");
  });

  test("rejects an out-of-bounds array index", () => {
    expectRejected(
      sample(),
      [{ op: "update", path: ["a", "list", 2], value: 1 }],
      "index-out-of-bounds",
    );
  });
});

describe("remove", () => {
  test("deletes a present key and inverts to an add of the old value", () => {
    const doc = sample();
    const result = applyPatches(doc, [{ op: "remove", path: ["a"] }]);
    expect(result).toStrictEqual({
      ok: true,
      inverse: [{ op: "add", path: ["a"], value: { b: 1, list: [10, { c: "x" }] } }],
    });
    expect(doc).toStrictEqual({ s: "text", n: null });
    expect(Object.hasOwn(doc, "a")).toBe(false);
  });

  test("rejects an absent key", () => {
    expectRejected(sample(), [{ op: "remove", path: ["zz"] }], "key-missing");
  });

  test("rejects an array index: no removal from arrays", () => {
    expectRejected(sample(), [{ op: "remove", path: ["a", "list", 0] }], "array-insert-remove");
  });
});

describe("paths", () => {
  const ops = [{ op: "add", value: 1 }, { op: "update", value: 1 }, { op: "remove" }] as const;

  for (const base of ops) {
    const make = (path: PathSegment[]): Patch => ({ ...base, path }) as Patch;

    test(`${base.op}: rejects an empty path`, () => {
      expectRejected(sample(), [make([])], "empty-path");
    });

    test(`${base.op}: rejects a missing intermediate key or index`, () => {
      expectRejected(sample(), [make(["zz", "b"])], "missing-parent");
      expectRejected(sample(), [make(["a", "list", 5, "c"])], "missing-parent");
    });

    test(`${base.op}: rejects a path through a primitive`, () => {
      expectRejected(sample(), [make(["s", "length"])], "not-a-container");
      expectRejected(sample(), [make(["n", "x"])], "not-a-container");
    });

    test(`${base.op}: rejects a segment of the wrong kind`, () => {
      expectRejected(sample(), [make(["a", 0])], "invalid-segment");
      expectRejected(sample(), [make(["a", "list", "0", "c"])], "invalid-segment");
      expectRejected(sample(), [make(["a", "list", -1])], "invalid-segment");
      expectRejected(sample(), [make(["a", "list", 0.5])], "invalid-segment");
    });

    test(`${base.op}: checks every intermediate segment and the last one on an array`, () => {
      expectRejected(sample(), [make(["a", "list", 2, "c"])], "missing-parent");
      expectRejected(sample(), [make(["s", "length", "x"])], "not-a-container");
      expectRejected(sample(), [make(["a", 0, "x"])], "invalid-segment");
      expectRejected(sample(), [make(["a", "list", "x"])], "invalid-segment");
      expectRejected(42, [make(["x"])], "not-a-container");
    });

    for (const segment of ["__proto__", "constructor", "prototype"]) {
      test(`${base.op}: rejects the forbidden segment ${segment}`, () => {
        expectRejected(sample(), [make([segment])], "forbidden-segment");
        expectRejected(sample(), [make(["a", segment, "x"])], "forbidden-segment");
      });
    }
  }

  test("rejects an unknown operation or a malformed patch", () => {
    const valid: Patch = { op: "update", path: ["a", "b"], value: 2 };
    const malformed: unknown[] = [
      { op: "move", path: ["a"] },
      { op: 1n, path: ["a"] },
      { op: Symbol("add"), path: ["a"] },
      null,
      42,
    ];
    for (const patch of malformed) {
      expectRejected(sample(), [valid, patch as Patch], "invalid-op", 1);
    }
  });

  test("the inverse does not share its path with the patch", () => {
    const patch: Patch = { op: "update", path: ["a", "b"], value: 2 };
    const result = applyPatches(sample(), [patch]);
    patch.path[1] = "changed";
    expect(result).toStrictEqual({
      ok: true,
      inverse: [{ op: "update", path: ["a", "b"], value: 1 }],
    });
  });

  test("never walks into an inherited property", () => {
    expectRejected({}, [{ op: "update", path: ["toString", "name"], value: 1 }], "missing-parent");
  });
});

describe("values", () => {
  test("rejects an add or update without a value", () => {
    expectRejected(sample(), [{ op: "add", path: ["v"] } as unknown as Patch], "invalid-value");
    expectRejected(sample(), [{ op: "update", path: ["s"] } as unknown as Patch], "invalid-value");
  });

  test("rejects values JSON cannot represent", () => {
    const cyclic: JsonObject = {};
    cyclic.self = cyclic;
    const bad: unknown[] = [
      Number.NaN,
      Infinity,
      undefined,
      () => 1,
      new Date(0),
      [1, undefined],
      cyclic,
    ];
    for (const value of bad) {
      expectRejected(
        sample(),
        [{ op: "add", path: ["v"], value: value as JsonValue }],
        "invalid-value",
      );
    }
  });

  test("rejects forbidden keys inside a value", () => {
    for (const json of [
      '{"ok": {"__proto__": {"polluted": 1}}}',
      '{"__proto__": {"polluted": 1}}',
      '{"constructor": {"prototype": {"polluted": 1}}}',
      '[{"prototype": 1}]',
    ]) {
      const value = JSON.parse(json) as JsonValue;
      expectRejected(sample(), [{ op: "update", path: ["a"], value }], "forbidden-segment");
    }
    expect(Object.prototype).not.toHaveProperty("polluted");
  });

  test("accepts a shared (non-cyclic) object and copies it twice", () => {
    const shared = { x: 1 };
    const doc: JsonObject = {};
    expect(applyPatches(doc, [{ op: "add", path: ["v"], value: [shared, shared] }]).ok).toBe(true);
    expect(doc.v).toStrictEqual([{ x: 1 }, { x: 1 }]);
    const [first, second] = doc.v as JsonObject[];
    expect(first).not.toBe(second);
  });

  test("copies deeply nested values without overflowing the stack", () => {
    let deep: JsonValue = 0;
    for (let i = 0; i < 50_000; i++) deep = [deep];
    const doc: JsonObject = {};
    expect(applyPatches(doc, [{ op: "add", path: ["deep"], value: deep }]).ok).toBe(true);
    expect(doc.deep).not.toBe(deep);
  });
});

describe("batches", () => {
  test("an empty batch succeeds with an empty inverse", () => {
    const doc = sample();
    expect(applyPatches(doc, [])).toStrictEqual({ ok: true, inverse: [] });
    expect(doc).toStrictEqual(sample());
  });

  test("the k-th invalid patch is reported at index k and the target is restored", () => {
    const valid: Patch[] = [
      { op: "update", path: ["a", "b"], value: { deep: [1, 2] } },
      { op: "update", path: ["a", "b", "deep", 0], value: 9 },
      { op: "remove", path: ["s"] },
      { op: "add", path: ["s"], value: "again" },
      { op: "update", path: ["a", "list", 1, "c"], value: null },
      { op: "remove", path: ["a", "list", 1, "c"] },
    ];
    for (let k = 0; k <= valid.length; k++) {
      const doc = sample();
      const originalA = doc.a;
      const batch = [...valid.slice(0, k), { op: "remove", path: ["missing"] } as Patch];
      expectRejected(doc, batch, "key-missing", k);
      expect(doc.a).toBe(originalA);
    }
  });

  test("rollback puts back the original objects, not copies", () => {
    for (const first of [
      { op: "update", path: ["a"], value: 1 },
      { op: "remove", path: ["a"] },
    ] as Patch[]) {
      const doc = sample();
      const originalA = doc.a;
      expectRejected(doc, [first, { op: "remove", path: ["missing"] }], "key-missing", 1);
      expect(doc.a).toBe(originalA);
    }
  });

  test("a patch that throws mid-batch still rolls back the earlier ones", () => {
    const doc: JsonObject = { a: 1, frozen: Object.freeze({ x: 1 }) };
    expect(() =>
      applyPatches(doc, [
        { op: "update", path: ["a"], value: 2 },
        { op: "update", path: ["frozen", "x"], value: 2 },
      ]),
    ).toThrow(TypeError);
    expect(doc).toStrictEqual({ a: 1, frozen: { x: 1 } });
  });

  test("the inverse undoes a multi-patch batch, in reverse order", () => {
    const doc = sample();
    const result = applyPatches(doc, [
      { op: "add", path: ["k"], value: { x: 1 } },
      { op: "update", path: ["k", "x"], value: 2 },
      { op: "remove", path: ["k"] },
    ]);
    if (!result.ok) throw new Error(result.message);
    expect(result.inverse).toStrictEqual([
      { op: "add", path: ["k"], value: { x: 2 } },
      { op: "update", path: ["k", "x"], value: 1 },
      { op: "remove", path: ["k"] },
    ]);
    expect(applyPatches(doc, result.inverse).ok).toBe(true);
    expect(doc).toStrictEqual(sample());
  });
});

describe("aliasing", () => {
  test("later patches do not change the value held by an earlier patch", () => {
    const doc = sample();
    const first: Patch = { op: "update", path: ["a"], value: { x: 1 } };
    expect(applyPatches(doc, [first]).ok).toBe(true);
    expect(applyPatches(doc, [{ op: "update", path: ["a", "x"], value: 2 }]).ok).toBe(true);
    expect(first).toStrictEqual({ op: "update", path: ["a"], value: { x: 1 } });
    expect(doc.a).toStrictEqual({ x: 2 });
  });

  test("an inverse can be reapplied: undo, redo, undo give the same state", () => {
    const doc = sample();
    const before = clone(doc);
    const redo: Patch[] = [{ op: "update", path: ["a"], value: { x: 1 } }];
    const done = applyPatches(doc, redo);
    if (!done.ok) throw new Error(done.message);
    const after = clone(doc);

    expect(applyPatches(doc, done.inverse).ok).toBe(true);
    expect(doc).toStrictEqual(before);
    (doc.a as JsonObject).b = "mutated after undo";
    expect(applyPatches(doc, redo).ok).toBe(true);
    expect(doc).toStrictEqual(after);
    expect(applyPatches(doc, done.inverse).ok).toBe(true);
    expect(doc).toStrictEqual(before);
  });

  test("the caller mutating a patch value afterwards does not reach the target", () => {
    const value: JsonObject = { list: [1] };
    const doc: JsonObject = {};
    expect(applyPatches(doc, [{ op: "add", path: ["v"], value }]).ok).toBe(true);
    (value.list as JsonValue[]).push(2);
    expect(doc.v).toStrictEqual({ list: [1] });
  });
});

describe("own properties only", () => {
  test("add of toString succeeds on an empty object, remove of it fails", () => {
    expect(applyPatches({}, [{ op: "add", path: ["toString"], value: 1 }]).ok).toBe(true);
    expectRejected({}, [{ op: "remove", path: ["toString"] }], "key-missing");
    expectRejected({}, [{ op: "update", path: ["hasOwnProperty"], value: 1 }], "key-missing");
  });
});

const KEYS = ["a", "b", "c", "toString", "valueOf", "hasOwnProperty", "0", ""];

function randomValue(random: () => number, depth: number): JsonValue {
  const roll = Math.floor(random() * (depth > 3 ? 4 : 6));
  switch (roll) {
    case 0:
      return null;
    case 1:
      return random() < 0.5;
    case 2:
      return Math.floor(random() * 2000) - 1000;
    case 3:
      return KEYS[Math.floor(random() * KEYS.length)] as string;
    case 4: {
      const list: JsonValue[] = [];
      for (let i = Math.floor(random() * 4); i > 0; i--) list.push(randomValue(random, depth + 1));
      return list;
    }
    default:
      return randomObject(random, depth + 1);
  }
}

function randomObject(random: () => number, depth: number): JsonObject {
  const object: JsonObject = {};
  for (let i = Math.floor(random() * 4); i > 0; i--) {
    object[KEYS[Math.floor(random() * KEYS.length)] as string] = randomValue(random, depth + 1);
  }
  return object;
}

/** Every path in `value`, each with the container it points into (empty path excluded). */
function allPaths(
  value: JsonValue,
  prefix: PathSegment[] = [],
): { path: PathSegment[]; value: JsonValue }[] {
  const out: { path: PathSegment[]; value: JsonValue }[] = [];
  if (Array.isArray(value)) {
    value.forEach((child, i) => {
      out.push({ path: [...prefix, i], value: child }, ...allPaths(child, [...prefix, i]));
    });
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      out.push({ path: [...prefix, key], value: child }, ...allPaths(child, [...prefix, key]));
    }
  }
  return out;
}

function randomPatch(random: () => number, state: JsonObject): Patch | undefined {
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const paths = allPaths(state);
  const roll = random();
  if (roll < 0.4) {
    const objects = [{ path: [] as PathSegment[], value: state as JsonValue }, ...paths].filter(
      (entry) =>
        entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
    );
    const parent = pick(objects);
    if (!parent) return undefined;
    const key = pick(KEYS.filter((k) => !Object.hasOwn(parent.value as JsonObject, k)));
    if (key === undefined) return undefined;
    return { op: "add", path: [...parent.path, key], value: randomValue(random, 0) };
  }
  const entry = pick(paths);
  if (!entry) return undefined;
  if (roll < 0.75 || typeof entry.path[entry.path.length - 1] === "number") {
    return { op: "update", path: entry.path, value: randomValue(random, 0) };
  }
  return { op: "remove", path: entry.path };
}

describe("property: applying a batch then its inverse restores the target", () => {
  test("500 seeded cases", () => {
    const random = seededRandom(20261211);
    for (let run = 0; run < 500; run++) {
      const original = randomObject(random, 0);
      const shadow = clone(original);
      const batch: Patch[] = [];
      for (let i = 1 + Math.floor(random() * 12); i > 0; i--) {
        const patch = randomPatch(random, shadow);
        if (!patch) continue;
        expect(applyPatches(shadow, [patch]).ok).toBe(true);
        batch.push(patch);
      }
      const snapshot = clone(batch as unknown as JsonValue);

      const doc = clone(original);
      const result = applyPatches(doc, batch);
      if (!result.ok) throw new Error(`run ${run}: ${result.message}`);
      expect(doc).toStrictEqual(shadow);
      expect(batch as unknown as JsonValue).toStrictEqual(snapshot);

      expect(applyPatches(doc, result.inverse).ok).toBe(true);
      expect(doc).toStrictEqual(original);
    }
  });
});

const at = (...path: PathSegment[]): Patch[] => [{ op: "remove", path }];

describe("patchesOverlap", () => {
  test.each([
    ["the same path", at("nodes", "a", "text"), at("nodes", "a", "text"), true],
    ["one inside the other", at("nodes", "a"), at("nodes", "a", "text"), true],
    ["two keys of one object", at("nodes", "a", "text"), at("nodes", "a", "name"), false],
    ["a longer name", at("nodes", "a"), at("nodes", "ab"), false],
    ["a key and an index", at("list", 1), at("list", "1"), false],
    ["nothing", [], at("nodes"), false],
    ["the second of several", [...at("x"), ...at("y", "z")], [...at("w"), ...at("y")], true],
  ])("%s", (_name, a, b, expected) => {
    expect(patchesOverlap(a, b)).toBe(expected);
    expect(patchesOverlap(b, a)).toBe(expected);
  });
});
