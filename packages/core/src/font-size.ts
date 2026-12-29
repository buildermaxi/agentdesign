import { parseCssValue } from "./css-parse.ts";
import { type CssNode, walk } from "./css-tree.js";

/** Chrome's sizes, for the names a font size may have. */
const NAMED_SIZES: Readonly<Record<string, number>> = {
  "xx-small": 9,
  "x-small": 10,
  small: 13,
  medium: 16,
  large: 18,
  "x-large": 24,
  "xx-large": 32,
  "xxx-large": 48,
};
/** The size of the canvas's own text, and of a `rem`. */
export const PAGE_FONT_SIZE = 16;

/** The pixels font size `value`, with no token, comes to in a parent of `around` pixels. */
export function fontSizePixels(value: string, around: number): number | undefined {
  if (value === "larger") return around * 1.2;
  if (value === "smaller") return around / 1.2;
  const ast = parseCssValue(value);
  const result = ast?.type === "Value" ? calculate(ast.children.toArray(), around) : undefined;
  return NAMED_SIZES[value] ?? (Number.isFinite(result) ? result : undefined);
}

/** A number in `+ - * / ( )`, `calc()`, `min()`, `max()` and `clamp()`, a length in pixels. */
function calculate(nodes: readonly CssNode[], around: number): number | undefined {
  /** The terms of the sum, the last one still being multiplied. */
  const terms: number[] = [];
  let operator = "+";
  for (const node of nodes) {
    if (node.type === "WhiteSpace") continue;
    if (node.type === "Operator") {
      operator = node.value.trim();
      continue;
    }
    const value = operand(node, around);
    if (value === undefined) return undefined;
    if (operator === "*") terms.push((terms.pop() as number) * value);
    else if (operator === "/") terms.push((terms.pop() as number) / value);
    else terms.push(operator === "-" ? -value : value);
  }
  return terms.length === 0 ? undefined : terms.reduce((sum, term) => sum + term, 0);
}

function operand(node: CssNode, around: number): number | undefined {
  switch (node.type) {
    case "Number":
      return Number(node.value);
    case "Percentage":
      return (Number(node.value) / 100) * around;
    case "Dimension": {
      const units: Record<string, number> = { px: 1, em: around, rem: PAGE_FONT_SIZE };
      return Number(node.value) * (units[node.unit.toLowerCase()] ?? Number.NaN);
    }
    case "Identifier":
      return { pi: Math.PI, e: Math.E }[node.name.toLowerCase()];
    case "Parentheses":
      return calculate(node.children.toArray(), around);
    case "Function":
      return mathFunction(node.name.toLowerCase(), node.children.toArray(), around);
    default:
      return undefined;
  }
}

function mathFunction(name: string, nodes: readonly CssNode[], around: number): number | undefined {
  const parts: CssNode[][] = [[]];
  for (const node of nodes) {
    if (node.type === "Operator" && node.value.trim() === ",") parts.push([]);
    else parts.at(-1)?.push(node);
  }
  const values = parts.map((part) => calculate(part, around) ?? Number.NaN);
  if (name === "calc") return values[0];
  if (name === "min") return Math.min(...values);
  if (name === "max") return Math.max(...values);
  const [low, value, high] = values;
  if (name !== "clamp" || low === undefined || value === undefined || high === undefined)
    return undefined;
  return Math.max(low, Math.min(value, high));
}

/** `value` with each length in `em`, and each percentage with `percents`, as `write` has it: 1 is the size. */
export function replaceEms(
  value: string,
  percents: boolean,
  write: (count: number) => string,
): string {
  const ast = parseCssValue(value, true);
  if (ast === null) return value;
  let written = "";
  let from = 0;
  walk(ast, (node) => {
    const count =
      node.type === "Dimension" && node.unit.toLowerCase() === "em"
        ? Number(node.value)
        : percents && node.type === "Percentage"
          ? Number(node.value) / 100
          : undefined;
    if (count === undefined || node.loc === undefined || node.loc === null) return;
    written += value.slice(from, node.loc.start.offset) + write(count);
    from = node.loc.end.offset;
  });
  return written + value.slice(from);
}
