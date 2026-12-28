import type { Point, Rect } from "./camera.ts";

/**
 * A linear map of the plane, as the `a`, `b`, `c` and `d` of a 2D matrix: it takes (x, y) to
 * (a x + c y, b x + d y). What a transform does to lengths and directions: its translation, which
 * moves everything alike, is left out.
 */
export type Axes = { a: number; b: number; c: number; d: number };

/** The axes that change nothing: those of the scene itself. */
export const SCENE_AXES: Axes = { a: 1, b: 0, c: 0, d: 1 };

/** `outer` after `inner`: the axes of a transform inside another. */
export function product(outer: Axes, inner: Axes): Axes {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
  };
}

/** The axes that undo `axes`, or `null` when nothing can (a scale of 0 flattens the plane). */
export function inverse({ a, b, c, d }: Axes): Axes | null {
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return null;
  return { a: d / det, b: -b / det, c: -c / det, d: a / det };
}

/** Vector `v` mapped by `axes`. */
export function mapVector(axes: Axes, v: Point): Point {
  return { x: axes.a * v.x + axes.c * v.y, y: axes.b * v.x + axes.d * v.y };
}

/** The bounds of rectangle `rect` mapped by `axes`. */
export function mapBounds(axes: Axes, rect: Rect): Rect {
  const corners = [
    mapVector(axes, { x: rect.x, y: rect.y }),
    mapVector(axes, { x: rect.x + rect.width, y: rect.y }),
    mapVector(axes, { x: rect.x, y: rect.y + rect.height }),
    mapVector(axes, { x: rect.x + rect.width, y: rect.y + rect.height }),
  ];
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** How long a length of 1 along each of the axes' own directions is once mapped. */
export function stretch(axes: Axes): { x: number; y: number } {
  return { x: Math.hypot(axes.a, axes.b), y: Math.hypot(axes.c, axes.d) };
}

/**
 * The axis of its own that `axes` show most along the scene's `axis`, and how long one of its
 * pixels shows: a quarter turn shows a width as a height.
 */
export function shownAlong(axes: Axes, axis: "x" | "y"): { axis: "x" | "y"; scale: number } {
  const lengths = stretch(axes);
  const own =
    axis === "x"
      ? Math.abs(axes.a) >= Math.abs(axes.c)
        ? "x"
        : "y"
      : Math.abs(axes.d) >= Math.abs(axes.b)
        ? "y"
        : "x";
  return { axis: own, scale: lengths[own] };
}

/**
 * The axes of an element's transform, from its computed `transform`, `rotate` and `scale` (its
 * `translate` changes no length): the rotation, then the scale, then the transform, as CSS
 * composes them. A value it cannot read changes nothing.
 */
export function transformAxes(transform: string, rotate: string, scale: string): Axes {
  return product(product(rotation(rotate), scaling(scale)), matrixAxes(transform));
}

/** The axes of a computed `transform`: `none`, `matrix(…)`, or `matrix3d(…)` seen from the front. */
function matrixAxes(value: string): Axes {
  const match = /^(matrix|matrix3d)\(([^)]*)\)$/.exec(value.trim());
  if (match === null) return SCENE_AXES;
  const numbers = (match[2] as string).split(",").map((part) => Number(part.trim()));
  if (numbers.some((number) => !Number.isFinite(number))) return SCENE_AXES;
  const [a, b, c, d] =
    match[1] === "matrix"
      ? numbers
      : [numbers[0], numbers[1], numbers[4], numbers[5]].map((number) => number ?? NaN);
  const axes = { a: a ?? NaN, b: b ?? NaN, c: c ?? NaN, d: d ?? NaN };
  return Object.values(axes).every(Number.isFinite) ? axes : SCENE_AXES;
}

const TURN: Record<string, number> = {
  deg: 360,
  grad: 400,
  rad: 2 * Math.PI,
  turn: 1,
};

/** The axes of a computed `rotate`: `none` or an angle, about z (the only one in 2D). */
function rotation(value: string): Axes {
  const parts = value.trim().split(/\s+/);
  const angle = /^(-?\d*\.?\d+(?:e[+-]?\d+)?)(deg|grad|rad|turn)$/i.exec(parts.at(-1) ?? "");
  const axis = parts.slice(0, -1).join(" ");
  if (angle === null || !["", "z", "0 0 1"].includes(axis)) return SCENE_AXES;
  const radians =
    (Number(angle[1]) / (TURN[(angle[2] as string).toLowerCase()] as number)) * 2 * Math.PI;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { a: cos, b: sin, c: -sin, d: cos };
}

/** The axes of a computed `scale`: `none`, or one or two factors, numbers or percentages. */
function scaling(value: string): Axes {
  const factors = value
    .trim()
    .split(/\s+/)
    .map((part) => {
      const match = /^(-?\d*\.?\d+(?:e[+-]?\d+)?)(%?)$/i.exec(part);
      return match === null ? NaN : Number(match[1]) / (match[2] === "%" ? 100 : 1);
    });
  const x = factors[0] ?? NaN;
  const y = factors[1] ?? x;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return SCENE_AXES;
  return { a: x, b: 0, c: 0, d: y };
}
