import { describe, expect, test } from "bun:test";
import {
  type Axes,
  inverse,
  mapBounds,
  mapVector,
  product,
  SCENE_AXES,
  stretch,
  transformAxes,
} from "../src/axes.ts";

function expectAxes(actual: Axes, expected: Axes) {
  for (const key of ["a", "b", "c", "d"] as const) expect(actual[key]).toBeCloseTo(expected[key]);
}

describe("the axes of a transform", () => {
  test("a computed transform, rotate and scale, composed as CSS does", () => {
    expectAxes(transformAxes("none", "none", "none"), SCENE_AXES);
    expectAxes(transformAxes("matrix(2, 0, 0, 3, 40, 50)", "none", "none"), {
      a: 2,
      b: 0,
      c: 0,
      d: 3,
    });
    const front = "matrix3d(2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 4, 5, 0, 1)";
    expectAxes(transformAxes(front, "none", "none"), { a: 2, b: 0, c: 0, d: 3 });
    for (const angle of ["90deg", "100grad", "0.25turn", `${Math.PI / 2}rad`, "z 90deg"]) {
      expectAxes(transformAxes("none", angle, "none"), { a: 0, b: 1, c: -1, d: 0 });
    }
    expectAxes(transformAxes("none", "none", "2"), { a: 2, b: 0, c: 0, d: 2 });
    expectAxes(transformAxes("none", "none", "50% 3"), { a: 0.5, b: 0, c: 0, d: 3 });
    // Turned, then scaled 2 × 1 along its own axes: its x goes down, twice as long.
    expectAxes(transformAxes("none", "90deg", "2 1"), { a: 0, b: 2, c: -1, d: 0 });
  });

  test("what it cannot read changes nothing", () => {
    expectAxes(transformAxes("matrix(a, b)", "x 30deg", "big"), SCENE_AXES);
  });

  test("undone, mapped and measured", () => {
    const turned = product({ a: 2, b: 0, c: 0, d: 2 }, { a: 0, b: 1, c: -1, d: 0 });
    expectAxes(product(turned, inverse(turned)!), SCENE_AXES);
    expect(inverse({ a: 0, b: 0, c: 0, d: 0 })).toBeNull();
    expect(mapVector(turned, { x: 1, y: 0 })).toEqual({ x: 0, y: 2 });
    expect(mapBounds({ a: -2, b: 0, c: 0, d: 1 }, { x: 10, y: 5, width: 4, height: 3 })).toEqual({
      x: -28,
      y: 5,
      width: 8,
      height: 3,
    });
    expect(stretch(turned)).toEqual({ x: 2, y: 2 });
  });
});
