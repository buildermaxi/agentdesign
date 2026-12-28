import { formatHex, parseColor } from "./color.ts";
import { parseCssValue } from "./css-parse.ts";
import { walk } from "./css-tree.js";
import {
  readVarUses,
  resolveToken,
  TOKEN_SEPARATOR,
  type TokenName,
  type Tokens,
} from "./tokens.ts";

/** The properties whose value may hold a color, itself or as a part of it. */
const COLORED: ReadonlySet<string> = new Set([
  "color",
  "background-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "outline-color",
  "text-decoration-color",
  "-webkit-text-stroke-color",
  "box-shadow",
  "text-shadow",
  "background-image",
  "filter",
  "backdrop-filter",
]);

/** Whether a value of the longhand `property` may hold a color: the whole value, or a part. */
export function holdsColors(property: string): boolean {
  return COLORED.has(property);
}

/**
 * The key two equal colors share, however each is written (`#FFF`, `white`, `hsl(0 0% 100%)`): the
 * channels and the alpha a screen shows, in 8 bits. `undefined` for what is no fixed color
 * (`currentcolor`, a `var()`, part of a notation).
 */
export function colorKey(text: string): string | undefined {
  const color = parseColor(text);
  return color === null ? undefined : formatHex(color);
}

/** A color a value holds: its `colorKey`, and the tokens it is written with, none for a literal. */
export type HeldColor = { key: string; tokens: TokenName[] };

/**
 * Every color in `value`, a stored style of a property that `holdsColors`, read in `mode`: the
 * value itself, a shadow's, a gradient's stops, what a `color-mix()` gives and what it mixes. None
 * when a token does not resolve. Never throws.
 */
export function colorsIn(value: string, tokens: Readonly<Tokens>, mode: string): HeldColor[] {
  const { uses, problem } = readVarUses(value);
  if (problem !== null) return [];
  // The value as it reads in `mode`, and where each token's own value ended up in it.
  let text = "";
  let from = 0;
  const placed: { name: TokenName; start: number; end: number }[] = [];
  for (const { name, start, end } of uses) {
    const resolved = resolveToken(tokens, name, mode);
    if (!resolved.ok) return [];
    text += value.slice(from, start) + TOKEN_SEPARATOR;
    placed.push({ name, start: text.length, end: text.length + resolved.value.length });
    text += resolved.value + TOKEN_SEPARATOR;
    from = end;
  }
  text += value.slice(from);
  const ast = parseCssValue(text, true);
  if (ast === null) return [];
  const held: HeldColor[] = [];
  walk(ast, (node) => {
    if (node.type !== "Hash" && node.type !== "Identifier" && node.type !== "Function") return;
    if (!node.loc) return;
    const start = node.loc.start.offset;
    const end = node.loc.end.offset;
    const key = colorKey(text.slice(start, end).replaceAll(TOKEN_SEPARATOR, " "));
    if (key === undefined) return;
    const within = placed.filter((each) => each.start < end && start < each.end);
    held.push({ key, tokens: [...new Set(within.map(({ name }) => name))] });
  });
  return held;
}
