/**
 * Colors as Chrome computes them, for the `contrast` rule of `lint`: reading a computed value,
 * painting one color over another, and the WCAG contrast ratio. Pure: no DOM.
 */

/** A color in sRGB, each channel from 0 to 1 (gamma-encoded, as CSS writes it), with its alpha. */
export type Rgba = { r: number; g: number; b: number; a: number };

export const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 };
export const TRANSPARENT: Rgba = { r: 0, g: 0, b: 0, a: 0 };

const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));

/** A number, or a percentage of `percent`; `none` is 0. `undefined` when it is neither. */
function component(text: string | undefined, percent: number): number | undefined {
  if (text === undefined) return undefined;
  if (text === "none") return 0;
  const match = /^(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)$/i.exec(text);
  if (match === null) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  return match[2] === "%" ? (value / 100) * percent : value;
}

/** The arguments of `name(…)`, split on commas, spaces and the `/` before alpha. */
function argumentsOf(value: string, names: readonly string[]): string[] | undefined {
  const match = /^([a-z]+)\((.*)\)$/i.exec(value.trim());
  if (match === null || !names.includes((match[1] as string).toLowerCase())) return undefined;
  const body = (match[2] as string).replaceAll("/", " / ");
  return body.split(/[\s,]+/).filter((part) => part !== "");
}

/** Splits `[x, y, z, "/", alpha]` (or `[x, y, z, alpha]`, legacy) into channels and alpha. */
function channels(parts: string[]): { values: string[]; alpha: number } | undefined {
  const slash = parts.indexOf("/");
  const values = slash === -1 ? parts.slice(0, 3) : parts.slice(0, slash);
  const rest = slash === -1 ? parts.slice(3) : parts.slice(slash + 1);
  if (values.length !== 3 || rest.length > 1) return undefined;
  const alpha = rest.length === 0 ? 1 : component(rest[0], 1);
  return alpha === undefined ? undefined : { values, alpha: clamp(alpha) };
}

/** sRGB gamma encoding of a linear channel. */
function encode(value: number): number {
  const c = clamp(value);
  return c <= 0.003_130_8 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

/** Oklab to sRGB (Björn Ottosson's matrices), clipped to the sRGB gamut. */
function fromOklab(l: number, a: number, b: number, alpha: number): Rgba {
  const lc = (l + 0.396_337_777_4 * a + 0.215_803_757_3 * b) ** 3;
  const mc = (l - 0.105_561_345_8 * a - 0.063_854_172_8 * b) ** 3;
  const sc = (l - 0.089_484_177_5 * a - 1.291_485_548 * b) ** 3;
  return {
    r: encode(4.076_741_662_1 * lc - 3.307_711_591_3 * mc + 0.230_969_929_2 * sc),
    g: encode(-1.268_438_004_6 * lc + 2.609_757_401_1 * mc - 0.341_319_396_5 * sc),
    b: encode(-0.004_196_086_3 * lc - 0.703_418_614_7 * mc + 1.707_614_701 * sc),
    a: alpha,
  };
}

/**
 * A computed color value of Chrome: `rgb()` / `rgba()` (what every sRGB color computes to, names,
 * hexadecimal and `hsl()` included), `oklch()` or `oklab()`, or what a `color-mix()` in an sRGB
 * space computes to (`color(srgb …)`, `color(srgb-linear …)`), clipped to the sRGB gamut.
 * `undefined` for anything else: the rule that asked cannot decide.
 */
export function parseComputedColor(value: string): Rgba | undefined {
  const text = value.trim().toLowerCase();
  if (text === "transparent") return TRANSPARENT;
  const rgb = argumentsOf(text, ["rgb", "rgba"]);
  if (rgb !== undefined) {
    const read = channels(rgb);
    if (read === undefined) return undefined;
    const [r, g, b] = read.values.map((part) => component(part, 255));
    if (r === undefined || g === undefined || b === undefined) return undefined;
    return { r: clamp(r / 255), g: clamp(g / 255), b: clamp(b / 255), a: read.alpha };
  }
  const [space, ...mixed] = argumentsOf(text, ["color"]) ?? [];
  if (space === "srgb" || space === "srgb-linear") {
    const read = channels(mixed);
    if (read === undefined) return undefined;
    const [r, g, b] = read.values.map((part) => component(part, 1));
    if (r === undefined || g === undefined || b === undefined) return undefined;
    const shown = space === "srgb" ? (channel: number) => clamp(channel) : encode;
    return { r: shown(r), g: shown(g), b: shown(b), a: read.alpha };
  }
  const oklch = argumentsOf(text, ["oklch"]);
  if (oklch !== undefined) {
    const read = channels(oklch);
    if (read === undefined) return undefined;
    const l = component(read.values[0], 1);
    const c = component(read.values[1], 0.4);
    const h = component(read.values[2]?.replace(/deg$/, ""), 1);
    if (l === undefined || c === undefined || h === undefined) return undefined;
    const radians = (h * Math.PI) / 180;
    return fromOklab(l, c * Math.cos(radians), c * Math.sin(radians), read.alpha);
  }
  const oklab = argumentsOf(text, ["oklab"]);
  if (oklab !== undefined) {
    const read = channels(oklab);
    if (read === undefined) return undefined;
    const l = component(read.values[0], 1);
    const a = component(read.values[1], 0.4);
    const b = component(read.values[2], 0.4);
    if (l === undefined || a === undefined || b === undefined) return undefined;
    return fromOklab(l, a, b, read.alpha);
  }
  return undefined;
}

/** `top` painted over `bottom` (source-over), as a browser composites them. */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top.a + bottom.a * (1 - top.a);
  if (a === 0) return TRANSPARENT;
  const mix = (t: number, b: number) => (t * top.a + b * bottom.a * (1 - top.a)) / a;
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a };
}

/** Two colors a screen shows alike: each channel and the alpha within half a step of 255. */
export function sameColor(one: Rgba, other: Rgba): boolean {
  return (["r", "g", "b", "a"] as const).every(
    (channel) => Math.abs(one[channel] - other[channel]) <= 0.5 / 255,
  );
}

/** `color` with its alpha multiplied by `opacity`. */
export function fade(color: Rgba, opacity: number): Rgba {
  return { ...color, a: color.a * clamp(opacity) };
}

/** sRGB gamma decoding of a channel, as WCAG 2 writes it. */
function linear(c: number): number {
  return c <= 0.040_45 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2's relative luminance of an opaque color. */
export function relativeLuminance({ r, g, b }: Rgba): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG 2's contrast ratio of two opaque colors: from 1 to 21. */
export function contrastRatio(first: Rgba, second: Rgba): number {
  const [light, dark] = [relativeLuminance(first), relativeLuminance(second)].toSorted(
    (x, y) => y - x,
  ) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** One channel as two hexadecimal digits. */
function hex(c: number): string {
  return Math.round(clamp(c) * 255)
    .toString(16)
    .padStart(2, "0");
}

/** `#rrggbb`, for messages; the alpha is left out. */
export function toHex({ r, g, b }: Rgba): string {
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}
