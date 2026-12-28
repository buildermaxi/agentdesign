import { type Rgba, rgbToHsl } from "@opendesign/core";

/**
 * Colors for the picker (#61), read by `core`'s `parseColor`: its own
 * space, and the notations it writes besides `core`'s `formatHex`. The picker is sRGB only. Pure;
 * never throws.
 */

/** Hue 0 to 360, saturation and value 0 to 1, alpha 0 to 1: the picker's own space. */
export type Hsva = { h: number; s: number; v: number; a: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number, digits = 0) => {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
};

export function rgbToHsv(color: Rgba): Hsva {
  const [r, g, b] = [color.r / 255, color.g / 255, color.b / 255];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  return { h: rgbToHsl(color).h, s: max === 0 ? 0 : d / max, v: max, a: color.a };
}

export function hsvToRgb({ h, s, v, a }: Hsva): Rgba {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return 255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)));
  };
  return { r: f(5), g: f(3), b: f(1), a };
}

/** `rgb(r g b)` or `rgb(r g b / a)`, whole channels. */
export function formatRgb(color: Rgba): string {
  const channels = [color.r, color.g, color.b].map((c) => Math.round(clamp(c, 0, 255))).join(" ");
  return color.a >= 1 ? `rgb(${channels})` : `rgb(${channels} / ${round(color.a, 2)})`;
}

/** `hsl(hdeg s% l%)` or with `/ a`. */
export function formatHsl(color: Rgba): string {
  const { h, s, l } = rgbToHsl(color);
  const body = `${round(h)}deg ${round(s * 100)}% ${round(l * 100)}%`;
  return color.a >= 1 ? `hsl(${body})` : `hsl(${body} / ${round(color.a, 2)})`;
}

/** Two colors that differ by less than a channel step. */
export function sameColor(a: Rgba, b: Rgba): boolean {
  return (
    Math.abs(a.r - b.r) < 0.5 &&
    Math.abs(a.g - b.g) < 0.5 &&
    Math.abs(a.b - b.b) < 0.5 &&
    Math.abs(a.a - b.a) < 1 / 510
  );
}
