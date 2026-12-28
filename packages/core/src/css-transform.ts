import { asciiLowercase, parseCssValue } from "./css-parse.ts";
import type { CssNode } from "./css-tree.js";
import { THREE_D_TRANSFORM } from "./css-values.ts";

const LENGTH_UNITS: ReadonlySet<string> = new Set(["px", "em", "rem"]);
const ANGLE_UNITS: ReadonlySet<string> = new Set(["deg", "rad", "grad", "turn"]);

const isNumber = (node: CssNode | undefined, value: number) =>
  node?.type === "Number" && Number(node.value) === value;
/** A literal `0`, alone or in one of `units`: never a `var()` or a math function. */
const isZero = (node: CssNode | undefined, units: ReadonlySet<string>) =>
  isNumber(node, 0) ||
  (node?.type === "Dimension" && Number(node.value) === 0 && units.has(asciiLowercase(node.unit)));

/**
 * A `transform` as written, with each 3D function that has an exact 2D equivalent written as it:
 * `translate3d(x, y, 0)` is `translate(x, y)`, `rotateZ(a)` is `rotate(a)`, and one that changes
 * nothing (`translateZ(0)`, a hint to the browser) is left out. Left whole when another 3D function
 * remains, so its refusal quotes what was written. Never `none`: a transform, even one that moves
 * nothing, makes a stacking context and holds absolute children.
 */
export function flattenTransform(value: string): string {
  if (!/3d|[xyz]\(/i.test(value)) return value;
  const ast = parseCssValue(value, true);
  if (ast === null || ast.type !== "Value") return value;
  const kept: string[] = [];
  let changed = false;
  for (const node of ast.children.toArray()) {
    if (node.type === "WhiteSpace") continue;
    if (node.type !== "Function") return value;
    const text = flattenFunction(node, value);
    if (text === null) return value;
    if (THREE_D_TRANSFORM.test(asciiLowercase(node.name))) changed = true;
    if (text !== "") kept.push(text);
  }
  if (!changed) return value;
  return kept.length === 0 ? "translate(0, 0)" : kept.join(" ");
}

/** One function of a transform in 2D, `""` when it changes nothing, `null` when it stays 3D. */
function flattenFunction(node: CssNode & { type: "Function" }, value: string): string | null {
  const textOf = (part: CssNode | undefined) =>
    part?.loc ? value.slice(part.loc.start.offset, part.loc.end.offset) : "";
  const name = asciiLowercase(node.name);
  if (!THREE_D_TRANSFORM.test(name)) return textOf(node);
  const args = argumentsOf(node);
  if (args === null) return null;
  const [x, y, z, angle] = args;
  const count = args.length;
  if (name === "translatez") return count === 1 && isZero(x, LENGTH_UNITS) ? "" : null;
  if (name === "scalez") return count === 1 && isNumber(x, 1) ? "" : null;
  if (name === "rotatex" || name === "rotatey") {
    return count === 1 && isZero(x, ANGLE_UNITS) ? "" : null;
  }
  if (name === "rotatez") return count === 1 ? `rotate(${textOf(x)})` : null;
  if (name === "translate3d") {
    return count === 3 && isZero(z, LENGTH_UNITS) ? `translate(${textOf(x)}, ${textOf(y)})` : null;
  }
  if (name === "scale3d") {
    return count === 3 && isNumber(z, 1) ? `scale(${textOf(x)}, ${textOf(y)})` : null;
  }
  if (name === "rotate3d") {
    return count === 4 && isNumber(x, 0) && isNumber(y, 0) && isNumber(z, 1)
      ? `rotate(${textOf(angle)})`
      : null;
  }
  return null;
}

/** The arguments of a function that takes one component each, or `null` for any other shape. */
function argumentsOf(node: CssNode & { type: "Function" }): CssNode[] | null {
  const args: CssNode[] = [];
  const children = node.children.toArray().filter((child) => child.type !== "WhiteSpace");
  for (const [index, child] of children.entries()) {
    const isComma = child.type === "Operator" && child.value === ",";
    if (isComma !== (index % 2 === 1)) return null;
    if (!isComma) args.push(child);
  }
  return children.length % 2 === 1 ? args : null;
}
