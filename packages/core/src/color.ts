import { splitTop } from "./css-parse.ts";

/**
 * Colors in sRGB with alpha, read from any color value `core` accepts (hexadecimal, `rgb()`,
 * `hsl()`, `oklch()`, `oklab()`, a CSS name, `transparent`, a `color-mix()` of them) and from what
 * Chrome computes of one (`color(srgb …)`). A color outside sRGB (an `oklch()` one) is clamped into
 * it. Pure; never throws. The color picker and `find_nodes` read colors here.
 */

/** Channels 0 to 255 (not rounded), alpha 0 to 1. */
export type Rgba = { r: number; g: number; b: number; a: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The sRGB color a value means, or `null` for what is no fixed color (`currentcolor`, a token). */
export function parseColor(text: string): Rgba | null {
  const color = parseWide(text.trim().toLowerCase());
  if (color === null) return null;
  const [r, g, b] = [color.r, color.g, color.b].map((c) => clamp(c, 0, 255)) as Channels;
  return { r, g, b, a: color.a };
}

/** `parseColor`, its channels left outside 0 to 255 for a color outside sRGB, as a mix needs them. */
function parseWide(value: string): Rgba | null {
  if (value === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (value.startsWith("#")) return parseHex(value.slice(1));
  if (Object.hasOwn(NAMED_COLORS, value)) return parseHex(NAMED_COLORS[value] as string);
  const call = /^([a-z-]+)\((.*)\)$/.exec(value);
  if (call === null) return null;
  const [, name, body] = call as unknown as [string, string, string];
  if (name === "color-mix") {
    const mixed = readMix(body);
    return mixed === null ? null : toRgba(mixed);
  }
  if (name === "color") return readComputedMix(body);
  const args = splitArgs(body);
  if (args === null) return null;
  switch (name) {
    case "rgb":
    case "rgba":
      return readRgb(args);
    case "hsl":
    case "hsla":
      return readHsl(args);
    case "oklch":
      return readOklch(args);
    case "oklab":
      return readOklab(args);
    default:
      return null;
  }
}

function parseHex(hex: string): Rgba | null {
  if (!/^[0-9a-f]+$/.test(hex)) return null;
  const pair = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
  const single = (i: number) => Number.parseInt(hex[i]!.repeat(2), 16);
  switch (hex.length) {
    case 3:
    case 4:
      return {
        r: single(0),
        g: single(1),
        b: single(2),
        a: hex.length === 4 ? single(3) / 255 : 1,
      };
    case 6:
    case 8:
      return { r: pair(0), g: pair(2), b: pair(4), a: hex.length === 8 ? pair(6) / 255 : 1 };
    default:
      return null;
  }
}

/** The arguments of a color function: three channels and an optional alpha. */
type Args = { channels: [string, string, string]; alpha: string | null };

/** Commas (`rgb(1, 2, 3, 0.5)`) or spaces with `/` before the alpha (`rgb(1 2 3 / 50%)`). */
function splitArgs(body: string): Args | null {
  const trimmed = body.trim();
  let parts: string[];
  let alpha: string | null = null;
  if (trimmed.includes(",")) {
    parts = trimmed.split(",").map((part) => part.trim());
    if (parts.length === 4) alpha = parts.pop() as string;
  } else {
    const [main, after, ...rest] = trimmed.split("/");
    if (rest.length > 0 || main === undefined) return null;
    parts = main.trim().split(/\s+/);
    if (after !== undefined) alpha = after.trim();
  }
  if (parts.length !== 3 || parts.some((part) => part === "")) return null;
  return { channels: parts as [string, string, string], alpha };
}

/** A number or a percentage of `full`; `none` is 0. */
/** A CSS number: a sign, digits with one decimal point at most, an exponent. */
const NUMBER = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?";
const AMOUNT = new RegExp(`^(${NUMBER})(%?)$`, "i");
const HUE = new RegExp(`^(${NUMBER})(deg|rad|grad|turn)?$`, "i");

function amount(text: string, full: number): number | null {
  if (text === "none") return 0;
  const match = AMOUNT.exec(text);
  if (match === null) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return null;
  return match[2] === "%" ? (number / 100) * full : number;
}

function hue(text: string): number | null {
  if (text === "none") return 0;
  const match = HUE.exec(text);
  if (match === null) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number)) return null;
  const unit = match[2]?.toLowerCase() ?? "deg";
  const degrees =
    unit === "rad"
      ? (number * 180) / Math.PI
      : unit === "grad"
        ? number * 0.9
        : unit === "turn"
          ? number * 360
          : number;
  return turn(degrees);
}

function readAlpha(text: string | null): number | null {
  if (text === null) return 1;
  const value = amount(text, 1);
  return value === null ? null : clamp(value, 0, 1);
}

function readRgb({ channels, alpha }: Args): Rgba | null {
  const [r = null, g = null, b = null] = channels.map((channel) => amount(channel, 255));
  const a = readAlpha(alpha);
  if (r === null || g === null || b === null || a === null) return null;
  return { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(b, 0, 255), a };
}

function readHsl({ channels, alpha }: Args): Rgba | null {
  const h = hue(channels[0]);
  const s = amount(channels[1], 100);
  const l = amount(channels[2], 100);
  const a = readAlpha(alpha);
  if (h === null || s === null || l === null || a === null) return null;
  return { ...hslToRgb(h, clamp(s, 0, 100) / 100, clamp(l, 0, 100) / 100), a };
}

function readOklch({ channels, alpha }: Args): Rgba | null {
  const l = amount(channels[0], 1);
  const c = amount(channels[1], 0.4);
  const h = hue(channels[2]);
  const a = readAlpha(alpha);
  if (l === null || c === null || h === null || a === null) return null;
  const radians = (h * Math.PI) / 180;
  return { ...oklabToRgb([l, c * Math.cos(radians), c * Math.sin(radians)]), a };
}

function readOklab({ channels, alpha }: Args): Rgba | null {
  const l = amount(channels[0], 1);
  const ca = amount(channels[1], 0.4);
  const cb = amount(channels[2], 0.4);
  const a = readAlpha(alpha);
  if (l === null || ca === null || cb === null || a === null) return null;
  return { ...oklabToRgb([l, ca, cb]), a };
}

type Channels = [number, number, number];

/** The sRGB transfer, and its inverse: odd functions, so a channel outside 0 to 1 comes back. */
const encode = (c: number) =>
  Math.abs(c) <= 0.0031308 ? 12.92 * c : Math.sign(c) * (1.055 * Math.abs(c) ** (1 / 2.4) - 0.055);
const decode = (c: number) =>
  Math.abs(c) <= 0.04045 ? c / 12.92 : Math.sign(c) * ((Math.abs(c) + 0.055) / 1.055) ** 2.4;

const fromLinear = (linear: Channels): Omit<Rgba, "a"> => {
  const [r, g, b] = linear.map((c) => 255 * encode(c)) as Channels;
  return { r, g, b };
};
const toLinear = ({ r, g, b }: Rgba) => [r, g, b].map((c) => decode(c / 255)) as Channels;

/** Björn Ottosson's Oklab to linear sRGB, then the sRGB transfer. */
function oklabToRgb([l, a, b]: Channels): Omit<Rgba, "a"> {
  const l1 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m1 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s1 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return fromLinear([
    4.0767416621 * l1 - 3.3077115913 * m1 + 0.2309699292 * s1,
    -1.2684380046 * l1 + 2.6097574011 * m1 - 0.3413193965 * s1,
    -0.0041960863 * l1 - 0.7034186147 * m1 + 1.707614701 * s1,
  ]);
}

function rgbToOklab(color: Rgba): Channels {
  const [r, g, b] = toLinear(color);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

// --- color-mix() --------------------------------------------------------------------------------

/**
 * A color in one of the spaces `color-mix()` mixes in (`MIX_SPACES` of `core`): its three
 * coordinates there and its alpha, `NaN` for a missing one (`none`, the hue of a gray converted
 * from another space), which takes the other color's in a mix.
 */
type Point = { space: SpaceName; at: Channels; a: number };
type SpaceName = keyof typeof SPACES;

/** Below this chroma, or saturation, a color is a gray but for the rounding of its conversion. */
const GRAY = 4e-6;

/** Each space: a color's coordinates in it and back, and what each coordinate means. */
const SPACES = {
  srgb: {
    means: ["red", "green", "blue"],
    of: ({ r, g, b }: Rgba): Channels => [r, g, b],
    back: ([r, g, b]: Channels) => ({ r, g, b }),
  },
  "srgb-linear": { means: ["red", "green", "blue"], of: toLinear, back: fromLinear },
  oklab: { means: ["lightness", "a", "b"], of: rgbToOklab, back: oklabToRgb },
  oklch: {
    means: ["lightness", "colorfulness", "hue"],
    of: (color: Rgba): Channels => {
      const [l, a, b] = rgbToOklab(color);
      const chroma = Math.hypot(a, b);
      return [l, chroma, chroma < GRAY ? Number.NaN : (Math.atan2(b, a) * 180) / Math.PI];
    },
    back: ([l, c, h]: Channels) => {
      const radians = (h * Math.PI) / 180;
      return oklabToRgb([l, c * Math.cos(radians), c * Math.sin(radians)]);
    },
  },
  hsl: {
    means: ["hue", "colorfulness", "lightness"],
    of: (color: Rgba): Channels => {
      const { h, s, l } = rgbToHsl(color);
      // Outside sRGB a saturation may come out negative: the same color, half a turn away.
      if (Math.abs(s) < GRAY) return [Number.NaN, 0, l];
      return s < 0 ? [(h + 180) % 360, -s, l] : [h, s, l];
    },
    back: ([h, s, l]: Channels) => hslToRgb(turn(h), s, l),
  },
} as const;

/** The space a color function writes in: a mix in that space takes its coordinates as written. */
const WRITTEN_IN: Readonly<Record<string, SpaceName>> = {
  rgb: "srgb",
  rgba: "srgb",
  hsl: "hsl",
  hsla: "hsl",
  oklab: "oklab",
  oklch: "oklch",
};

const orZero = (value: number) => (Number.isNaN(value) ? 0 : value);

/** The color of a point, a missing coordinate read as 0. */
function toRgba({ space, at, a }: Point): Rgba {
  return { ...SPACES[space].back(at.map(orZero) as Channels), a: orZero(a) };
}

/** `point` in `space`: as it is when it is there already, a missing coordinate kept missing. */
function inSpace(point: Point, space: SpaceName): Point {
  if (point.space === space) return point;
  const missing = new Set<string>(
    SPACES[point.space].means.filter((_, i) => Number.isNaN(point.at[i] as number)),
  );
  const at = SPACES[space]
    .of(toRgba(point))
    .map((value, i) => (missing.has(SPACES[space].means[i] as string) ? Number.NaN : value));
  return { space, at: at as Channels, a: point.a };
}

/** A color as a mix takes it: in the space it is written in. */
function readPoint(value: string, depth: number): Point | null {
  const [, name = "", body = ""] = /^([a-z-]+)\((.*)\)$/.exec(value) ?? [];
  // Before `parseWide`, which would read it too: twice at each level of nested mixes.
  if (name === "color-mix") return readMix(body, depth);
  const color = parseWide(value);
  if (color === null) return null;
  const space = Object.hasOwn(WRITTEN_IN, name) ? (WRITTEN_IN[name] as SpaceName) : "srgb";
  const args = space === "srgb" && name === "" ? null : splitArgs(body);
  const written = [...(args?.channels ?? [])];
  const at = coordinates(space, args, color).map((x, i) =>
    written[i] === "none" ? Number.NaN : x,
  ) as Channels;
  return { space, at, a: args?.alpha === "none" ? Number.NaN : color.a };
}

/** The coordinates written, for a gray to keep the hue written with it; else those of `color`. */
function coordinates(space: SpaceName, args: Args | null, color: Rgba): Channels {
  if (args === null || space === "srgb") return SPACES.srgb.of(color);
  const [x, y, z] = args.channels;
  if (space === "hsl") {
    const [s, l] = [y, z].map((text) => clamp(amount(text, 100) ?? 0, 0, 100) / 100);
    return [hue(x) ?? 0, s as number, l as number];
  }
  if (space === "oklch") return [amount(x, 1) ?? 0, amount(y, 0.4) ?? 0, hue(z) ?? 0];
  return [amount(x, 1) ?? 0, amount(y, 0.4) ?? 0, amount(z, 0.4) ?? 0];
}

/** How deep a mix may be in others, each of which reads it again: past it, no style is kept. */
const MAX_MIX_DEPTH = 256;

/** A color of a mix and its share, 0 to 1, when it is written: before or after the color. */
function readShare(text: string, depth: number): { color: Point; share: number | null } | null {
  const parts = splitTop(text, /\s/);
  const at = parts.findIndex((part) => part.endsWith("%"));
  const share = at === -1 ? null : amount(parts.splice(at, 1)[0] as string, 1);
  if (at !== -1 && (share === null || share < 0 || share > 1)) return null;
  const color = parts.length === 1 ? readPoint(parts[0] as string, depth) : null;
  return color === null ? null : { color, share };
}

/**
 * `in <space> [<method> hue]?, <color> <share>?, <color> <share>?`, as CSS Color 5 mixes: alpha
 * premultiplied, but for a hue, which goes the way its method says. `depth`: how many mixes it is in.
 */
function readMix(body: string, depth = 0): Point | null {
  if (depth >= MAX_MIX_DEPTH) return null;
  const [method = "", ...sides] = splitTop(body, /,/);
  const [, name = "", way] =
    /^in\s+([a-z-]+)(?:\s+(shorter|longer|increasing|decreasing)\s+hue)?$/.exec(method) ?? [];
  const [first, second] = sides.map((side) => readShare(side, depth + 1));
  if (!Object.hasOwn(SPACES, name) || sides.length !== 2 || !first || !second) return null;
  const space = name as SpaceName;
  const means: readonly string[] = SPACES[space].means;
  if (way !== undefined && !means.includes("hue")) return null;
  const p1 = first.share ?? (second.share === null ? 0.5 : 1 - second.share);
  const p2 = second.share ?? 1 - p1;
  const sum = p1 + p2;
  // Two shares of 0%: what they mix to is transparent.
  const t = sum === 0 ? 0.5 : p2 / sum;
  const [from, to] = [inSpace(first.color, space), inSpace(second.color, space)];
  const [a1, a2] = filled(from.a, to.a);
  // Neither has an alpha: it stays missing, and nothing is premultiplied.
  const opaque = Number.isNaN(a1);
  const [w1, w2] = opaque ? [1, 1] : [a1, a2];
  const alpha = w1 * (1 - t) + w2 * t;
  const at = from.at.map((value, i) => {
    const [x, y] = filled(value, to.at[i] as number);
    if (Number.isNaN(x)) return x;
    if (means[i] === "hue") return mixHue(x, y, t, way ?? "shorter");
    if (alpha === 0) return x * (1 - t) + y * t;
    return (x * w1 * (1 - t) + y * w2 * t) / alpha;
  });
  return { space, at: at as Channels, a: opaque ? Number.NaN : alpha * Math.min(1, sum) };
}

/** Two coordinates, a missing one taking the other's; both `NaN` when both are. */
const filled = (x: number, y: number): [number, number] => [
  Number.isNaN(x) ? y : x,
  Number.isNaN(y) ? x : y,
];

/** An angle in degrees, from 0 to 360. */
const turn = (angle: number) => ((angle % 360) + 360) % 360;

/**
 * The hue at `t` from `from` to `to`, in degrees, as CSS Color 4 fixes them up: between two
 * opposite hues the shorter and the longer ways are as long, and neither is turned.
 */
function mixHue(from: number, to: number, t: number, way: string): number {
  const start = turn(from);
  let step = turn(to) - start;
  if (way === "shorter") step += step > 180 ? -360 : step < -180 ? 360 : 0;
  // Two equal hues are a whole turn apart.
  if (way === "longer") step += step > 0 && step < 180 ? -360 : step > -180 && step <= 0 ? 360 : 0;
  if (way === "increasing" && step < 0) step += 360;
  if (way === "decreasing" && step > 0) step -= 360;
  return start + step * t;
}

/** `srgb r g b / a` or `srgb-linear r g b / a`: what Chrome computes of a mix in an sRGB space. */
function readComputedMix(body: string): Rgba | null {
  const [, name, rest] = /^(srgb|srgb-linear)\s+(.*)$/.exec(body.trim()) ?? [];
  const args = rest === undefined ? null : splitArgs(rest);
  if (args === null) return null;
  const a = readAlpha(args.alpha);
  const channels = args.channels.map((channel) => amount(channel, 1));
  if (a === null || channels.includes(null)) return null;
  const [r, g, b] = channels as Channels;
  return name === "srgb"
    ? { r: 255 * r, g: 255 * g, b: 255 * b, a }
    : { ...fromLinear([r, g, b]), a };
}

function hslToRgb(h: number, s: number, l: number): Omit<Rgba, "a"> {
  const k = (n: number) => (n + h / 30) % 12;
  const f = (n: number) =>
    l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return { r: 255 * f(0), g: 255 * f(8), b: 255 * f(4) };
}

/** Hue 0 to 360, saturation and lightness 0 to 1. */
export function rgbToHsl({ r, g, b }: Rgba): { h: number; s: number; l: number } {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  // Outside sRGB, a color can have a lightness of 0 or 1 and still not be a gray.
  const s = d === 0 || l === 0 || l === 1 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return { h: hueOf(rn, gn, bn, max, d), s, l };
}

function hueOf(r: number, g: number, b: number, max: number, d: number): number {
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

/**
 * A channel in 8 bits. The rounding errors of a conversion go first: they must not decide for a
 * channel halfway between two steps (10% of 255 is 25.5, or 25.499999999999908 from an `hsl()`).
 */
const inByte = (value: number) => Math.round(Number(clamp(value, 0, 255).toFixed(6)));

const hex2 = (byte: number) => byte.toString(16).padStart(2, "0");

type Bytes = [number, number, number, number];

/** `#rrggbb`, or `#rrggbbaa` when not opaque. */
export function formatHex(color: Rgba): string {
  const [r, g, b, alpha] = [color.r, color.g, color.b, color.a * 255].map(inByte) as Bytes;
  return `#${hex2(r)}${hex2(g)}${hex2(b)}${alpha === 255 ? "" : hex2(alpha)}`;
}

/** The CSS named colors, lowercase, as hexadecimal without `#`. */
export const NAMED_COLORS: Readonly<Record<string, string>> = {
  aliceblue: "f0f8ff",
  antiquewhite: "faebd7",
  aqua: "00ffff",
  aquamarine: "7fffd4",
  azure: "f0ffff",
  beige: "f5f5dc",
  bisque: "ffe4c4",
  black: "000000",
  blanchedalmond: "ffebcd",
  blue: "0000ff",
  blueviolet: "8a2be2",
  brown: "a52a2a",
  burlywood: "deb887",
  cadetblue: "5f9ea0",
  chartreuse: "7fff00",
  chocolate: "d2691e",
  coral: "ff7f50",
  cornflowerblue: "6495ed",
  cornsilk: "fff8dc",
  crimson: "dc143c",
  cyan: "00ffff",
  darkblue: "00008b",
  darkcyan: "008b8b",
  darkgoldenrod: "b8860b",
  darkgray: "a9a9a9",
  darkgreen: "006400",
  darkgrey: "a9a9a9",
  darkkhaki: "bdb76b",
  darkmagenta: "8b008b",
  darkolivegreen: "556b2f",
  darkorange: "ff8c00",
  darkorchid: "9932cc",
  darkred: "8b0000",
  darksalmon: "e9967a",
  darkseagreen: "8fbc8f",
  darkslateblue: "483d8b",
  darkslategray: "2f4f4f",
  darkslategrey: "2f4f4f",
  darkturquoise: "00ced1",
  darkviolet: "9400d3",
  deeppink: "ff1493",
  deepskyblue: "00bfff",
  dimgray: "696969",
  dimgrey: "696969",
  dodgerblue: "1e90ff",
  firebrick: "b22222",
  floralwhite: "fffaf0",
  forestgreen: "228b22",
  fuchsia: "ff00ff",
  gainsboro: "dcdcdc",
  ghostwhite: "f8f8ff",
  gold: "ffd700",
  goldenrod: "daa520",
  gray: "808080",
  green: "008000",
  greenyellow: "adff2f",
  grey: "808080",
  honeydew: "f0fff0",
  hotpink: "ff69b4",
  indianred: "cd5c5c",
  indigo: "4b0082",
  ivory: "fffff0",
  khaki: "f0e68c",
  lavender: "e6e6fa",
  lavenderblush: "fff0f5",
  lawngreen: "7cfc00",
  lemonchiffon: "fffacd",
  lightblue: "add8e6",
  lightcoral: "f08080",
  lightcyan: "e0ffff",
  lightgoldenrodyellow: "fafad2",
  lightgray: "d3d3d3",
  lightgreen: "90ee90",
  lightgrey: "d3d3d3",
  lightpink: "ffb6c1",
  lightsalmon: "ffa07a",
  lightseagreen: "20b2aa",
  lightskyblue: "87cefa",
  lightslategray: "778899",
  lightslategrey: "778899",
  lightsteelblue: "b0c4de",
  lightyellow: "ffffe0",
  lime: "00ff00",
  limegreen: "32cd32",
  linen: "faf0e6",
  magenta: "ff00ff",
  maroon: "800000",
  mediumaquamarine: "66cdaa",
  mediumblue: "0000cd",
  mediumorchid: "ba55d3",
  mediumpurple: "9370db",
  mediumseagreen: "3cb371",
  mediumslateblue: "7b68ee",
  mediumspringgreen: "00fa9a",
  mediumturquoise: "48d1cc",
  mediumvioletred: "c71585",
  midnightblue: "191970",
  mintcream: "f5fffa",
  mistyrose: "ffe4e1",
  moccasin: "ffe4b5",
  navajowhite: "ffdead",
  navy: "000080",
  oldlace: "fdf5e6",
  olive: "808000",
  olivedrab: "6b8e23",
  orange: "ffa500",
  orangered: "ff4500",
  orchid: "da70d6",
  palegoldenrod: "eee8aa",
  palegreen: "98fb98",
  paleturquoise: "afeeee",
  palevioletred: "db7093",
  papayawhip: "ffefd5",
  peachpuff: "ffdab9",
  peru: "cd853f",
  pink: "ffc0cb",
  plum: "dda0dd",
  powderblue: "b0e0e6",
  purple: "800080",
  rebeccapurple: "663399",
  red: "ff0000",
  rosybrown: "bc8f8f",
  royalblue: "4169e1",
  saddlebrown: "8b4513",
  salmon: "fa8072",
  sandybrown: "f4a460",
  seagreen: "2e8b57",
  seashell: "fff5ee",
  sienna: "a0522d",
  silver: "c0c0c0",
  skyblue: "87ceeb",
  slateblue: "6a5acd",
  slategray: "708090",
  slategrey: "708090",
  snow: "fffafa",
  springgreen: "00ff7f",
  steelblue: "4682b4",
  tan: "d2b48c",
  teal: "008080",
  thistle: "d8bfd8",
  tomato: "ff6347",
  turquoise: "40e0d0",
  violet: "ee82ee",
  wheat: "f5deb3",
  white: "ffffff",
  whitesmoke: "f5f5f5",
  yellow: "ffff00",
  yellowgreen: "9acd32",
};
