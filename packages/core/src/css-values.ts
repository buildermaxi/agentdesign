import { boundedCache } from "./bounded-cache.ts";
import {
  asciiLowercase,
  type CssDiagnostic,
  type CssDiagnosticReason,
  generateValue,
  parseCssValue,
} from "./css-parse.ts";
import { isAssetReference } from "./asset-reference.ts";
import { clone, type CssNode, lexer, walk } from "./css-tree.js";

/**
 * The longhand properties a node may store: the base list, then those added as needed: `object-*`
 * with the Image node, then the second wave of #56 and the third of #126.
 */
export const MVP_PROPERTIES = [
  // Layout
  "display",
  "flex-direction",
  "flex-wrap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "justify-content",
  "align-items",
  "align-self",
  "row-gap",
  "column-gap",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  // Box
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "overflow-x",
  "overflow-y",
  // Appearance
  "background-color",
  "color",
  "opacity",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "box-shadow",
  // Text
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  // Image, through the "Extension" rule: how an `img`'s content fills its box.
  "object-fit",
  "object-position",
  // Second wave (#56). Box
  "box-sizing",
  "aspect-ratio",
  "z-index",
  "visibility",
  // Display
  "order",
  "align-content",
  // Grid
  "grid-template-columns",
  "grid-template-rows",
  "grid-auto-flow",
  "grid-auto-columns",
  "grid-auto-rows",
  "grid-column-start",
  "grid-column-end",
  "grid-row-start",
  "grid-row-end",
  "justify-items",
  "justify-self",
  // Text
  "white-space",
  "text-decoration-line",
  "text-decoration-color",
  "text-decoration-style",
  "text-decoration-thickness",
  "text-transform",
  "text-overflow",
  "overflow-wrap",
  "word-break",
  "font-variant-numeric",
  "text-shadow",
  "vertical-align",
  // Background: `background-origin` too, which the `background` shorthand sets.
  "background-image",
  "background-position",
  "background-size",
  "background-repeat",
  "background-origin",
  "background-clip",
  // Effects
  "transform",
  "transform-origin",
  "filter",
  "backdrop-filter",
  "mix-blend-mode",
  "outline-width",
  "outline-style",
  "outline-color",
  "outline-offset",
  // Third wave (#126). Text
  "text-wrap-style",
  "text-underline-offset",
  "text-indent",
  "word-spacing",
  "-webkit-line-clamp",
  "-webkit-box-orient",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
  // Effects
  "clip-path",
  "translate",
  "rotate",
  "scale",
] as const;
export type MvpProperty = (typeof MVP_PROPERTIES)[number];
const MVP_SET: ReadonlySet<string> = new Set(MVP_PROPERTIES);

/** True for the properties of `MVP_PROPERTIES`, compared exactly (properties are stored lowercase). */
export function isMvpProperty(property: string): property is MvpProperty {
  return MVP_SET.has(property);
}

/** The reasons `validateDeclaration` gives, in the order its rules apply. */
export type DeclarationReason = Extract<
  CssDiagnosticReason,
  | "unsupported-property"
  | "invalid-value"
  | "unsupported-value"
  | "unsupported-unit"
  | "unsupported-function"
>;

export type DeclarationResult =
  | { ok: true; value: string }
  | { ok: false; diagnostic: CssDiagnostic & { reason: DeclarationReason } };

/** Keywords every property accepts in CSS, which the MVP rejects: a design stores explicit values. */
export const CSS_WIDE_KEYWORDS: ReadonlySet<string> = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);
/** The only keywords accepted for these properties (as the whole value), the others are left out. */
export const ALLOWED_KEYWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  display: new Set([
    "block",
    "flex",
    "none",
    "inline",
    "inline-block",
    "inline-flex",
    "grid",
    "inline-grid",
    // Only for a clamped text, with `-webkit-line-clamp` and `-webkit-box-orient: vertical` (#126).
    "-webkit-box",
  ]),
  "-webkit-box-orient": new Set(["vertical"]),
  position: new Set(["static", "relative", "absolute"]),
  "white-space": new Set(["normal", "nowrap", "pre", "pre-wrap"]),
  "text-overflow": new Set(["clip", "ellipsis"]),
  "text-transform": new Set(["none", "capitalize", "uppercase", "lowercase"]),
};

const NO_VIEWPORT_POSITION =
  "a canvas has no viewport to fix a node to, nor a page that scrolls: position it `absolute` " +
  "in its artboard instead.";
const KEPT_WHITESPACE =
  "a line break is part of any text (`\\n`, `<br>` in HTML) and spaces collapse by default: " +
  "write `normal`, or `pre-wrap` on the Text node to keep its spaces and line breaks as written.";

/**
 * Keywords of `ALLOWED_KEYWORDS`' properties that are left out on purpose, with why and what to
 * write instead. Any other keyword those properties refuse gets the list of the allowed ones.
 */
export const EXPLAINED_KEYWORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  display: {
    contents:
      "a node is a box on the canvas, with a place and a size: lay its children out with `flex` or " +
      "`grid`, or write them directly in its parent.",
  },
  position: { fixed: NO_VIEWPORT_POSITION, sticky: NO_VIEWPORT_POSITION },
  "white-space": { "pre-line": KEPT_WHITESPACE, "break-spaces": KEPT_WHITESPACE },
};

/** The units a length, an angle or a grid track may use (`%` is not a unit, and always accepted). */
export const ALLOWED_UNITS: ReadonlySet<string> = new Set([
  "px",
  "em",
  "rem",
  "fr",
  "deg",
  "rad",
  "grad",
  "turn",
]);
/** `vw`, `vh` and the other viewport units (`svh`, `dvw`, `vmin`…). */
const VIEWPORT_UNIT = /^[sld]?v(?:w|h|i|b|min|max)$/;
const NO_VIEWPORT_UNIT = "a canvas has no viewport: size from the artboard with `%`, or in `px`.";

/** The only CSS functions a literal value may hold (lowercase), `url()` aside: see `validateDeclaration`. */
export const ALLOWED_FUNCTIONS: ReadonlySet<string> = new Set([
  // Colors
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "oklch",
  "oklab",
  "color-mix",
  // Math
  "calc",
  "min",
  "max",
  "clamp",
  // Gradients
  "linear-gradient",
  "radial-gradient",
  "conic-gradient",
  // Grid tracks
  "repeat",
  "minmax",
  // 2D transforms
  "translate",
  "translatex",
  "translatey",
  "scale",
  "scalex",
  "scaley",
  "rotate",
  "skew",
  "skewx",
  "skewy",
  "matrix",
  // Filters
  "blur",
  "brightness",
  "contrast",
  "drop-shadow",
  "grayscale",
  "hue-rotate",
  "invert",
  "opacity",
  "saturate",
  "sepia",
  // Shapes of `clip-path`
  "inset",
  "circle",
  "ellipse",
  "polygon",
]);

const OTHER_COLOR =
  "write the color in `oklch()`, `rgb()` or hexadecimal, the formats the editor reads.";
const OTHER_SHAPE =
  "cut the shape with `inset()`, `circle()`, `ellipse()` or `polygon()`, or draw it as an inline " +
  "`<svg>`.";
/** Functions left out on purpose, with what to write instead (#126). */
export const EXPLAINED_FUNCTIONS: Readonly<Record<string, string>> = {
  lab: OTHER_COLOR,
  lch: OTHER_COLOR,
  hwb: OTHER_COLOR,
  color: OTHER_COLOR,
  "light-dark":
    "a dark version is a token mode: make the color a token with a value in each mode, and write " +
    "`var(--name)`.",
  path: OTHER_SHAPE,
  rect: OTHER_SHAPE,
  xywh: OTHER_SHAPE,
  shape: OTHER_SHAPE,
};

/** The color spaces `color-mix()` may mix in: those the color picker can compute. */
export const MIX_SPACES: ReadonlySet<string> = new Set([
  "srgb",
  "srgb-linear",
  "oklab",
  "oklch",
  "hsl",
]);

export const THREE_D_TRANSFORM =
  /^(?:translate3d|translatez|scale3d|scalez|rotate3d|rotate[xyz]|perspective|matrix3d)$/;

/** The one property whose value may hold `url()`, and then only `url(asset://<sha256>)`. */
export const URL_PROPERTY = "background-image";

const STATIC_DESIGN =
  "a design is static: it is drawn, not played. Draw each moment as its own artboard.";
const NOT_INTERACTIVE =
  "it only matters when someone interacts with the page, and the canvas is inert: draw a state " +
  "(hover, focus, pressed) as its own artboard.";

const NO_SYNTHESIS =
  "Chrome draws a bold or an italic the font lacks: choose a weight and a style it has.";
const NO_MASK =
  "fade an edge with a gradient over it, cut a shape with `clip-path`, or draw it as an inline " +
  "`<svg>`.";
const NO_COLUMNS = "lay columns out with `flex` or `grid`.";

/**
 * Properties left out on purpose, with why. A name ending in `-*` stands for every property that
 * starts with what comes before the `*`. Any other unsupported property gets a plain diagnostic.
 */
export const EXCLUDED_PROPERTIES: Readonly<Record<string, string>> = {
  transition: STATIC_DESIGN,
  "transition-*": STATIC_DESIGN,
  animation: STATIC_DESIGN,
  "animation-*": STATIC_DESIGN,
  cursor: NOT_INTERACTIVE,
  "pointer-events": NOT_INTERACTIVE,
  "user-select": NOT_INTERACTIVE,
  "touch-action": NOT_INTERACTIVE,
  "caret-color": NOT_INTERACTIVE,
  resize: NOT_INTERACTIVE,
  "will-change": "it only tunes how a browser animates, and a design is static.",
  // #126: properties with a better way to write the same in the subset.
  "font-feature-settings":
    'write figures with `font-variant-numeric`: `tabular-nums` for `"tnum"`, `lining-nums` for ' +
    '`"lnum"`, `slashed-zero` for `"zero"`. Other features are not supported.',
  "font-variation-settings": "set the weight with `font-weight`. Other axes are not supported.",
  "font-synthesis": NO_SYNTHESIS,
  "font-synthesis-*": NO_SYNTHESIS,
  "line-clamp":
    "Chrome does not read it. Write `display: -webkit-box; -webkit-box-orient: vertical; " +
    "-webkit-line-clamp: 3; overflow: hidden`.",
  "-webkit-text-fill-color": "write `color` (`color: transparent` for a gradient text).",
  mask: NO_MASK,
  "mask-*": NO_MASK,
  "-webkit-mask": NO_MASK,
  "-webkit-mask-*": NO_MASK,
  "grid-template-areas":
    "areas have no names: place each item by line number, `grid-area: 1 / 2 / 3 / 4` (row start, " +
    "column start, row end, column end).",
  hyphens: "mark where a word may break with a soft hyphen (`&shy;`), or use `overflow-wrap`.",
  columns: NO_COLUMNS,
  "column-count": NO_COLUMNS,
  "column-width": NO_COLUMNS,
  "writing-mode": "text runs horizontally, left to right: turn a label with `rotate: -90deg`.",
  "image-rendering": "an image is drawn smooth, as Chrome does by default.",
  content:
    "it only applies to `::before` and `::after`, which inline styles cannot reach: write the " +
    "content as a node.",
};

/** Why `property` is left out, when `EXCLUDED_PROPERTIES` says. */
export function excludedReason(property: string): string | undefined {
  if (Object.hasOwn(EXCLUDED_PROPERTIES, property)) return EXCLUDED_PROPERTIES[property];
  for (const [name, reason] of Object.entries(EXCLUDED_PROPERTIES)) {
    if (name.endsWith("-*") && property.startsWith(name.slice(0, -1))) return reason;
  }
  return undefined;
}

const PHYSICAL: Readonly<Record<string, readonly [start: string, end: string]>> = {
  inline: ["left", "right"],
  block: ["top", "bottom"],
};
/**
 * The physical longhands of a logical border property that is not accepted as input (the common
 * logical names are, see `SHORTHANDS`), or undefined for any other property.
 */
function physicalBorder(property: string): string[] | undefined {
  const part = /^border-(inline|block)(?:-(start|end))?-(width|style|color)$/.exec(property);
  if (part !== null) {
    const [start, end] = PHYSICAL[part[1] as string] as readonly [string, string];
    const sides = part[2] === undefined ? [start, end] : [part[2] === "start" ? start : end];
    return sides.map((side) => `border-${side}-${part[3]}`);
  }
  const corner = /^border-(start|end)-(start|end)-radius$/.exec(property);
  if (corner === null) return undefined;
  const [block, inline] = [corner[1] === "start" ? "top" : "bottom", corner[2] === "start"];
  return [`border-${block}-${inline ? "left" : "right"}-radius`];
}

/**
 * The message of an `unsupported-property` diagnostic, without the leading quote of the value.
 * `accepted` are the properties the caller takes: the closest one is suggested (#129).
 */
export function unsupportedPropertyMessage(
  property: string,
  accepted: readonly string[] = MVP_PROPERTIES,
): string {
  const reason = excludedReason(property);
  if (reason !== undefined) return `\`${property}\` is not supported: ${reason}`;
  const physical = physicalBorder(property);
  if (physical !== undefined) {
    return (
      `\`${property}\` is not supported: the writing mode is horizontal, left to right, so write ` +
      `${physical.map((longhand) => `\`${longhand}\``).join(" and ")}.`
    );
  }
  const suggestion = suggestProperty(property, accepted);
  return suggestion === undefined
    ? `\`${property}\` is not a supported property.`
    : `\`${property}\` is not a supported property: did you mean \`${suggestion}\`?`;
}

/**
 * The property of `accepted` that `property` most likely means: the same in kebab-case and lower
 * case (`backgroundColor`, `Padding`), or with its prefix (`text-stroke`, `WebkitLineClamp`), or else the nearest by edit distance, one edit away (two
 * from 10 characters up), a swap of two neighbors counting as one.
 */
export function suggestProperty(property: string, accepted: readonly string[]): string | undefined {
  // A hyphen where a lowercase letter or a digit meets a capital: `COLOR` stays one word.
  const spelled = asciiLowercase(property.replace(/(?<=[a-z0-9])[A-Z]/g, (letter) => `-${letter}`));
  for (const name of [spelled, `-${spelled}`, `-webkit-${spelled}`]) {
    if (accepted.includes(name)) return name;
  }
  let best: string | undefined;
  let bestDistance = spelled.length >= 10 ? 2 : 1;
  for (const candidate of accepted) {
    const distance = editDistance(spelled, candidate, bestDistance);
    if (distance < bestDistance || (distance === bestDistance && best === undefined)) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * The optimal string alignment distance of `a` and `b` (insertions, deletions, substitutions and
 * swaps of two neighbors), or `limit + 1` when it is over `limit`.
 */
function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let least = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        (previous[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (previous[j - 1] as number) + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, (before[j - 2] as number) + 1);
      }
      row.push(value);
      least = Math.min(least, value);
    }
    if (least > limit) return limit + 1;
    before = previous;
    previous = row;
  }
  return Math.min(previous[b.length] as number, limit + 1);
}

/**
 * Validates a literal value of an MVP longhand and returns it in canonical form: css-tree's output
 * after lowercasing identifiers (but not `font-family` names), units, function names and hex colors.
 * No semantic conversion (`#fff` stays `#fff`, `0px` stays `0px`). Never throws.
 * Rules, first failure wins: `unsupported-property`, `invalid-value`, `unsupported-value`,
 * `unsupported-unit`, `unsupported-function`. `var()` is not a literal: see `normalizeDeclarations`.
 */
export function validateDeclaration(property: string, value: string): DeclarationResult {
  // The length first: no other split of the same characters gives the same key.
  return declarations.get(`${property.length}:${property}${value}`, () => {
    const result = checkDeclaration(property, value);
    if (!result.ok) Object.freeze(result.diagnostic);
    return Object.freeze(result);
  });
}

/**
 * The results of `validateDeclaration`, which depends on nothing but its arguments: parsing values
 * is most of what validating a document costs, and a document repeats its values, read after read
 * (#66). Frozen, since callers share them.
 */
const declarations = boundedCache<DeclarationResult>(20_000, 600);

function checkDeclaration(property: string, value: string): DeclarationResult {
  const fail = (reason: DeclarationReason, message: string): DeclarationResult => ({
    ok: false,
    diagnostic: { property, value, reason, message: `\`${property}: ${value}\`: ${message}` },
  });
  if (!isMvpProperty(property)) {
    return fail("unsupported-property", unsupportedPropertyMessage(property));
  }
  const ast = parseCssValue(value);
  if (ast === null || isEmptyValue(ast)) return fail("invalid-value", "cannot read the value.");
  if (findFunction(ast, (name) => name === "var") !== null) {
    return fail("unsupported-function", "`var()` is only accepted in a style, not in a literal.");
  }
  // Before the grammar, which may not know the function: what to write instead is what helps.
  const explained = findFunctionNode(ast, (name) => Object.hasOwn(EXPLAINED_FUNCTIONS, name));
  if (explained !== null) {
    const why = EXPLAINED_FUNCTIONS[asciiLowercase(explained)] as string;
    return fail("unsupported-function", `\`${explained}()\` is not supported: ${why}`);
  }
  if (!matchesGrammar(property, ast)) {
    return fail(
      "invalid-value",
      notValidMessage(
        property,
        ast,
        (given) => checkDeclaration(property, generateValue(given)).ok,
      ),
    );
  }

  const canonical = canonicalValue(property, ast);

  const only = singleIdentifier(ast);
  if (only !== null && CSS_WIDE_KEYWORDS.has(asciiLowercase(only))) {
    return fail("unsupported-value", `\`${only}\` is not supported: write the value itself.`);
  }
  const allowed = ALLOWED_KEYWORDS[property];
  if (allowed !== undefined && !allowed.has(canonical)) {
    const reasons = EXPLAINED_KEYWORDS[property];
    const why =
      reasons !== undefined && Object.hasOwn(reasons, canonical) ? reasons[canonical] : undefined;
    return fail(
      "unsupported-value",
      why === undefined
        ? `\`${property}\` only accepts ${[...allowed].map((k) => `\`${k}\``).join(", ")}.`
        : `\`${canonical}\` is not supported: ${why}`,
    );
  }
  if (GRID_PROPERTIES.has(property) && hasGridName(ast, GRID_LINES.has(property))) {
    return fail(
      "unsupported-value",
      "named grid lines and areas are not supported: place items by line number and `span`.",
    );
  }
  if (is3dTransform(property, ast)) {
    return fail("unsupported-value", `only 2D transforms are supported: ${FLAT[property]}.`);
  }
  const space = findMixSpace(ast, (name) => !MIX_SPACES.has(name));
  if (space !== null) {
    return fail(
      "unsupported-value",
      `\`color-mix()\` does not mix in \`${space}\` here: mix in ` +
        `${[...MIX_SPACES].map((name) => `\`${name}\``).join(", ")}.`,
    );
  }
  const unit = findUnit(ast, (name) => !ALLOWED_UNITS.has(name));
  if (unit !== null) {
    return fail(
      "unsupported-unit",
      VIEWPORT_UNIT.test(unit)
        ? `\`${unit}\` is not supported: ${NO_VIEWPORT_UNIT}`
        : `\`${unit}\` is not supported: lengths in \`px\`, \`em\` or \`rem\` (or \`%\`), ` +
            "angles in `deg`, `rad`, `grad` or `turn`, grid tracks in `fr`.",
    );
  }
  // Only function nodes: a `url()` is a node of its own, checked below.
  const fn = findFunctionNode(ast, (name) => !ALLOWED_FUNCTIONS.has(name));
  if (fn !== null) {
    return fail(
      "unsupported-function",
      THREE_D_TRANSFORM.test(asciiLowercase(fn))
        ? `\`${fn}()\` is not supported: only 2D transforms are.`
        : `\`${fn}()\` is not a supported function.`,
    );
  }
  const urls = urlsOf(ast);
  // Every image of a list is checked: `url(asset://…), url(https://…)` is refused.
  const url = urls.find((target) => !isAssetReference(target)) ?? urls[0];
  if (url !== undefined) {
    if (property !== URL_PROPERTY) {
      return fail(
        "unsupported-function",
        `\`url()\` is only accepted in \`${URL_PROPERTY}\`, as \`url(asset://<sha256>)\`.`,
      );
    }
    if (!isAssetReference(url)) {
      return fail(
        "unsupported-value",
        `\`url(${url})\`: only an image of the library is accepted, \`url(asset://…)\` with ` +
          "its SHA-256 in lowercase.",
      );
    }
  }
  return { ok: true, value: canonical };
}

/**
 * Whether the CSS grammar of `property` accepts `ast` (CSS-wide keywords included), with the
 * ranges and math rules css-tree 3.2.1 misses and Chrome enforces.
 */
export function matchesGrammar(property: string, ast: CssNode): boolean {
  const variants = mathVariants(ast);
  return variants !== null && variants.every((variant) => matchesPlain(property, variant));
}

/**
 * Why `ast` is refused for `property`, with the unit it lacks when that is all, as in JSX
 * (`padding: 16`): `accepts` says whether the value with it would be taken, past the grammar.
 */
export function notValidMessage(
  property: string,
  ast: CssNode,
  accepts: (value: CssNode) => boolean,
): string {
  const message = `not a valid value for \`${property}\`.`;
  if (ast.type !== "Value") return message;
  const bare = ast.children
    .toArray()
    .flatMap((node) => (node.type === "Number" && Number(node.value) !== 0 ? [node.value] : []));
  // No property takes more than four lengths side by side but a track list: past that, no guess.
  if (bare.length > 4) return message;
  // One alone, the last first (`flex: 1 1 8`), then all (`padding: 8 16`).
  const lacking = [...bare.map((number) => [number]).toReversed(), bare].find((numbers) => {
    if (numbers.length === 0) return false;
    const left = [...numbers];
    const given = clone(ast) as typeof ast;
    given.children = given.children.map((node) => {
      if (node.type !== "Number" || node.value !== left[0]) return node;
      left.shift();
      return { type: "Dimension", value: node.value, unit: "px" };
    });
    return matchesGrammar(property, given) && accepts(given);
  });
  return lacking === undefined
    ? message
    : `${message} A length needs a unit: \`${lacking.map((number) => `${number}px`).join(" ")}\`.`;
}

function matchesPlain(property: string, ast: CssNode): boolean {
  const syntax = GRAMMAR_OVERRIDES[property];
  try {
    const match =
      syntax === undefined ? lexer.matchProperty(property, ast) : lexer.match(syntax, ast);
    if (match.error !== null) return false;
  } catch {
    return false;
  }
  if (hasStraySign(ast)) return false;
  const only = singleIdentifier(ast);
  if (only !== null && NOT_IN_CHROME[property]?.has(asciiLowercase(only)) === true) return false;
  if (NON_NEGATIVE.has(property)) return !hasNegativeNumber(ast);
  if (property === "box-shadow" || property === "text-shadow") return !hasNegativeBlur(ast);
  if (property === "filter" || property === "backdrop-filter") return filtersInRange(ast);
  if (GRID_TRACKS.has(property)) return !someNode(ast, isNegative);
  if (GRID_LINES.has(property)) return gridLineInRange(ast);
  return true;
}

/** How to write each separate transform in 2D. */
const FLAT: Readonly<Record<string, string>> = {
  translate: "write one or two lengths, `translate: 10px 20px`",
  rotate: "write one angle, `rotate: 45deg`",
  scale: "write one or two numbers, `scale: 1.2 1`",
};

/** A valid `translate`, `rotate` or `scale` that names the third axis (`1px 2px 0`, `z 45deg`). */
function is3dTransform(property: string, ast: CssNode): boolean {
  if (!Object.hasOwn(FLAT, property) || ast.type !== "Value") return false;
  const parts = ast.children.filter((node) => node.type !== "WhiteSpace").size;
  return parts > (property === "rotate" ? 1 : 2);
}

/** The first color space a `color-mix()` mixes in that passes `test`, lowercased, or null. */
function findMixSpace(ast: CssNode, test: (space: string) => boolean): string | null {
  let found: string | null = null;
  walk(ast, (node) => {
    if (found !== null || node.type !== "Function") return;
    if (asciiLowercase(node.name) !== "color-mix") return;
    // `in <space>`, which the grammar checked.
    const space = node.children.filter((child) => child.type === "Identifier").toArray()[1];
    if (space?.type === "Identifier" && test(asciiLowercase(space.name))) {
      found = asciiLowercase(space.name);
    }
  });
  return found;
}

const ANY_KEYWORD = [...CSS_WIDE_KEYWORDS].join(" | ");
/** css-tree 3.2.1 reads no radius in `circle(50%)`, and takes corners, which Chrome refuses. */
const SHAPE_RADIUS = "[ <length-percentage [0,∞]> | closest-side | farthest-side ]";
/**
 * Grammars that replace css-tree's for a property. css-tree 3.2.1's `filter` grammar ends with
 * Internet Explorer's `progid:` syntax, which takes almost anything (`filter: red` passes).
 */
const GRAMMAR_OVERRIDES: Readonly<Record<string, string>> = {
  filter: `${ANY_KEYWORD} | none | [ <filter-function> | <url> ]+`,
  "backdrop-filter": `${ANY_KEYWORD} | none | [ <filter-function> | <url> ]+`,
  // css-tree 3.2.1 reads the two offsets in any order (`top 1px`); Chrome takes keywords in any
  // order, but a length only in its own place (horizontal, then vertical).
  "transform-origin":
    `${ANY_KEYWORD} | left | center | right | top | bottom | <length-percentage> | ` +
    "[ <length-percentage> | left | center | right ] [ <length-percentage> | top | center | bottom ] <length>? | " +
    "[ [ left | center | right ] && [ top | center | bottom ] ] <length>?",
  "clip-path":
    `${ANY_KEYWORD} | none | <url> | [ [ inset( <length-percentage>{1,4} [ round <'border-radius'> ]? ) | ` +
    `circle( ${SHAPE_RADIUS}? [ at <position> ]? ) | ` +
    `ellipse( ${SHAPE_RADIUS}{2}? [ at <position> ]? ) | ` +
    "polygon( [ [ nonzero | evenodd ] , ]? [ <length-percentage> <length-percentage> ]# ) ] || " +
    "<geometry-box> ]",
  // css-tree 3.2.1 drops their ranges, and the keywords of a width.
  "-webkit-line-clamp": `${ANY_KEYWORD} | none | <integer [1,∞]>`,
  "-webkit-text-stroke": `${ANY_KEYWORD} | [ <length [0,∞]> | thin | medium | thick ] || <color>`,
  "-webkit-text-stroke-width": `${ANY_KEYWORD} | <length [0,∞]> | thin | medium | thick`,
};

/** Keywords css-tree 3.2.1's grammar accepts and Chrome does not, as the whole value. */
const NOT_IN_CHROME: Readonly<Record<string, ReadonlySet<string>>> = {
  "outline-color": new Set(["auto"]),
};

/**
 * Properties whose CSS grammar only allows values ≥ 0 (`<number [0,∞]>`, `<length [0,∞]>`) but whose
 * css-tree 3.2.1 grammar drops the range: Chrome rejects `flex-grow: -1`, so must `core`.
 */
const NON_NEGATIVE: ReadonlySet<string> = new Set([
  "flex-grow",
  "flex-shrink",
  "row-gap",
  "column-gap",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "line-height",
  "outline-width",
]);

/** Track sizes: no negative length, percentage or flex factor anywhere, `repeat()` and `minmax()` included. */
const GRID_TRACKS: ReadonlySet<string> = new Set([
  "grid-template-columns",
  "grid-template-rows",
  "grid-auto-columns",
  "grid-auto-rows",
]);
const GRID_LINES: ReadonlySet<string> = new Set([
  "grid-column-start",
  "grid-column-end",
  "grid-row-start",
  "grid-row-end",
]);
/** The grid properties where a custom identifier would name a line or an area. */
const GRID_PROPERTIES: ReadonlySet<string> = new Set([...GRID_TRACKS, ...GRID_LINES]);
/** The keywords of the grid properties: any other identifier is a name. */
const GRID_KEYWORDS: ReadonlySet<string> = new Set([
  "auto",
  "span",
  "none",
  "min-content",
  "max-content",
  "auto-fill",
  "auto-fit",
  "subgrid",
]);

const GRID_LINE_KEYWORDS: ReadonlySet<string> = new Set(["auto", "span"]);

/** Filters whose argument must be ≥ 0: Chrome rejects `blur(-1px)` and `brightness(-1)`. */
const NON_NEGATIVE_FILTERS: ReadonlySet<string> = new Set([
  "blur",
  "brightness",
  "contrast",
  "grayscale",
  "invert",
  "opacity",
  "saturate",
  "sepia",
]);

/**
 * A `+` or `-` operator outside a math function, where no CSS value has one: css-tree 3.2.1 matches
 * a lone `+` as a `<number>` (`opacity: +` passes its grammar).
 */
function hasStraySign(ast: CssNode): boolean {
  let found = false;
  walk(ast, function (node) {
    if (found || isMathFunction(node)) return walk.skip;
    if (node.type === "Operator" && (node.value.trim() === "+" || node.value.trim() === "-")) {
      found = true;
    }
    return undefined;
  });
  return found;
}

/**
 * Whether `value` holds a lone `+` or `-`, which schema 3 accepted (`opacity: +`) and Chrome
 * ignores. Never throws: an unreadable value holds none.
 */
export function hasLoneSign(value: string): boolean {
  const ast = parseCssValue(value);
  return ast !== null && hasStraySign(ast);
}

function isNegative(node: CssNode): boolean {
  return (
    (node.type === "Number" || node.type === "Dimension" || node.type === "Percentage") &&
    node.value.startsWith("-") &&
    Number(node.value) !== 0
  );
}

function hasNegativeNumber(ast: CssNode): boolean {
  return ast.type === "Value" && ast.children.some(isNegative);
}

/** Whether some node of `ast` (`ast` included) passes `test`. */
function someNode(ast: CssNode, test: (node: CssNode) => boolean): boolean {
  let found = false;
  walk(ast, (node) => {
    if (!found && test(node)) found = true;
  });
  return found;
}

/**
 * The blur radius, a shadow's third length, must be ≥ 0 (css-tree 3.2.1 does not check it). `list`
 * holds one or more shadows separated by commas: a value, or the arguments of `drop-shadow()`.
 */
function hasNegativeBlur(list: CssNode): boolean {
  if (list.type !== "Value" && list.type !== "Function") return false;
  let lengths = 0;
  let negative = false;
  list.children.forEach((node) => {
    if (node.type === "Operator" && node.value === ",") lengths = 0;
    else if (node.type === "Dimension" || node.type === "Number") {
      lengths++;
      if (lengths === 3 && isNegative(node)) negative = true;
    }
  });
  return negative;
}

function filtersInRange(ast: CssNode): boolean {
  if (ast.type !== "Value") return true;
  return !ast.children.some((node) => {
    if (node.type !== "Function") return false;
    const name = asciiLowercase(node.name);
    if (name === "drop-shadow") return hasNegativeBlur(node);
    return NON_NEGATIVE_FILTERS.has(name) && node.children.some(isNegative);
  });
}

/**
 * A line number is never 0, a `span` counts at least 1 track, there is one `span` at most, and
 * `auto` stands alone (css-tree 3.2.1 reads it as a line name too, so `span auto` passes its
 * grammar).
 */
function gridLineInRange(ast: CssNode): boolean {
  if (ast.type !== "Value") return true;
  const auto = ast.children.some(
    (node) => node.type === "Identifier" && asciiLowercase(node.name) === "auto",
  );
  if (auto && ast.children.size > 1) return false;
  const spans = ast.children.filter(
    (node) => node.type === "Identifier" && asciiLowercase(node.name) === "span",
  ).size;
  // css-tree 3.2.1 reads the second `span` of `span span` as a line name; Chrome rejects it.
  if (spans > 1) return false;
  const span = spans === 1;
  return !ast.children.some(
    (node) => node.type === "Number" && (span ? Number(node.value) <= 0 : Number(node.value) === 0),
  );
}

/**
 * A named grid line or area: brackets, or an identifier that is not a grid keyword. Where a line
 * goes, only `auto` and `span` are keywords: Chrome reads `min-content` there as a line name.
 */
function hasGridName(ast: CssNode, line: boolean): boolean {
  const keywords = line ? GRID_LINE_KEYWORDS : GRID_KEYWORDS;
  let found = false;
  walk(ast, (node) => {
    // `pi` and `e` in a math function are constants, not line names.
    if (found || isMathFunction(node)) return walk.skip;
    if (node.type === "Brackets" || (node.type === "Identifier" && !keywords.has(node.name))) {
      found = true;
    }
    return undefined;
  });
  return found;
}

type MathType = "number" | "length" | "percentage" | "length-percentage" | "angle";

const MATH_FUNCTIONS: ReadonlySet<string> = new Set(["calc", "min", "max", "clamp"]);
const ANGLE_UNITS: ReadonlySet<string> = new Set(["deg", "rad", "grad", "turn"]);
/** Units that are not lengths nor angles, which no supported property takes inside `calc()`. */
const OTHER_UNITS: ReadonlySet<string> = new Set([
  "fr",
  "s",
  "ms",
  "hz",
  "khz",
  "dpi",
  "dpcm",
  "dppx",
  "x",
]);
const MATH_CONSTANTS: ReadonlySet<string> = new Set(["e", "pi"]);

/**
 * css-tree 3.2.1 accepts a math function (`calc()`, `min()`, `max()`, `clamp()`) wherever a number
 * or a dimension goes, without reading it: `calc(1px + 1)` or `width: calc(10deg)` pass. Chrome
 * checks each one's structure and type. Here a math function is read and typed, then replaced by
 * a plain value of its type (`1px`, `1%`, `1`, `1deg`), and the grammar is checked on that. A sum of
 * a length and a percentage must fit as both. Returns null when a math function is malformed or
 * mixes types, `[ast]` as is when there is none.
 */
export function mathVariants(ast: CssNode): CssNode[] | null {
  if (!someNode(ast, isMathFunction)) return [ast];
  const types: MathType[] = [];
  let malformed = false;
  walk(ast, function (node) {
    if (malformed || !isMathFunction(node)) return undefined;
    const type = mathFunctionType(node);
    if (type === null) malformed = true;
    else types.push(type);
    return walk.skip;
  });
  if (malformed) return null;
  const mixed = types.includes("length-percentage");
  return (mixed ? ["1px", "1%"] : ["1px"]).map((forMixed) => {
    const copy = clone(ast);
    walk(copy, function (node, item, list) {
      if (!isMathFunction(node)) return undefined;
      const type = mathFunctionType(node) as MathType;
      list?.replace(
        item,
        list.createItem(plainValue(type === "length-percentage" ? forMixed : REPRESENTATIVE[type])),
      );
      return walk.skip;
    });
    return copy;
  });
}

const REPRESENTATIVE: Readonly<Record<Exclude<MathType, "length-percentage">, string>> = {
  number: "1",
  length: "1px",
  percentage: "1%",
  angle: "1deg",
};

function plainValue(text: string): CssNode {
  const ast = parseCssValue(text);
  const node = ast?.type === "Value" ? ast.children.first : null;
  if (node === null || node === undefined) throw new Error(`Cannot read \`${text}\`.`);
  return node;
}

/** A number, or a math function whose result is one (`calc(1 + 1)`): a flex factor, say. */
export function isNumberNode(node: CssNode): boolean {
  return node.type === "Number" || (isMathFunction(node) && mathFunctionType(node) === "number");
}

function isMathFunction(node: CssNode): boolean {
  return node.type === "Function" && MATH_FUNCTIONS.has(asciiLowercase(node.name));
}

function mathFunctionType(node: CssNode): MathType | null {
  if (node.type !== "Function") return null;
  const args = splitOnCommas(node.children.toArray());
  const name = asciiLowercase(node.name);
  const count = name === "calc" ? 1 : name === "clamp" ? 3 : null;
  if (count === null ? args.length === 0 : args.length !== count) return null;
  let type: MathType | null = null;
  for (const arg of args) {
    const argType = sumType(arg);
    type = argType === null ? null : type === null ? argType : addTypes(type, argType);
    if (type === null) return null;
  }
  return type;
}

function splitOnCommas(nodes: CssNode[]): CssNode[][] {
  const groups: CssNode[][] = [[]];
  for (const node of nodes) {
    if (node.type === "WhiteSpace") continue;
    if (node.type === "Operator" && node.value === ",") groups.push([]);
    else groups.at(-1)?.push(node);
  }
  return groups;
}

/** The type of `term (op term)*`, where `+` and `-` need whitespace on both sides, as in CSS. */
function sumType(nodes: CssNode[]): MathType | null {
  const terms = nodes.filter((node) => node.type !== "WhiteSpace");
  if (terms.length % 2 === 0) return null;
  let sum: MathType | null = null;
  let product = factorType(terms[0] as CssNode);
  for (let i = 1; i < terms.length; i += 2) {
    const operator = terms[i] as CssNode;
    const factor = factorType(terms[i + 1] as CssNode);
    if (operator.type !== "Operator" || product === null || factor === null) return null;
    const op = operator.value.trim();
    if (op === "*") product = factor === "number" ? product : product === "number" ? factor : null;
    else if (op === "/") product = factor === "number" ? product : null;
    else if ((op === "+" || op === "-") && /^\s+[+-]\s+$/.test(operator.value)) {
      sum = sum === null ? product : addTypes(sum, product);
      if (sum === null) return null;
      product = factor;
    } else return null;
  }
  if (product === null) return null;
  return sum === null ? product : addTypes(sum, product);
}

const LENGTH_LIKE: ReadonlySet<MathType> = new Set(["length", "percentage", "length-percentage"]);

function addTypes(a: MathType, b: MathType): MathType | null {
  if (a === b) return a;
  return LENGTH_LIKE.has(a) && LENGTH_LIKE.has(b) ? "length-percentage" : null;
}

function factorType(node: CssNode): MathType | null {
  switch (node.type) {
    case "Number":
      return "number";
    case "Percentage":
      return "percentage";
    case "Dimension": {
      const unit = asciiLowercase(node.unit);
      if (ANGLE_UNITS.has(unit)) return "angle";
      // Any other unit is read as a length, so an unsupported one is reported as a unit.
      return OTHER_UNITS.has(unit) ? null : "length";
    }
    case "Parentheses":
      return sumType(node.children.toArray());
    case "Function":
      return isMathFunction(node) ? mathFunctionType(node) : null;
    case "Identifier":
      return MATH_CONSTANTS.has(asciiLowercase(node.name)) ? "number" : null;
    default:
      return null;
  }
}

function isEmptyValue(ast: CssNode): boolean {
  return ast.type !== "Value" || ast.children.isEmpty;
}

/** The name of the value's only node, if it is an identifier. */
function singleIdentifier(ast: CssNode): string | null {
  if (ast.type !== "Value" || ast.children.size !== 1) return null;
  const first = ast.children.first;
  return first?.type === "Identifier" ? first.name : null;
}

/** The canonical text of `ast`, a value of `property`, which is lowercased in place. */
export function canonicalValue(property: string, ast: CssNode): string {
  lowercase(ast, property !== "font-family");
  return generateValue(ast);
}

/**
 * Lowercases in place what CSS reads case-insensitively, identifiers only when `identifiers`, and
 * never a custom property's name (the token a `var()` names).
 */
function lowercase(ast: CssNode, identifiers: boolean): void {
  walk(ast, (node) => {
    switch (node.type) {
      case "Identifier":
        if (identifiers && !node.name.startsWith("--")) node.name = asciiLowercase(node.name);
        break;
      case "Dimension":
        node.unit = asciiLowercase(node.unit);
        break;
      case "Function":
        node.name = asciiLowercase(node.name);
        break;
      case "Hash":
        node.value = asciiLowercase(node.value);
        break;
    }
  });
}

/** The first unit, lowercased, that passes `test`, or null. */
function findUnit(ast: CssNode, test: (unit: string) => boolean): string | null {
  let found: string | null = null;
  walk(ast, (node) => {
    if (found === null && node.type === "Dimension" && test(asciiLowercase(node.unit))) {
      found = asciiLowercase(node.unit);
    }
  });
  return found;
}

/** The first function (`url()` included) whose lowercased name passes `test`, or null. */
export function findFunction(ast: CssNode, test: (name: string) => boolean): string | null {
  let found: string | null = null;
  walk(ast, (node) => {
    if (found !== null) return;
    if (node.type === "Function" && test(asciiLowercase(node.name))) found = node.name;
    else if (node.type === "Url" && test("url")) found = "url";
  });
  return found;
}

/** The name of the first function node (not `url()`) whose lowercased name passes `test`, or null. */
function findFunctionNode(ast: CssNode, test: (name: string) => boolean): string | null {
  let found: string | null = null;
  walk(ast, (node) => {
    if (found === null && node.type === "Function" && test(asciiLowercase(node.name))) {
      found = node.name;
    }
  });
  return found;
}

/** The target of the first `url()`, or null. */
function urlsOf(ast: CssNode): string[] {
  const urls: string[] = [];
  walk(ast, (node) => {
    if (node.type === "Url") urls.push(node.value);
  });
  return urls;
}

/** A `url()` of a value: its target, read as CSS reads it, and where the whole `url(…)` is written. */
export type UrlLocation = { url: string; start: number; end: number };

/** How deep the fallbacks of unknown tokens are followed: far past what anyone writes. */
export const MAX_FALLBACK_DEPTH = 32;

/**
 * Every `url()` of `value`, in order, with its offsets in `value`, but those in the fallback of a
 * token `isToken` knows: it is never used. `depth`: how many fallbacks `value` is in, the deepest of
 * which are not followed, as a style that has them is refused. Never throws.
 */
export function locateUrls(
  value: string,
  isToken: (name: string) => boolean,
  depth = 0,
): UrlLocation[] {
  const found: UrlLocation[] = [];
  if (depth > MAX_FALLBACK_DEPTH) return found;
  const ast = parseCssValue(value, true);
  if (ast === null) return found;
  walk(ast, (node) => {
    if (node.type === "Function" && asciiLowercase(node.name) === "var") {
      const name = node.children.first;
      return name?.type === "Identifier" && isToken(name.name) ? walk.skip : undefined;
    }
    if (node.type === "Url" && node.loc) {
      found.push({ url: node.value, start: node.loc.start.offset, end: node.loc.end.offset });
    } else if (node.type === "Raw" && node.loc) {
      // A `var()`'s fallback, which css-tree leaves as text: stored when the token is unknown.
      const at = node.loc.start.offset;
      for (const url of locateUrls(node.value, isToken, depth + 1)) {
        found.push({ url: url.url, start: at + url.start, end: at + url.end });
      }
    }
    return undefined;
  });
  return found;
}

/** Every `url()` target in `value`, as written. Never throws. */
export function listUrls(value: string): string[] {
  const ast = parseCssValue(value);
  return ast === null ? [] : urlsOf(ast);
}
