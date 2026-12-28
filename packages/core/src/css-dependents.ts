import { asciiLowercase, type CssDiagnostic, cssTrim, parseCssValue } from "./css-parse.ts";
import type { CssNode } from "./css-tree.js";
import { CSS_WIDE_KEYWORDS } from "./css-values.ts";

/**
 * Declarations that only make sense together (#123). Each is validated on its own, so a refused one
 * can leave another that then renders worse than neither: `color: transparent` without its text
 * stroke, `color: white` without its background, the square a `clip-path` would have cut into a
 * triangle. `refuseDependents` refuses the ones left without what they need.
 */

/** One declaration of a write once validated on its own. */
export type ReadDeclaration = {
  property: string;
  /** `null` for a removal. */
  value: string | null;
  /** The longhands it sets, or removes (`null`): none when it was refused. */
  longhands: Record<string, string | null>;
  /** Its own diagnostics, a warning or the reason it was refused. */
  diagnostics: (Omit<CssDiagnostic, "value"> & { value: string | null })[];
  /** Refused for the property itself, written too, not for its value (a prefixed name). */
  superseded?: true;
};

type Longhands = Readonly<Record<string, string | null>>;
/** Styles as one token mode reads them: literals only. */
type Literals = Readonly<Record<string, string>>;

/** `styles` as each token mode reads them, the longhands without a value (`null`) left out. */
export type ReadModes = (styles: Longhands) => Literals[];

/** The styles a write goes over. */
export type WrittenOver = {
  /** Those of each node, or of each part of a text, as it shows: what is kept must hold on all. */
  before: readonly Readonly<Record<string, string>>[];
  /** A part of a text: its own background is a box behind it, never clipped to its glyphs. */
  part?: boolean;
};

const CLIP_PATHS: ReadonlySet<string> = new Set(["clip-path", "-webkit-clip-path"]);
const BACKGROUNDS: ReadonlySet<string> = new Set([
  "background",
  "background-color",
  "background-image",
]);
/** What can paint the glyphs of a transparent text, as agents write it, supported or not. */
const GLYPH_PAINTERS: ReadonlySet<string> = new Set([
  ...BACKGROUNDS,
  "background-clip",
  "-webkit-background-clip",
  "-webkit-text-stroke",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
  "-webkit-text-fill-color",
  "text-stroke",
  "text-shadow",
]);

/** What a box paints, apart from its content: the longhands of each kind, and whether they paint. */
const BOX_PAINT: readonly {
  has: (longhand: string) => boolean;
  paints: (styles: Literals) => boolean;
}[] = [
  { has: (name) => name.startsWith("background-"), paints: paintsBackground },
  {
    has: (name) => /^border-.*-(?:width|style|color)$/.test(name),
    paints: (styles) =>
      ["top", "right", "bottom", "left"].some((side) => paintsLine(styles, `border-${side}`)),
  },
  {
    has: (name) => /^outline-(?:width|style|color)$/.test(name),
    paints: (styles) => paintsLine(styles, "outline"),
  },
  {
    has: (name) => name === "box-shadow",
    // A shadow of no color takes the text's, which may be any.
    paints: (styles) => paintsShadow(styles["box-shadow"], false),
  },
  {
    has: (name) => name === "backdrop-filter",
    paints: (styles) => (styles["backdrop-filter"] ?? "none") !== "none",
  },
];

/** The longhands that say whether a text's glyphs show: all that is read of what a write goes over. */
const GLYPH_LONGHANDS = [
  "background-image",
  "background-color",
  "background-clip",
  "text-shadow",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
];

/**
 * Refuses, in the declarations of one write in reading order, each one left without a declaration
 * refused in the same write that it depends on: it then sets nothing and its diagnostics are one
 * `depends-on-refused`. Changes `list` in place.
 *
 * - A refused `clip-path`, unless another one of the write clips the box: what the box paints in some mode
 *   (background, borders, outline, shadow, backdrop filter), which would show whole.
 * - A refused background: the text's `color`, chosen for it, unless the write paints another one in
 *   every mode.
 * - A refused painter of glyphs (`-webkit-text-stroke`, `background-clip`…): a `color`
 *   transparent in some mode, unless something accepted paints the text there.
 */
export function refuseDependents(
  list: ReadDeclaration[],
  inModes: ReadModes,
  { before, part = false }: WrittenOver = { before: [{}] },
): void {
  if (!list.some(isRefused)) return;

  const clip = list.findLast(
    (each) => CLIP_PATHS.has(asciiLowercase(each.property)) && each.superseded !== true,
  );
  const clipped = (longhandsOf(list)["clip-path"] ?? "none") !== "none";
  if (clip !== undefined && isRefused(clip) && !hasNoEffect(clip) && !clipped) {
    const modes = inModes(longhandsOf(list));
    for (const { has, paints } of BOX_PAINT) {
      if (!modes.some(paints)) continue;
      refuse(
        list.filter((each) => sets(each, has)),
        [clip],
        "the box would show whole, unclipped. Draw the shape as an inline `<svg>` instead",
      );
    }
  }

  const styles = longhandsOf(list);
  if (typeof styles.color !== "string") return;
  const colors = list.filter((each) => sets(each, (longhand) => longhand === "color"));
  const causesIn = (needed: ReadonlySet<string>) =>
    list.filter(
      (each) => needed.has(asciiLowercase(each.property)) && isRefused(each) && !hasNoEffect(each),
    );
  const modes = inModes(styles);

  if (modes.some(({ color = "" }) => isTransparent(color))) {
    const causes = causesIn(GLYPH_PAINTERS);
    const shows = () =>
      before.every((under) => {
        const over = pick({ ...under, ...styles }, GLYPH_LONGHANDS);
        if (part) over["background-color"] = under["background-color"] ?? null;
        return inModes({ ...over, color: styles.color as string }).every(
          (mode) => !isTransparent(mode.color ?? "") || paintsGlyphs(mode),
        );
      });
    if (causes.length > 0 && !shows()) {
      refuse(
        colors,
        causes,
        "nothing would paint the text. Set them together, with `background-clip: text` for a " +
          "gradient text",
      );
      return;
    }
  }
  if (modes.every((mode) => isTransparent(mode.color ?? "") || paintsBackground(mode))) return;
  refuse(
    colors,
    causesIn(BACKGROUNDS),
    "the text could be unreadable on what is behind it. Set them together",
  );
}

/** Whether a declaration was refused, rather than a removal of what is not there. */
function isRefused({ value, longhands, diagnostics }: ReadDeclaration): boolean {
  return value !== null && diagnostics.length > 0 && Object.keys(longhands).length === 0;
}

function sets({ longhands }: ReadDeclaration, has: (longhand: string) => boolean): boolean {
  return Object.entries(longhands).some(([longhand, value]) => value !== null && has(longhand));
}

/** Refuses each of `declarations` for `causes`: none when there is no cause. */
function refuse(
  declarations: readonly ReadDeclaration[],
  causes: readonly ReadDeclaration[],
  why: string,
): void {
  if (causes.length === 0) return;
  const names = [...new Set(causes.map((cause) => `\`${cause.property}\``))];
  const because =
    names.length === 1
      ? `${names[0]} was refused: without it, ${why}.`
      : `${names.join(", ")} were refused: without them, ${why}.`;
  for (const declaration of declarations) {
    const { property, value } = declaration;
    declaration.longhands = {};
    declaration.diagnostics = [
      {
        property,
        value,
        reason: "depends-on-refused",
        message: `\`${property}: ${value}\`: not set, as ${because}`,
      },
    ];
  }
}

function pick(styles: Longhands, names: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(names.map((name) => [name, styles[name] ?? null]));
}

/** What a write sets once all its declarations are read, in order, removals included (`null`). */
export function longhandsOf(list: readonly ReadDeclaration[]): Record<string, string | null> {
  const styles: Record<string, string | null> = {};
  for (const { longhands } of list) Object.assign(styles, longhands);
  return styles;
}

/** Whether a refused declaration would have shown nothing: `clip-path: none`, `background: none`. */
function hasNoEffect({ value }: ReadDeclaration): boolean {
  const text = asciiLowercase(cssTrim((value ?? "").replace(/!\s*important\s*$/i, "")));
  return (
    text === "none" || /^0(?:px)?$/.test(text) || CSS_WIDE_KEYWORDS.has(text) || isTransparent(text)
  );
}

/** The parts of a value separated by commas at its top level, each without its whitespace. */
function layersOf(value: string): CssNode[][] {
  const ast = parseCssValue(value);
  const layers: CssNode[][] = [[]];
  for (const node of ast?.type === "Value" ? ast.children.toArray() : []) {
    if (node.type === "Operator" && node.value === ",") layers.push([]);
    else if (node.type !== "WhiteSpace") layers.at(-1)?.push(node);
  }
  return layers;
}

const isKeyword = (nodes: readonly CssNode[] | undefined, keyword: string) =>
  nodes?.length === 1 &&
  nodes[0]?.type === "Identifier" &&
  asciiLowercase(nodes[0].name) === keyword;

/** Whether each layer of a `background-image` paints: an image, not `none`. */
const imagesOf = (styles: Literals) =>
  layersOf(styles["background-image"] ?? "none").map((layer) => !isKeyword(layer, "none"));

/** Whether these styles paint a background. */
export function paintsBackground(styles: Literals): boolean {
  return (
    !isTransparent(styles["background-color"] ?? "transparent") || imagesOf(styles).some(Boolean)
  );
}

/**
 * Whether a text of a transparent color still shows: a shadow or a stroke of another color, or a
 * background clipped to it. Each image takes its own clip (the list repeats when it is shorter,
 * and what is past the last image is not used), and the color the last image's.
 */
function paintsGlyphs(styles: Literals): boolean {
  if (paintsShadow(styles["text-shadow"], true)) return true;
  // The text's own color is transparent here, wherever the stroke's names it.
  const stroke = (styles["-webkit-text-stroke-color"] ?? "currentcolor").replace(
    /\bcurrentcolor\b/gi,
    "transparent",
  );
  if (hasWidth(styles["-webkit-text-stroke-width"] ?? "0") && !isTransparent(stroke)) return true;
  const images = imagesOf(styles);
  const clips = layersOf(styles["background-clip"] ?? "border-box");
  const toText = (layer: number) => isKeyword(clips[layer % clips.length], "text");
  if (images.some((paints, layer) => paints && toText(layer))) return true;
  const color = styles["background-color"] ?? "transparent";
  return (
    asciiLowercase(color) !== "currentcolor" && !isTransparent(color) && toText(images.length - 1)
  );
}

/** Whether a width is surely not 0: a keyword (`thin`) or a length, not a `calc()`, which may be. */
function hasWidth(width: string): boolean {
  return /^[a-z]+$/i.test(width) || Number.parseFloat(width) > 0;
}

/** Whether a shadow paints: one of a color that is not transparent, `currentcolor` when it has none. */
function paintsShadow(value = "none", currentTransparent: boolean): boolean {
  return layersOf(value).some((layer) => {
    if (isKeyword(layer, "none")) return false;
    const color = layer.find(isColor);
    return color === undefined || isKeyword([color], "currentcolor")
      ? !currentTransparent
      : !isTransparentColor(color);
  });
}

/**
 * Whether a border side or the outline may paint: what the write does not say is taken to, since the
 * node may have it.
 */
function paintsLine(styles: Literals, line: string): boolean {
  const [width, style, color] = ["width", "style", "color"].map(
    (kind) => styles[`${line}-${kind}`],
  );
  if (width === undefined && style === undefined && color === undefined) return false;
  return (
    style !== "none" &&
    style !== "hidden" &&
    !/^0(?:[a-z]+)?$/.test(width ?? "") &&
    !isTransparent(color ?? "")
  );
}

const COLOR_FUNCTION = /^(?:rgba?|hsla?|oklch|oklab|color-mix)$/;

/** Whether a part of a shadow is its color: the rest is lengths and `inset`. */
function isColor(node: CssNode): boolean {
  if (node.type === "Identifier") return asciiLowercase(node.name) !== "inset";
  return (
    node.type === "Hash" ||
    (node.type === "Function" && COLOR_FUNCTION.test(asciiLowercase(node.name)))
  );
}

/** Whether a literal is a fully transparent color: `transparent`, `#0000`, `rgb(0 0 0 / 0%)`… */
function isTransparent(value: string): boolean {
  const [color, ...others] = layersOf(value).flat();
  return color !== undefined && others.length === 0 && isTransparentColor(color);
}

function isTransparentColor(color: CssNode): boolean {
  if (color.type === "Identifier") return asciiLowercase(color.name) === "transparent";
  if (color.type === "Hash") return /^(?:[\da-f]{3}0|[\da-f]{6}00)$/i.test(color.value);
  if (color.type !== "Function" || !COLOR_FUNCTION.test(asciiLowercase(color.name))) return false;
  const parts = color.children.toArray().filter((part) => part.type !== "WhiteSpace");
  if (asciiLowercase(color.name) === "color-mix") return isTransparentMix(parts);
  const slash = parts.findIndex((part) => part.type === "Operator" && part.value === "/");
  // The alpha is after a `/`, or the fourth value of the comma syntax.
  const alpha = slash === -1 ? parts[6] : parts[slash + 1];
  if (alpha?.type === "Identifier") return asciiLowercase(alpha.name) === "none";
  return (alpha?.type === "Number" || alpha?.type === "Percentage") && Number(alpha.value) <= 0;
}

/** Whether a mix takes some of a color of share `own`, beside one of share `other`. */
const taken = (own: number | undefined, other: number | undefined) =>
  (own ?? (other === undefined ? 50 : 100 - other)) > 0;

/** Whether a `color-mix()` is transparent: each color it takes some of is. `parts` are its arguments. */
function isTransparentMix(parts: readonly CssNode[]): boolean {
  const args: CssNode[][] = [[]];
  for (const part of parts) {
    if (part.type === "Operator" && part.value === ",") args.push([]);
    else args.at(-1)?.push(part);
  }
  // `in <space>`, then each color with the share of it written, if any.
  const [first, second] = args.slice(1).map((arg) => {
    const share = arg.find((part) => part.type === "Percentage");
    return {
      color: arg.find((part) => part.type !== "Percentage"),
      share: share?.type === "Percentage" ? Number(share.value) : undefined,
    };
  });
  if (first?.color === undefined || second?.color === undefined) return false;
  return (
    (!taken(first.share, second.share) || isTransparentColor(first.color)) &&
    (!taken(second.share, first.share) || isTransparentColor(second.color))
  );
}
