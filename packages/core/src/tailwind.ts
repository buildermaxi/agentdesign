import { splitTop } from "./css-parse.ts";
import type { Styles } from "./css-styles.ts";
import type { NodeTag } from "./document.ts";

/**
 * Styles as Tailwind CSS 4 classes (#6). Two steps: `preflightStyles` adds what Tailwind's own reset
 * would take from an element, then `tailwindClasses` writes each longhand as the utility that says
 * exactly that, an arbitrary value (`w-[390px]`) or an arbitrary property (`[clip-path:circle(50%)]`).
 * No two classes of an element set the same property, so their order in the compiled CSS never counts.
 */

export type TailwindClasses = {
  classes: string[];
  /** What no class can hold, left for the `style` attribute. */
  rest: Styles;
};

/** `value: class` for the values of a property that have a utility of their own. */
const KEYWORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  display: {
    none: "hidden",
    ...same("", ["block", "flex", "grid", "inline", "inline-block", "inline-flex", "inline-grid"]),
  },
  position: same("", ["static", "relative", "absolute"]),
  visibility: { visible: "visible", hidden: "invisible", collapse: "collapse" },
  "box-sizing": { "border-box": "box-border", "content-box": "box-content" },
  "flex-direction": {
    row: "flex-row",
    column: "flex-col",
    "row-reverse": "flex-row-reverse",
    "column-reverse": "flex-col-reverse",
  },
  "flex-wrap": same("flex-", ["wrap", "nowrap", "wrap-reverse"]),
  "justify-content": { ...flexEnds("justify"), ...spaces("justify"), normal: "justify-normal" },
  "align-content": { ...flexEnds("content"), ...spaces("content"), normal: "content-normal" },
  "align-items": flexEnds("items"),
  "align-self": { ...flexEnds("self"), auto: "self-auto" },
  "justify-items": same("justify-items-", ["start", "end", "center", "stretch", "normal"]),
  "justify-self": same("justify-self-", ["auto", "start", "end", "center", "stretch"]),
  "object-fit": same("object-", ["contain", "cover", "fill", "none", "scale-down"]),
  "object-position": same("object-", ["center", "top", "right", "bottom", "left"]),
  "aspect-ratio": { auto: "aspect-auto", "1": "aspect-square", "1/1": "aspect-square" },
  "grid-template-columns": { none: "grid-cols-none" },
  "grid-template-rows": { none: "grid-rows-none" },
  "grid-auto-flow": {
    row: "grid-flow-row",
    column: "grid-flow-col",
    dense: "grid-flow-dense",
    "row dense": "grid-flow-row-dense",
    "column dense": "grid-flow-col-dense",
  },
  "grid-auto-columns": tracks("auto-cols"),
  "grid-auto-rows": tracks("auto-rows"),
  "text-align": same("text-", ["left", "center", "right", "justify", "start", "end"]),
  "white-space": same("whitespace-", ["normal", "nowrap", "pre", "pre-wrap"]),
  "text-transform": { none: "normal-case", ...same("", ["uppercase", "lowercase", "capitalize"]) },
  "text-overflow": same("text-", ["ellipsis", "clip"]),
  "overflow-wrap": same("wrap-", ["anywhere", "break-word", "normal"]),
  "word-break": { "break-all": "break-all", "keep-all": "break-keep" },
  "font-style": { italic: "italic", normal: "not-italic" },
  "text-decoration-line": {
    none: "no-underline",
    ...same("", ["underline", "overline", "line-through"]),
  },
  "text-decoration-style": same("decoration-", ["solid", "double", "dotted", "dashed", "wavy"]),
  "vertical-align": same("align-", [
    "baseline",
    "top",
    "middle",
    "bottom",
    "text-top",
    "text-bottom",
    "sub",
    "super",
  ]),
  "background-image": { none: "bg-none" },
  "background-size": same("bg-", ["auto", "cover", "contain"]),
  "background-position": same("bg-", ["center", "top", "right", "bottom", "left"]),
  "background-repeat": {
    ...same("bg-", ["repeat", "no-repeat", "repeat-x", "repeat-y"]),
    ...same("bg-repeat-", ["round", "space"]),
  },
  "background-origin": boxes("bg-origin"),
  "background-clip": { ...boxes("bg-clip"), text: "bg-clip-text" },
  "box-shadow": { none: "shadow-none" },
  "text-shadow": { none: "text-shadow-none" },
  "mix-blend-mode": same("mix-blend-", [
    "normal",
    "multiply",
    "screen",
    "overlay",
    "darken",
    "lighten",
    "color-dodge",
    "color-burn",
    "hard-light",
    "soft-light",
    "difference",
    "exclusion",
    "hue",
    "saturation",
    "color",
    "luminosity",
    "plus-darker",
    "plus-lighter",
  ]),
  transform: { none: "transform-none" },
  "transform-origin": same("origin-", ["center", "top", "right", "bottom", "left"]),
  translate: { none: "translate-none" },
  rotate: { none: "rotate-none" },
  scale: { none: "scale-none" },
  filter: { none: "filter-none" },
  "backdrop-filter": { none: "backdrop-filter-none" },
  "list-style-type": { disc: "list-disc", decimal: "list-decimal" },
};

/** The utility that takes any value of a property, with the type it is told (`text-[color:…]`). */
const ARBITRARY: Readonly<Record<string, readonly [utility: string, type?: string]>> = {
  "object-position": ["object"],
  "aspect-ratio": ["aspect"],
  "grid-template-columns": ["grid-cols"],
  "grid-template-rows": ["grid-rows"],
  "grid-auto-columns": ["auto-cols"],
  "grid-auto-rows": ["auto-rows"],
  "grid-column-start": ["col-start"],
  "grid-column-end": ["col-end"],
  "grid-row-start": ["row-start"],
  "grid-row-end": ["row-end"],
  "font-family": ["font", "family-name"],
  "font-weight": ["font", "weight"],
  "font-size": ["text", "length"],
  "line-height": ["leading"],
  "letter-spacing": ["tracking"],
  "vertical-align": ["align"],
  "text-decoration-thickness": ["decoration", "length"],
  "text-underline-offset": ["underline-offset"],
  "background-image": ["bg", "image"],
  "background-size": ["bg", "size"],
  "background-position": ["bg", "position"],
  "box-shadow": ["shadow", "shadow"],
  "text-shadow": ["text-shadow", "shadow"],
  opacity: ["opacity"],
  "z-index": ["z"],
  order: ["order"],
  "flex-grow": ["grow"],
  "flex-shrink": ["shrink"],
  transform: ["transform"],
  "transform-origin": ["origin"],
  rotate: ["rotate"],
  filter: ["filter"],
  "backdrop-filter": ["backdrop-filter"],
  "outline-offset": ["outline-offset"],
  "list-style-type": ["list"],
};

/** What a utility of lengths takes beside them: keywords, and fractions of its container. */
type LengthNames = { keywords?: readonly string[]; fractions?: true };
const INTRINSIC = ["min-content", "max-content", "fit-content"];
const SIZE: LengthNames = { keywords: ["auto", ...INTRINSIC], fractions: true };
const MAX_SIZE: LengthNames = { keywords: ["none", ...INTRINSIC], fractions: true };
const PLACE: LengthNames = { keywords: ["auto"], fractions: true };

const COLORS: Readonly<Record<string, string>> = {
  color: "text",
  "background-color": "bg",
  "text-decoration-color": "decoration",
  "outline-color": "outline",
};

/** Tailwind's names for values of its default theme, by the theme variable each reads. */
const TEXT_SIZES: Readonly<Record<string, number>> = {
  xs: 12,
  sm: 14,
  base: 16,
  lg: 18,
  xl: 20,
  "2xl": 24,
  "3xl": 30,
  "4xl": 36,
  "5xl": 48,
  "6xl": 60,
  "7xl": 72,
  "8xl": 96,
  "9xl": 128,
};
const RADII: Readonly<Record<string, number>> = {
  xs: 2,
  sm: 4,
  md: 6,
  lg: 8,
  xl: 12,
  "2xl": 16,
  "3xl": 24,
  "4xl": 32,
};
const OVERFLOWS: ReadonlySet<string> = new Set(["visible", "hidden", "clip", "scroll", "auto"]);
const WEIGHTS: Readonly<Record<string, string>> = {
  "100": "thin",
  "200": "extralight",
  "300": "light",
  "400": "normal",
  normal: "normal",
  "500": "medium",
  "600": "semibold",
  "700": "bold",
  bold: "bold",
  "800": "extrabold",
  "900": "black",
};
const LINE_HEIGHTS: Readonly<Record<string, string>> = {
  "1.25": "tight",
  "1.375": "snug",
  "1.5": "normal",
  "1.625": "relaxed",
  "2": "loose",
};
const TRACKING: Readonly<Record<string, string>> = {
  "-0.05em": "tighter",
  "-0.025em": "tight",
  "0.025em": "wide",
  "0.05em": "wider",
  "0.1em": "widest",
};
const NUMERIC_KEYWORDS: ReadonlySet<string> = new Set([
  "ordinal",
  "slashed-zero",
  "lining-nums",
  "oldstyle-nums",
  "proportional-nums",
  "tabular-nums",
  "diagonal-fractions",
  "stacked-fractions",
]);

const BORDER_SIDES = ["top", "right", "bottom", "left"] as const;
const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"] as const;
const INTEGER = /^\d+$/;

/**
 * `styles`, stored longhands, as classes. `isToken` says whether the document has a token of a name:
 * the export defines it next to the code, so a utility that reads a theme variable of that name
 * (`p-4` reads `--spacing`) would read the design's and is not used.
 *
 * A length in `px` is written on Tailwind's scale, in `rem`, as on a page whose root font size is the
 * browser's 16 px, as the canvas's is.
 */
export function tailwindClasses(
  styles: Readonly<Styles>,
  isToken: (name: string) => boolean,
): TailwindClasses {
  // By name: a file read back holds the same styles in another order.
  const left = new Map(
    Object.keys(styles)
      .toSorted()
      .map((property) => [property, styles[property] as string]),
  );
  const classes: string[] = [];
  const themed = (variable: string, name: string) => (isToken(variable) ? undefined : name);
  /** Writes `name` for `properties`; with no name, leaves them to the next rule that takes them. */
  const put = (name: string | undefined, ...properties: string[]) => {
    if (name === undefined) return false;
    classes.push(name);
    for (const property of properties) left.delete(property);
    return true;
  };

  /** A length: one of `names`, a step of the spacing scale, or an arbitrary value. */
  const length = (
    utility: string,
    value: string,
    { keywords = [], fractions }: LengthNames = {},
  ): string | undefined => {
    if (keywords.includes(value)) return `${utility}-${value.replace(/-content$/, "")}`;
    const [, minus, part] = /^(-?)(50|100)%$/.exec(value) ?? [];
    if (fractions && part !== undefined) {
      return `${minus}${utility}-${part === "50" ? "1/2" : "full"}`;
    }
    const px = pixels(value);
    const steps = px === undefined ? undefined : spacingSteps(Math.abs(px));
    if (px === undefined || steps === undefined) return arbitrary(utility, value);
    const name = `${px < 0 ? "-" : ""}${utility}-${steps}`;
    return steps === "px" ? name : (themed("--spacing", name) ?? arbitrary(utility, value));
  };

  const color = (utility: string, value: string): string | undefined => {
    if (value === "transparent") return `${utility}-transparent`;
    if (value === "currentcolor") return `${utility}-current`;
    const name = /^(?:white|#fff|#ffffff)$/.test(value)
      ? themed("--color-white", `${utility}-white`)
      : /^(?:black|#000|#000000)$/.test(value)
        ? themed("--color-black", `${utility}-black`)
        : undefined;
    return name ?? arbitrary(utility, value, "color");
  };

  /**
   * One value per side: one class for the four, else one per axis whose sides agree, else one per
   * side. `write` gives the class of a value for a utility (`p`, `px`, `pt`).
   */
  const perSide = (
    names: readonly [all: string, x: string, y: string, ...sides: string[]],
    properties: readonly string[],
    write: (utility: string, value: string) => string | undefined,
  ) => {
    const [all, x, y, ...sides] = names;
    const [top, right, bottom, start] = properties.map((property) => left.get(property));
    const value = (index: number) => left.get(properties[index] as string);
    const axis = (utility: string, a: number, b: number) =>
      put(write(utility, value(a) as string), properties[a] as string, properties[b] as string);
    if (top !== undefined && top === right && top === bottom && top === start) {
      put(write(all, top), ...properties);
      return;
    }
    if (right !== undefined && right === start) axis(x, 1, 3);
    if (top !== undefined && top === bottom) axis(y, 0, 2);
    for (const [index, side] of sides.entries()) {
      const own = value(index);
      if (own !== undefined) put(write(side, own), properties[index] as string);
    }
  };

  // Rules that take several properties at once come first.
  const clamp = left.get("-webkit-line-clamp");
  if (
    clamp !== undefined &&
    INTEGER.test(clamp) &&
    left.get("display") === "-webkit-box" &&
    left.get("-webkit-box-orient") === "vertical" &&
    left.get("overflow-x") === "hidden" &&
    left.get("overflow-y") === "hidden"
  ) {
    put(
      `line-clamp-${clamp}`,
      "-webkit-line-clamp",
      "display",
      "-webkit-box-orient",
      "overflow-x",
      "overflow-y",
    );
  }
  const keyword = (property: string) => {
    const value = left.get(property);
    const names = KEYWORDS[property];
    if (value === undefined || names === undefined || !Object.hasOwn(names, value)) return;
    put(names[value], property);
  };
  for (const property of ["position", "visibility", "display", "box-sizing"]) keyword(property);

  // Sizes and places.
  perSide(["inset", "inset-x", "inset-y", ...BORDER_SIDES], BORDER_SIDES, (utility, value) =>
    length(utility, value, PLACE),
  );
  const width = left.get("width");
  if (width !== undefined && width === left.get("height")) {
    put(length("size", width, SIZE), "width", "height");
  }
  for (const [property, utility] of [
    ["width", "w"],
    ["height", "h"],
  ] as const) {
    for (const [prefix, names] of [
      ["", SIZE],
      ["min-", SIZE],
      ["max-", MAX_SIZE],
    ] as const) {
      const value = left.get(prefix + property);
      if (value !== undefined) put(length(prefix + utility, value, names), prefix + property);
    }
  }
  for (const [box, utility, names] of [
    ["margin", "m", { keywords: ["auto"] }],
    ["padding", "p", {}],
  ] as const) {
    perSide(
      sideNames(utility, ""),
      BORDER_SIDES.map((side) => `${box}-${side}`),
      (name, value) => length(name, value, names),
    );
  }

  // Flex and grid.
  const grow = left.get("flex-grow");
  const shrink = left.get("flex-shrink");
  const flex = `${grow} ${shrink} ${left.get("flex-basis")}`;
  const flexNames = { "1 1 0%": "flex-1", "1 1 auto": "flex-auto", "0 0 auto": "flex-none" };
  put(new Map(Object.entries(flexNames)).get(flex), "flex-grow", "flex-shrink", "flex-basis");
  const basis = left.get("flex-basis");
  if (basis !== undefined) put(length("basis", basis, PLACE), "flex-basis");
  for (const [property, utility] of [
    ["flex-grow", "grow"],
    ["flex-shrink", "shrink"],
  ] as const) {
    const value = left.get(property);
    if (value === "1") put(utility, property);
    else if (value !== undefined && INTEGER.test(value)) put(`${utility}-${value}`, property);
  }
  const rowGap = left.get("row-gap");
  if (rowGap !== undefined && rowGap === left.get("column-gap")) {
    put(length("gap", rowGap), "row-gap", "column-gap");
  }
  for (const [property, utility] of [
    ["column-gap", "gap-x"],
    ["row-gap", "gap-y"],
  ] as const) {
    const value = left.get(property);
    if (value !== undefined) put(length(utility, value), property);
  }
  for (const [property, utility] of [
    ["grid-template-columns", "grid-cols"],
    ["grid-template-rows", "grid-rows"],
  ] as const) {
    const count = /^repeat\((\d+),minmax\(0,1fr\)\)$/.exec(left.get(property) ?? "")?.[1];
    if (count !== undefined) put(`${utility}-${count}`, property);
  }
  for (const [line, utility] of [
    ["grid-column", "col"],
    ["grid-row", "row"],
  ] as const) {
    const [from, to] = [`${line}-start`, `${line}-end`];
    const span = /^span (\d+)$/.exec(left.get(from) ?? "")?.[1];
    // `span 2 / auto` and `span 2 / span 2`, what the utility writes, place an item alike.
    if (span !== undefined && left.get(to) === "auto") put(`${utility}-span-${span}`, from, to);
    else if (left.get(from) === "1" && left.get(to) === "-1") {
      put(`${utility}-span-full`, from, to);
    }
    for (const [property, edge] of [
      [from, "start"],
      [to, "end"],
    ] as const) {
      const value = left.get(property);
      if (value === "auto") put(`${utility}-${edge}-auto`, property);
      else if (value !== undefined) put(integer(`${utility}-${edge}`, value), property);
    }
  }
  for (const property of ["z-index", "order"]) {
    const value = left.get(property);
    if (value === undefined) continue;
    if (property === "z-index" && value === "auto") put("z-auto", property);
    else put(integer((ARBITRARY[property] as readonly [string])[0], value), property);
  }
  const overflow = left.get("overflow-x") ?? "";
  if (OVERFLOWS.has(overflow) && overflow === left.get("overflow-y")) {
    put(`overflow-${overflow}`, "overflow-x", "overflow-y");
  }
  for (const axis of ["x", "y"]) {
    const value = left.get(`overflow-${axis}`) ?? "";
    // Another, such as `overlay`, is written as the property.
    if (OVERFLOWS.has(value)) put(`overflow-${axis}-${value}`, `overflow-${axis}`);
  }

  // Text. A named size also sets a line height, which the node's own replaces.
  const size = pixels(left.get("font-size") ?? "");
  const sizeName = Object.keys(TEXT_SIZES).find((name) => TEXT_SIZES[name] === size);
  if (sizeName !== undefined && left.has("line-height")) {
    put(themed(`--text-${sizeName}`, `text-${sizeName}`), "font-size");
  }
  const lineHeight = left.get("line-height");
  if (lineHeight === "1") put("leading-none", "line-height");
  else if (lineHeight !== undefined && Object.hasOwn(LINE_HEIGHTS, lineHeight)) {
    const name = LINE_HEIGHTS[lineHeight] as string;
    put(themed(`--leading-${name}`, `leading-${name}`), "line-height");
  } else if (lineHeight !== undefined && pixels(lineHeight) !== undefined) {
    put(length("leading", lineHeight), "line-height");
  }
  const tracking = left.get("letter-spacing");
  if (tracking !== undefined && Object.hasOwn(TRACKING, tracking)) {
    const name = TRACKING[tracking] as string;
    put(themed(`--tracking-${name}`, `tracking-${name}`), "letter-spacing");
  }
  const weight = left.get("font-weight");
  if (weight !== undefined && Object.hasOwn(WEIGHTS, weight)) {
    const name = WEIGHTS[weight] as string;
    put(themed(`--font-weight-${name}`, `font-${name}`), "font-weight");
  }
  const numeric = left.get("font-variant-numeric");
  if (numeric === "normal") put("normal-nums", "font-variant-numeric");
  else if (numeric?.split(" ").every((each) => NUMERIC_KEYWORDS.has(each)) === true) {
    classes.push(...numeric.split(" "));
    left.delete("font-variant-numeric");
  }
  for (const property of ["text-decoration-thickness", "text-underline-offset"]) {
    const value = left.get(property);
    const [utility] = ARBITRARY[property] as readonly [string];
    if (value === "auto" || value === "from-font") put(`${utility}-${value}`, property);
    // Only an offset has a class for less than 0.
    else if (value !== undefined && !(utility === "decoration" && value.startsWith("-"))) {
      put(pixelCount(utility, value), property);
    }
  }
  for (const [property, utility] of Object.entries(COLORS)) {
    const value = left.get(property);
    if (value !== undefined) put(color(utility, value), property);
  }

  // Borders. A width utility also sets the style, solid unless a style utility says otherwise.
  const lines = (part: string) => BORDER_SIDES.map((side) => `border-${side}-${part}`);
  const border = [...lines("width"), ...lines("style"), ...lines("color")];
  if (border.every((property) => left.get(property) === "revert"))
    put("[border:revert]", ...border);
  const wide = BORDER_SIDES.filter((side) => left.has(`border-${side}-width`));
  perSide(sideNames("border", "-"), lines("width"), stroke);
  const solid = wide.filter((side) => !left.has(`border-${side}-width`));
  const lineStyle = left.get("border-top-style") ?? "";
  if (
    /^(?:solid|dashed|dotted|double|hidden|none)$/.test(lineStyle) &&
    lines("style").every((property) => left.get(property) === lineStyle)
  ) {
    const said = lineStyle === "solid" && solid.length === BORDER_SIDES.length;
    if (!said) classes.push(`border-${lineStyle}`);
    for (const property of lines("style")) left.delete(property);
  }
  for (const side of solid) {
    if (left.get(`border-${side}-style`) === "solid") left.delete(`border-${side}-style`);
  }
  perSide(sideNames("border", "-"), lines("color"), color);
  radii(left, put, (utility, value) => {
    if (value === "9999px") return `${utility}-full`;
    const px = pixels(value);
    if (px === 0) return `${utility}-none`;
    const name = Object.keys(RADII).find((each) => RADII[each] === px);
    return (
      (name === undefined ? undefined : themed(`--radius-${name}`, `${utility}-${name}`)) ??
      arbitrary(utility, value)
    );
  });
  const outlineWidth = left.get("outline-width");
  if (outlineWidth !== undefined) {
    put(stroke("outline", outlineWidth), "outline-width");
    if (left.get("outline-style") === "solid") left.delete("outline-style");
  }
  const outlineStyle = left.get("outline-style");
  if (outlineStyle !== undefined && /^(?:solid|dashed|dotted|double|none)$/.test(outlineStyle)) {
    put(`outline-${outlineStyle}`, "outline-style");
  }
  const outlineOffset = left.get("outline-offset");
  if (outlineOffset !== undefined) {
    put(pixelCount("outline-offset", outlineOffset), "outline-offset");
  }

  // Effects.
  const opacity = percent(left.get("opacity"));
  if (opacity !== undefined && opacity <= 100) put(`opacity-${opacity}`, "opacity");
  const translate = splitTop(left.get("translate") ?? "none", /\s/);
  if (translate[0] !== "none") {
    const [x = "0", y = "0"] = translate;
    const across = length("translate-x", x, { fractions: true });
    const down = translate.length === 1 ? "" : length("translate-y", y, { fractions: true });
    if (across !== undefined && down !== undefined && put(across, "translate") && down !== "") {
      put(down);
    }
  }
  const degrees = /^(-?)(\d+)deg$/.exec(left.get("rotate") ?? "");
  if (degrees !== null) put(`${degrees[1]}rotate-${degrees[2]}`, "rotate");
  const scale = splitTop(left.get("scale") ?? "none", /\s/);
  if (scale[0] !== "none") {
    const factor = (utility: string, value: string) => {
      const whole = percent(value);
      return whole === undefined ? arbitrary(utility, value) : `${utility}-${whole}`;
    };
    const [x, y] = scale as [string, string?];
    const across = factor(y === undefined ? "scale" : "scale-x", x);
    const down = y === undefined ? "" : factor("scale-y", y);
    if (across !== undefined && down !== undefined && put(across, "scale") && down !== "") {
      put(down);
    }
  }

  // One property each: a keyword's own utility, then an arbitrary value, then the property itself.
  for (const [property, value] of left) {
    keyword(property);
    if (!left.has(property)) continue;
    const [utility, type] = ARBITRARY[property] ?? [];
    if (property === "text-indent") put(length("indent", value), property);
    else if (utility !== undefined) put(arbitrary(utility, value, type), property);
    if (left.has(property)) put(arbitraryProperty(property, value), property);
  }
  return { classes, rest: Object.fromEntries(left) };
}

/** What only `preflightStyles` writes: no value of a utility's type, so its property says it. */
const WIDE = /^(?:initial|revert)$/;

type Put = (name: string | undefined, ...properties: string[]) => boolean;

const radius = (corner: string) => `border-${corner}-radius`;

/** The corners: one class for the four, else one per side whose two corners agree, else one each. */
function radii(
  left: ReadonlyMap<string, string>,
  put: Put,
  write: (utility: string, value: string) => string | undefined,
): void {
  const value = (corner: string) => left.get(radius(corner));
  const groups: readonly [string, readonly string[]][] = [
    ["rounded", CORNERS],
    ["rounded-t", ["top-left", "top-right"]],
    ["rounded-b", ["bottom-right", "bottom-left"]],
    ["rounded-l", ["top-left", "bottom-left"]],
    ["rounded-r", ["top-right", "bottom-right"]],
    ["rounded-tl", ["top-left"]],
    ["rounded-tr", ["top-right"]],
    ["rounded-br", ["bottom-right"]],
    ["rounded-bl", ["bottom-left"]],
  ];
  for (const [utility, corners] of groups) {
    const first = value(corners[0] as string);
    // Two radii for one corner: only its own property takes both.
    if (first === undefined || splitTop(first, /\s/).length > 1) continue;
    if (!corners.every((corner) => value(corner) === first)) continue;
    const whole = first === "revert" && corners === CORNERS ? "[border-radius:revert]" : undefined;
    put(whole ?? write(utility, first), ...corners.map(radius));
  }
}

/** `[utility]`, `[utility]x`, `[utility]y` and one per side: `p`, `px`, `pt`; `border`, `border-x`. */
function sideNames(utility: string, dash: string): [string, string, string, ...string[]] {
  const name = (part: string) => `${utility}${dash}${part}`;
  return [utility, name("x"), name("y"), name("t"), name("r"), name("b"), name("l")];
}

/** `-z-1`, `order-2`: a whole number, which the utilities take as such. */
function integer(utility: string, value: string): string | undefined {
  const [, sign, digits] = /^(-?)(\d+)$/.exec(value) ?? [];
  return digits === undefined ? undefined : `${sign}${utility}-${digits}`;
}

/** `border-2`, `-outline-offset-1`: a whole number of pixels, for the utilities that count them. */
function pixelCount(utility: string, value: string): string | undefined {
  return integer(utility, value === "0" ? value : value.endsWith("px") ? value.slice(0, -2) : "");
}

/** The width of a line: `border` for 1 px, `border-2`, `outline-1`, `border-[0.1em]`. */
function stroke(utility: string, value: string): string | undefined {
  if (value === "1px" && utility.startsWith("border")) return utility;
  return pixelCount(utility, value) ?? arbitrary(utility, value, "length");
}

/** `0.5` or `50%` as 50; `undefined` for what is no whole percentage from 0 up. */
function percent(value: string | undefined): number | undefined {
  const [, number, sign] = /^(\d+(?:\.\d+)?|\.\d+)(%?)$/.exec(value ?? "") ?? [];
  if (number === undefined) return undefined;
  const all = Number(number) * (sign === "%" ? 1 : 100);
  const whole = Math.round(all);
  return Math.abs(all - whole) < 1e-9 ? whole : undefined;
}

/** A length in `px` or `rem` as pixels, a `rem` being 16; `undefined` for any other value. */
function pixels(value: string): number | undefined {
  const [, number, unit] = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(px|rem)?$/.exec(value) ?? [];
  if (number === undefined || (unit === undefined && Number(number) !== 0)) return undefined;
  return Number(number) * (unit === "rem" ? 16 : 1);
}

/** The largest step of the spacing scale written: past it, a length reads better as itself. */
const MAX_STEPS = 96;

/** `px`, a length from 0 up, on the spacing scale, a step being 4 px: whole and half steps only. */
function spacingSteps(px: number): string | undefined {
  if (px === 1) return "px";
  const steps = px / 4;
  return Number.isInteger(steps * 2) && steps <= MAX_STEPS ? String(steps) : undefined;
}

/** The values whose type Tailwind sees by itself: it is told of any other (`text-[color:red]`). */
const PLAIN_TYPES: Readonly<Record<string, RegExp>> = {
  color: /^(?:#|(?:rgba?|hsla?|oklch|oklab|color-mix)\()/,
  length: /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|r?em)$/,
  image: /^(?:url|(?:linear|radial|conic)-gradient)\(/,
  shadow: /^(?:-?[\d.]|inset )/,
};

/** `utility-[value]`, or `utility-[type:value]`; `undefined` for a value no class can hold. */
function arbitrary(utility: string, value: string, type?: string): string | undefined {
  const written = WIDE.test(value) ? undefined : classValue(value);
  if (written === undefined) return undefined;
  // A token may be anything.
  const plain =
    type === undefined ||
    (!value.includes("var(") &&
      splitTop(value, /,/).every((part) => PLAIN_TYPES[type]?.test(part) === true));
  return `${utility}-[${plain ? "" : `${type}:`}${written}]`;
}

function arbitraryProperty(property: string, value: string): string | undefined {
  const written = classValue(value);
  return written === undefined ? undefined : `[${property}:${written}]`;
}

/** A quoted string a class can hold: a font's name in letters, digits and a few signs. */
const PLAIN_STRING = /^"[\p{L}\p{N} _.-]+"$/u;
/** What a value may hold beside strings: nothing that ends a class or a `className`. */
const PLAIN_VALUE = /^[\p{L}\p{N} _.,%#()/+*:-]*$/u;

/**
 * A CSS value as a class writes it: spaces as `_`, `_` escaped but in a token's name, which Tailwind
 * keeps as written, and strings in single quotes, `className` being in double ones. `undefined` for
 * what would not survive Tailwind's reading of the source: a quote or an escape in a font's name.
 */
function classValue(value: string): string | undefined {
  const strings = value.match(/"[^"]*"/g) ?? [];
  if (!strings.every((each) => PLAIN_STRING.test(each))) return undefined;
  if (!PLAIN_VALUE.test(value.replaceAll(/"[^"]*"/g, ""))) return undefined;
  return value.replaceAll(/var\(--[\w-]+\)|[ _"]/g, (part) =>
    part === " " ? "_" : part === "_" ? String.raw`\_` : part === '"' ? "'" : part,
  );
}

/** What `preflightStyles` needs to know of where an element is. */
export type PreflightPlace = {
  /** The element that is exported, which inherits from the page and no longer from the canvas. */
  root: boolean;
  /** The parent's styles, `undefined` when it is a page. */
  parent: Readonly<Styles> | undefined;
  /** The properties an ancestor sets, among those a node inherits. */
  inherits: ReadonlySet<string>;
  /** How many `ul` and `ol` hold it. */
  lists: number;
};

const vertical = (value: string): Styles => ({ "margin-top": value, "margin-bottom": value });
const heading = (size: string, margin: string): Styles => ({
  "font-size": size,
  "font-weight": "bold",
  ...vertical(margin),
});
/** What Chrome gives each tag and Tailwind's reset takes away, whatever holds the element. */
export const TAG_STYLES: Readonly<Partial<Record<NodeTag, Styles>>> = {
  p: vertical("1em"),
  h1: heading("2em", "0.67em"),
  h2: heading("1.5em", "0.83em"),
  h3: heading("1.17em", "1em"),
  h4: { "font-weight": "bold", ...vertical("1.33em") },
  h5: heading("0.83em", "1.67em"),
  h6: heading("0.67em", "2.33em"),
};

/**
 * `styles` with what Chrome's own stylesheet gives the element, where Tailwind's reset (preflight)
 * says something else and the node says nothing: a paragraph's margins, a heading's size, a button's
 * look, `content-box`. Those defaults are part of what the canvas shows. The result says the same
 * with the reset as without it.
 */
export function preflightStyles(
  tag: NodeTag,
  styles: Readonly<Styles>,
  place: PreflightPlace,
): Styles {
  const added: Styles = { ...TAG_STYLES[tag] };
  if (tag === "ul" || tag === "ol") {
    if (place.lists === 0) Object.assign(added, vertical("1em"));
    added["padding-left"] = "40px";
    const bullets = ["disc", "circle", "square"];
    added["list-style-type"] =
      tag === "ol" ? "decimal" : (bullets[Math.min(place.lists, 2)] as string);
  } else if (tag === "button") {
    Object.assign(added, buttonStyles(styles, place));
  } else if (tag === "a") {
    // The reset has a link repeat its parent's line.
    for (const [property, initial] of [
      ["text-decoration-line", "none"],
      ["text-decoration-style", "solid"],
      ["text-decoration-color", "currentcolor"],
      ["text-decoration-thickness", "auto"],
    ] as const) {
      if (place.parent !== undefined && Object.hasOwn(place.parent, property)) {
        added[property] = initial;
      }
    }
  } else if (tag === "img" || tag === "svg") {
    const { display } = styles;
    // An item of a flex or grid container is a block whatever its `display`.
    const item = /flex|grid/.test(place.parent?.display ?? "");
    if (!item && (display === undefined || display.startsWith("inline"))) {
      Object.assign(added, { display: "inline", "vertical-align": "baseline" });
    }
    if (tag === "img") added["max-width"] = "none";
  }
  if (place.root && tag !== "button") {
    // What the reset sets on the page, where the canvas has the browser's own.
    if (!place.inherits.has("line-height")) added["line-height"] = "normal";
    if (!place.inherits.has("font-family")) added["font-family"] = "initial";
  }
  const all: Styles = { ...added, ...styles };
  for (const line of ["outline", ...BORDER_SIDES.map((side) => `border-${side}`)]) {
    Object.assign(all, lineDefaults(line, all));
  }
  if (tag !== "button" && styles["box-sizing"] === undefined && countsPadding(tag, all)) {
    all["box-sizing"] = "content-box";
  }
  return all;
}

/**
 * A line needs a style to show and is `medium` without a width. The reset and the width utilities
 * make it solid, and the reset 0 wide: the one missing is written.
 */
function lineDefaults(line: string, styles: Readonly<Styles>): Styles {
  const width = styles[`${line}-width`];
  const style = styles[`${line}-style`];
  if (width !== undefined && style === undefined) return { [`${line}-style`]: "none" };
  if (width === undefined && style !== undefined && !/^(?:none|hidden|revert)$/.test(style)) {
    return { [`${line}-width`]: "medium" };
  }
  return {};
}

/** Chrome's own look of a button, where the node leaves it: `revert` gives it back exactly. */
function buttonStyles(styles: Readonly<Styles>, { inherits }: PreflightPlace): Styles {
  const added: Styles = {
    "padding-top": "1px",
    "padding-bottom": "1px",
    "padding-left": "6px",
    "padding-right": "6px",
    "background-color": "revert",
    "font-family": "revert",
    "font-size": "revert",
    "line-height": "normal",
  };
  for (const [property, initial] of [
    ["font-weight", "normal"],
    ["font-style", "normal"],
    ["font-variant-numeric", "normal"],
    ["letter-spacing", "normal"],
    ["color", "revert"],
  ] as const) {
    if (inherits.has(property)) added[property] = initial;
  }
  for (const side of BORDER_SIDES) {
    for (const part of ["width", "style", "color"]) added[`border-${side}-${part}`] = "revert";
  }
  // Rounded by the system, but only as long as the node paints no part of it.
  if (!Object.keys(styles).some((property) => /^(?:background|border)-/.test(property))) {
    for (const corner of CORNERS) added[`border-${corner}-radius`] = "revert";
  }
  return added;
}

const isZero = (value: string | undefined) =>
  value === undefined || /^0(?:px|r?em|%)?$/.test(value);
const SIZE_PROPERTIES = [
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "flex-basis",
  "aspect-ratio",
];

/**
 * Whether `box-sizing` changes the element: it has a size, and something around its content. An
 * icon has one in its markup, `width` and `height` being styles to Chrome.
 */
function countsPadding(tag: NodeTag, styles: Readonly<Styles>): boolean {
  const sized = SIZE_PROPERTIES.some((property) => {
    const value = styles[property];
    return !isZero(value) && !/^(?:auto|none|content|(?:min|max|fit)-content)$/.test(value ?? "");
  });
  return (
    (sized || tag === "svg") &&
    BORDER_SIDES.some(
      (side) => !isZero(styles[`padding-${side}`]) || !isZero(styles[`border-${side}-width`]),
    )
  );
}

function same(prefix: string, values: readonly string[]): Record<string, string> {
  return Object.fromEntries(values.map((value) => [value, `${prefix}${value}`]));
}
function flexEnds(utility: string): Record<string, string> {
  return {
    "flex-start": `${utility}-start`,
    "flex-end": `${utility}-end`,
    ...same(`${utility}-`, ["center", "baseline", "stretch"]),
  };
}
function spaces(utility: string): Record<string, string> {
  return {
    "space-between": `${utility}-between`,
    "space-around": `${utility}-around`,
    "space-evenly": `${utility}-evenly`,
  };
}
function boxes(utility: string): Record<string, string> {
  return {
    "border-box": `${utility}-border`,
    "padding-box": `${utility}-padding`,
    "content-box": `${utility}-content`,
  };
}
function tracks(utility: string): Record<string, string> {
  return {
    auto: `${utility}-auto`,
    "min-content": `${utility}-min`,
    "max-content": `${utility}-max`,
    "minmax(0,1fr)": `${utility}-fr`,
  };
}
