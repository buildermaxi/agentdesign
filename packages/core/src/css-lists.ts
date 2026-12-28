import { asciiLowercase, generateValue, parseCssValue } from "./css-parse.ts";
import type { CssNode } from "./css-tree.js";
import { readVarUses } from "./tokens.ts";

/**
 * The values a properties panel edits part by part, read from a stored value and written back: the
 * shadows of `box-shadow`, the functions of `filter`, `backdrop-filter` and `transform`, the tracks
 * of a grid and the stops of a gradient. Each reads a value in canonical form (as
 * `validateDeclaration` writes it) and writes one back, so reading a stored value and writing it
 * again gives it back exactly. Pure; never throws.
 */

/** Where each part of a shadow is written: CSS takes them in any order. */
export type ShadowPart = "inset" | "lengths" | "color";

/** One shadow of a `box-shadow` list. */
export type Shadow = {
  inset: boolean;
  /** The offsets, then the blur radius and the spread when the shadow gives them. */
  x: string;
  y: string;
  blur: string | null;
  spread: string | null;
  /** `null`: no color, so `currentcolor`. */
  color: string | null;
  /**
   * The order the parts were written in. A part added later goes where CSS usually writes it
   * (`inset`, then the lengths, then the color); a part removed is skipped.
   */
  order: readonly ShadowPart[];
};

const MATH_FUNCTIONS: ReadonlySet<string> = new Set(["calc", "min", "max", "clamp"]);
const STANDARD_ORDER: readonly ShadowPart[] = ["inset", "lengths", "color"];

/** Whether a value calls `var()`, well-formed or not: it is then no literal list, but text. */
const callsVar = (value: string) => {
  const { uses, problem } = readVarUses(value);
  return uses.length > 0 || problem !== null;
};

/**
 * The shadows of a `box-shadow` value: `[]` for `none`, `null` when the value is not a literal list
 * of shadows (it names a token, or cannot be read).
 */
export function parseShadows(value: string): Shadow[] | null {
  if (callsVar(value)) return null;
  const ast = parseCssValue(value);
  if (ast === null || ast.type !== "Value") return null;
  const groups = splitList(ast.children.toArray());
  if (groups === null) return null;
  if (groups.length === 1 && isKeyword(groups[0], "none")) return [];
  const shadows: Shadow[] = [];
  for (const group of groups) {
    const shadow = readShadow(group);
    if (shadow === null) return null;
    shadows.push(shadow);
  }
  return shadows;
}

/** Writes shadows as a `box-shadow` value: `none` for an empty list. */
export function serializeShadows(shadows: readonly Shadow[]): string {
  if (shadows.length === 0) return "none";
  return shadows.map(serializeShadow).join(",");
}

function serializeShadow(shadow: Shadow): string {
  const present = new Set<ShadowPart>(["lengths"]);
  if (shadow.inset) present.add("inset");
  if (shadow.color !== null) present.add("color");
  const ordered = shadow.order.filter((part) => present.has(part));
  for (const part of STANDARD_ORDER) {
    if (present.has(part) && !ordered.includes(part)) {
      // Where CSS usually writes it: before the first written part that follows it.
      const after = new Set(STANDARD_ORDER.slice(STANDARD_ORDER.indexOf(part) + 1));
      const at = ordered.findIndex((one) => after.has(one));
      if (at === -1) ordered.push(part);
      else ordered.splice(at, 0, part);
    }
  }
  return ordered
    .map((part) => {
      if (part === "inset") return "inset";
      if (part === "color") return shadow.color as string;
      const lengths = [shadow.x, shadow.y];
      if (shadow.blur !== null || shadow.spread !== null) lengths.push(shadow.blur ?? "0");
      if (shadow.spread !== null) lengths.push(shadow.spread);
      return lengths.join(" ");
    })
    .join(" ");
}

function readShadow(nodes: readonly CssNode[]): Shadow | null {
  const order: ShadowPart[] = [];
  const lengths: string[] = [];
  let inset = false;
  let color: string | null = null;
  for (const node of nodes) {
    if (isKeyword([node], "inset")) {
      if (inset) return null;
      inset = true;
      order.push("inset");
    } else if (isLength(node)) {
      // The lengths are written together.
      if (order.includes("lengths") && order.at(-1) !== "lengths") return null;
      if (order.at(-1) !== "lengths") order.push("lengths");
      lengths.push(generateValue(node));
    } else {
      if (color !== null) return null;
      color = generateValue(node);
      order.push("color");
    }
  }
  if (lengths.length < 2 || lengths.length > 4) return null;
  const [x, y, blur, spread] = lengths as [string, string, string?, string?];
  return { inset, x, y, blur: blur ?? null, spread: spread ?? null, color, order };
}

/** One function of a list of them: its name and its arguments, as written. */
type FunctionCall = { name: string; args: string };

/** One function of a `filter` or `backdrop-filter` list. */
export type FilterFunction = FunctionCall;

/**
 * The functions of a `filter` or `backdrop-filter` value: `[]` for `none`, `null` when the value is
 * not a literal list of functions (it names a token, or cannot be read).
 */
export function parseFilters(value: string): FilterFunction[] | null {
  return parseFunctions(value);
}

/** Writes filter functions as a `filter` value: `none` for an empty list. */
export function serializeFilters(list: readonly FilterFunction[]): string {
  return serializeFunctions(list);
}

/** One function of a `transform` list. Its name is lowercase, as it is stored: `translatex`. */
export type TransformFunction = FunctionCall;

/**
 * The functions of a `transform` value: `[]` for `none`, `null` when the value is not a literal
 * list of functions (it names a token, or cannot be read).
 */
export function parseTransforms(value: string): TransformFunction[] | null {
  return parseFunctions(value);
}

/** Writes transform functions as a `transform` value: `none` for an empty list. */
export function serializeTransforms(list: readonly TransformFunction[]): string {
  return serializeFunctions(list);
}

function parseFunctions(value: string): FunctionCall[] | null {
  const nodes = readComponents(value);
  if (nodes === null) return null;
  if (isKeyword(nodes, "none")) return [];
  const list: FunctionCall[] = [];
  for (const node of nodes) {
    if (node.type !== "Function") return null;
    const text = generateValue(node);
    const name = asciiLowercase(node.name);
    list.push({ name, args: text.slice(node.name.length + 1, -1) });
  }
  return list.length === 0 ? null : list;
}

function serializeFunctions(list: readonly FunctionCall[]): string {
  if (list.length === 0) return "none";
  return list.map((fn) => `${fn.name}(${fn.args})`).join(" ");
}

/**
 * The tracks of a `grid-template-columns` or `grid-template-rows` value, each as written (`200px`,
 * `minmax(0,1fr)`, a whole `repeat()`): `[]` for `none`, `null` when the value is not a literal list
 * of tracks (it names a token, is `subgrid`, or cannot be read).
 */
export function parseTracks(value: string): string[] | null {
  const nodes = readComponents(value);
  if (nodes === null || nodes.length === 0) return null;
  if (isKeyword(nodes, "none")) return [];
  const tracks: string[] = [];
  for (const node of nodes) {
    if (node.type !== "Function" && node.type !== "Identifier" && !isNumeric(node)) return null;
    if (isKeyword([node], "subgrid")) return null;
    tracks.push(generateValue(node));
  }
  return tracks;
}

/** Writes tracks as a `grid-template-columns` or `grid-template-rows` value: `none` for no track. */
export function serializeTracks(tracks: readonly string[]): string {
  return tracks.length === 0 ? "none" : tracks.join(" ");
}

export const GRADIENT_TYPES = ["linear", "radial", "conic"] as const;
export type GradientType = (typeof GRADIENT_TYPES)[number];

/** What a gradient may say before its stops. */
export type GradientPart = "angle" | "shape" | "size" | "position" | "interpolation";

/**
 * One entry of a gradient's stops: a color and where it stands (`50%`, or `10% 30%` for a band), or,
 * with no color, the midpoint between the two stops around it.
 */
export type GradientStop = { color: string | null; position: string | null };

/** One gradient. A part it does not say, or that its type does not have, is `null`. */
export type Gradient = {
  type: GradientType;
  /** Of a linear one, its direction: `45deg` or `to right`. Of a conic one, what follows `from`. */
  angle: string | null;
  /** Of a radial one: `circle` or `ellipse`. */
  shape: string | null;
  /** Of a radial one: `farthest-side`, `20px`, `20px 30%`. */
  size: string | null;
  /** The center of a radial or a conic one: what follows `at`. */
  position: string | null;
  /** The color space its colors mix in, and the way around its hues: what follows `in`. */
  interpolation: string | null;
  stops: readonly GradientStop[];
  /** The order its parts were written in. A part added later goes where CSS takes it. */
  order: readonly GradientPart[];
};

/** The parts each type of gradient has, in the order CSS usually writes them. */
const GRADIENT_PARTS: Readonly<Record<GradientType, readonly GradientPart[]>> = {
  linear: ["angle", "interpolation"],
  radial: ["shape", "size", "position", "interpolation"],
  conic: ["angle", "position", "interpolation"],
};
const PART_WORDS: ReadonlySet<string> = new Set(["to", "from", "at", "in"]);
const RADIAL_SHAPES: ReadonlySet<string> = new Set(["circle", "ellipse"]);
const RADIAL_SIZES: ReadonlySet<string> = new Set([
  "closest-side",
  "closest-corner",
  "farthest-side",
  "farthest-corner",
]);

/**
 * The gradient of a `background-image` value: `null` when the value is not a single literal gradient
 * (`none`, an image, several layers, one that names a token) or cannot be read.
 */
export function parseGradient(value: string): Gradient | null {
  const nodes = readComponents(value);
  const [node] = nodes ?? [];
  if (nodes?.length !== 1 || node?.type !== "Function") return null;
  const name = asciiLowercase(node.name);
  const type = GRADIENT_TYPES.find((one) => name === `${one}-gradient`);
  const groups = splitList(node.children.toArray());
  if (type === undefined || groups === null) return null;
  const [first, ...rest] = groups as [CssNode[], ...CssNode[][]];
  // The colors start at the first group unless it says how the gradient is drawn.
  const colored = !isNumeric(first[0] as CssNode) && !startsGradientPart(first[0] as CssNode);
  const parts = colored ? { order: [] } : readGradientParts(type, first);
  const stops = (colored ? groups : rest).map(readGradientStop);
  if (parts === null || stops.length === 0 || stops.includes(null)) return null;
  return {
    type,
    angle: null,
    shape: null,
    size: null,
    position: null,
    interpolation: null,
    ...parts,
    stops: stops as GradientStop[],
  };
}

/** Writes a gradient as a `background-image` value. A part its type does not have is left out. */
export function serializeGradient(gradient: Gradient): string {
  const { type } = gradient;
  const parts = orderedGradientParts(gradient).map((part) => {
    const text = gradient[part] as string;
    if (part === "position") return `at ${text}`;
    if (part === "interpolation") return `in ${text}`;
    return part === "angle" && type === "conic" ? `from ${text}` : text;
  });
  const stops = gradient.stops.map(({ color, position }) =>
    [color, position].filter((one) => one !== null).join(" "),
  );
  return `${type}-gradient(${[...(parts.length === 0 ? [] : [parts.join(" ")]), ...stops].join(",")})`;
}

function orderedGradientParts(gradient: Gradient): GradientPart[] {
  const standard = GRADIENT_PARTS[gradient.type];
  const present = standard.filter((part) => gradient[part] !== null);
  const ordered = gradient.order.filter((part) => present.includes(part));
  for (const part of present) {
    if (ordered.includes(part)) continue;
    // After every part CSS writes before it; else just before the next one. The color space may
    // come first, so the parts of the shape stay side by side.
    const rank = standard.indexOf(part);
    const previous = ordered.findLastIndex((one) => standard.indexOf(one) < rank);
    const next = standard.slice(rank + 1).find((one) => ordered.includes(one));
    const at =
      previous !== -1 ? previous + 1 : next === undefined ? ordered.length : ordered.indexOf(next);
    ordered.splice(at, 0, part);
  }
  return ordered;
}

/** Whether a word starts what a gradient says before its stops: no color has such a name. */
function startsGradientPart(node: CssNode): boolean {
  if (node.type !== "Identifier") return false;
  const word = asciiLowercase(node.name);
  return PART_WORDS.has(word) || RADIAL_SHAPES.has(word) || RADIAL_SIZES.has(word);
}

type GradientParts = Partial<Record<GradientPart, string>> & { order: GradientPart[] };

function readGradientParts(type: GradientType, nodes: readonly CssNode[]): GradientParts | null {
  const found: GradientParts = { order: [] };
  const word = (at: number) => {
    const node = nodes[at];
    return node?.type === "Identifier" ? asciiLowercase(node.name) : null;
  };
  /** The nodes from `from` up to the next word that starts a part. */
  const until = (from: number) => {
    let end = from;
    while (end < nodes.length && !startsGradientPart(nodes[end] as CssNode)) end++;
    return end;
  };
  for (let at = 0; at < nodes.length;) {
    const start = word(at);
    let part: GradientPart;
    let from = at;
    let end: number;
    if (start === "in") {
      part = "interpolation";
      from = at + 1;
      // The space, then maybe which way around the hues: `oklch longer hue`.
      end = word(at + 3) === "hue" ? at + 4 : at + 2;
    } else if (start === "at") {
      part = "position";
      from = at + 1;
      end = until(from);
    } else if (start === "from" && type === "conic") {
      part = "angle";
      from = at + 1;
      end = at + 2;
    } else if (start === "to" && type === "linear") {
      part = "angle";
      end = until(at + 1);
    } else if (start !== null && RADIAL_SHAPES.has(start)) {
      part = "shape";
      end = at + 1;
    } else if (type === "linear") {
      part = "angle";
      end = at + 1;
    } else {
      part = "size";
      end = start === null ? until(at) : at + 1;
    }
    const text = nodes.slice(from, end).map(generateValue).join(" ");
    const repeated = found[part] !== undefined;
    if (text === "" || end > nodes.length || repeated || !GRADIENT_PARTS[type].includes(part)) {
      return null;
    }
    found[part] = text;
    found.order.push(part);
    at = end;
  }
  return found;
}

function readGradientStop(nodes: readonly CssNode[]): GradientStop | null {
  const [first, ...rest] = nodes;
  if (first === undefined) return null;
  const positions = isNumeric(first) ? nodes : rest;
  if (positions.length > 2 || !positions.every(isNumeric)) return null;
  return {
    color: isNumeric(first) ? null : generateValue(first),
    position: positions.length === 0 ? null : positions.map(generateValue).join(" "),
  };
}

/** The component values of a literal value, whitespace left out; `null` if it calls `var()`. */
function readComponents(value: string): CssNode[] | null {
  if (callsVar(value)) return null;
  const ast = parseCssValue(value);
  if (ast === null || ast.type !== "Value") return null;
  return ast.children.toArray().filter((node) => node.type !== "WhiteSpace");
}

/** The nodes between top-level commas, whitespace left out; `null` if one is empty. */
function splitList(nodes: readonly CssNode[]): CssNode[][] | null {
  const groups: CssNode[][] = [[]];
  for (const node of nodes) {
    if (node.type === "WhiteSpace") continue;
    if (node.type === "Operator" && node.value === ",") groups.push([]);
    else groups.at(-1)?.push(node);
  }
  return groups.some((group) => group.length === 0) ? null : groups;
}

function isKeyword(nodes: readonly CssNode[] | undefined, keyword: string): boolean {
  const node = nodes?.length === 1 ? nodes[0] : undefined;
  return node?.type === "Identifier" && asciiLowercase(node.name) === keyword;
}

function isLength(node: CssNode): boolean {
  return (
    node.type === "Dimension" ||
    node.type === "Number" ||
    (node.type === "Function" && MATH_FUNCTIONS.has(asciiLowercase(node.name)))
  );
}

/** A length, a percentage, an angle or a number, literal or computed. */
function isNumeric(node: CssNode): boolean {
  return node.type === "Percentage" || isLength(node);
}
