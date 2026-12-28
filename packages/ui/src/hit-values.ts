import type { Rect } from "./camera.ts";

/**
 * Reading the style values hit-testing needs, as Chromium computes them: a number written with
 * CSS math, and the area a `clip-path` shape leaves.
 */

/**
 * A unitless number written as a number or with CSS math (`calc()`, `min()`, `max()`, `clamp()`,
 * `+ - * /`, parentheses), or `undefined` when it holds anything else (a unit, a percentage).
 */
export function numberIn(value: string): number | undefined {
  const tokens = value.toLowerCase().match(/\d*\.?\d+(?:e[+-]?\d+)?|[a-z-]+\(|[-+*/(),]|\S/g);
  if (tokens === null) return undefined;
  let at = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++];
  const list = (): number[] | undefined => {
    const values: number[] = [];
    for (;;) {
      const each = sum();
      if (each === undefined) return undefined;
      values.push(each);
      const next = take();
      if (next === ")") return values;
      if (next !== ",") return undefined;
    }
  };
  const factor = (): number | undefined => {
    const token = take();
    if (token === undefined) return undefined;
    if (token === "-") {
      const inner = factor();
      return inner === undefined ? undefined : -inner;
    }
    if (token === "+") return factor();
    if (/^\d*\.?\d+(?:e[+-]?\d+)?$/.test(token)) return Number(token);
    if (token === "(" || token === "calc(") {
      const inner = sum();
      return take() === ")" ? inner : undefined;
    }
    if (token === "min(" || token === "max(" || token === "clamp(") {
      const values = list();
      if (values === undefined || values.length === 0) return undefined;
      if (token === "min(") return Math.min(...values);
      if (token === "max(") return Math.max(...values);
      if (values.length !== 3) return undefined;
      const [low, middle, high] = values as [number, number, number];
      return Math.max(low, Math.min(middle, high));
    }
    return undefined;
  };
  const product = (): number | undefined => {
    let result = factor();
    while (result !== undefined && (peek() === "*" || peek() === "/")) {
      const operator = take();
      const right = factor();
      if (right === undefined) return undefined;
      result = operator === "*" ? result * right : result / right;
    }
    return result;
  };
  function sum(): number | undefined {
    let result = product();
    while (result !== undefined && (peek() === "+" || peek() === "-")) {
      const operator = take();
      const right = product();
      if (right === undefined) return undefined;
      result = operator === "+" ? result + right : result - right;
    }
    return result;
  }
  const result = sum();
  return at === tokens.length && result !== undefined && Number.isFinite(result)
    ? result
    : undefined;
}

/** The reference boxes a `clip-path` may name: each read as the border box. */
const GEOMETRY_BOXES = new Set([
  "border-box",
  "padding-box",
  "content-box",
  "margin-box",
  "fill-box",
  "stroke-box",
  "view-box",
]);

/**
 * The rectangle around what `clip-path: value` leaves of border box `box`: exact for `inset()`
 * (its rounded corners left out), the bounds of a `circle()`, an `ellipse()` or a `polygon()`.
 * `null` when it clips nothing it can tell: `none`, a box alone, a `url()`, or a length it cannot
 * read (only `px`, `%` and 0 are).
 */
export function clipPathRect(value: string, box: Rect): Rect | null {
  const shape = /^(?:([a-z-]+)\s+)?(inset|circle|ellipse|polygon)\((.*)\)(?:\s+([a-z-]+))?$/.exec(
    value.trim(),
  );
  if (shape === null) return null;
  const [, before, name, inner = "", after] = shape;
  for (const keyword of [before, after]) {
    if (keyword !== undefined && !GEOMETRY_BOXES.has(keyword)) return null;
  }
  const { x, y, width, height } = box;
  if (name === "inset") {
    const parts = (inner.split(/\s+round\s+/)[0] ?? "").trim().split(/\s+/);
    if (parts.length > 4) return null;
    const [top, right = top, bottom = top, left = right] = parts;
    const t = length(top, height);
    const r = length(right, width);
    const b = length(bottom, height);
    const l = length(left, width);
    if (t === undefined || r === undefined || b === undefined || l === undefined) return null;
    return {
      x: x + l,
      y: y + t,
      width: Math.max(0, width - l - r),
      height: Math.max(0, height - t - b),
    };
  }
  if (name === "polygon") {
    const points = inner.split(",").map((part) => part.trim());
    if (/^(nonzero|evenodd)$/.test(points[0] ?? "")) points.shift();
    const xs: number[] = [];
    const ys: number[] = [];
    for (const point of points) {
      const [px, py, extra] = point.split(/\s+/);
      const at = [length(px, width), length(py, height)];
      if (extra !== undefined || at[0] === undefined || at[1] === undefined) return null;
      xs.push(at[0]);
      ys.push(at[1]);
    }
    if (xs.length === 0) return null;
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    return {
      x: x + left,
      y: y + top,
      width: Math.max(...xs) - left,
      height: Math.max(...ys) - top,
    };
  }
  // circle() or ellipse(): radii, then `at` a position.
  const [radii = "", position] = inner.split(/\s*\bat\b\s*/);
  const center = positionIn(position, width, height);
  if (center === undefined) return null;
  const [cx, cy] = center;
  const sides = {
    x: [cx, width - cx].map(Math.abs),
    y: [cy, height - cy].map(Math.abs),
  };
  const words = radii.trim() === "" ? [] : radii.trim().split(/\s+/);
  const radius = (word: string | undefined, axis: "x" | "y" | "both"): number | undefined => {
    const all = axis === "both" ? [...sides.x, ...sides.y] : sides[axis];
    if (word === undefined || word === "closest-side") return Math.min(...all);
    if (word === "farthest-side") return Math.max(...all);
    const basis =
      axis === "x" ? width : axis === "y" ? height : Math.hypot(width, height) / Math.SQRT2;
    return length(word, basis);
  };
  let rx: number | undefined;
  let ry: number | undefined;
  if (name === "circle") {
    if (words.length > 1) return null;
    rx = ry = radius(words[0], "both");
  } else {
    if (words.length === 1 || words.length > 2) return null;
    rx = radius(words[0], "x");
    ry = radius(words[1], "y");
  }
  if (rx === undefined || ry === undefined) return null;
  return { x: x + cx - rx, y: y + cy - ry, width: 2 * rx, height: 2 * ry };
}

/** A length in `px` or a percentage of `basis`, or 0; `undefined` for any other. */
function length(value: string | undefined, basis: number): number | undefined {
  const match = /^(-?\d*\.?\d+(?:e[+-]?\d+)?)(px|%)?$/.exec(value ?? "");
  if (match === null) return undefined;
  const number = Number(match[1]);
  if (match[2] === "%") return (number * basis) / 100;
  return match[2] === "px" || number === 0 ? number : undefined;
}

/**
 * A shape's `at` position in the box, from its top left corner: its center when none is given;
 * one or two values, keywords, lengths or percentages. `undefined` for any other.
 */
function positionIn(
  value: string | undefined,
  width: number,
  height: number,
): [number, number] | undefined {
  if (value === undefined || value.trim() === "") return [width / 2, height / 2];
  const words = value.trim().split(/\s+/);
  if (words.length > 2) return undefined;
  let [first, second] = words;
  // One value: a vertical keyword is the y, the other center; else it is the x.
  if (second === undefined)
    [first, second] = vertical(first) ? ["center", first] : [first, "center"];
  else if (vertical(first) || horizontal(second)) [first, second] = [second, first];
  const x = along(first, width, "left", "right");
  const y = along(second, height, "top", "bottom");
  return x === undefined || y === undefined ? undefined : [x, y];
}

const vertical = (word: string | undefined) => word === "top" || word === "bottom";
const horizontal = (word: string | undefined) => word === "left" || word === "right";

/** One coordinate of a position: a keyword at `start`, the center or `end`, or a length. */
function along(
  word: string | undefined,
  basis: number,
  start: string,
  end: string,
): number | undefined {
  if (word === start) return 0;
  if (word === "center") return basis / 2;
  if (word === end) return basis;
  return length(word, basis);
}
