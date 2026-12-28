// How far apart two engines may be, and what is over it (`main.ts`). Pure.

import { decodePng } from "@opendesign/mcp";

/**
 * What the headless Chromium may differ from the app by. Anything not named here must be the same:
 * boxes, computed styles, roles, names, lint findings, the size of an image. Kept in
 * `docs/server-migration.md` too.
 */
export const TOLERANCES = {
  /** Of a number, alone or in a computed style: the tools round to two decimals, CSS pixels mostly. */
  number: 0.02,
  /**
   * The share of an image's pixels, 0 to 1, with a channel more than `PIXEL_STEP` apart. Larger
   * above scale 1, where the two draw the edges of letters otherwise; the words take the same room.
   */
  pixels: { scale1: 0.001, above: 0.01 },
} as const;

/** A channel this far apart is another color to the eye, not rounding. */
export const PIXEL_STEP = 32;

/**
 * Computed values the newer Chrome writes otherwise for the same declaration: `flex-start` and
 * `flex-end` of `align-items` and the like come back as `flow-start` and `flow-end`.
 */
const asElectronWrites = (value: string) =>
  value.replaceAll(/\bflow-(start|end)\b/g, (_match, side: string) => `flex-${side}`);

/** A number of a text, signed or not, with a decimal part or not. */
const NUMBER = /-?\d+(?:\.\d+)?/g;

/**
 * Where `actual` is not `expected`, one line each. Numbers are within `TOLERANCES.number`, and so
 * are those in a computed style (`styles`); any other text, a name for instance, is the same to
 * the letter.
 */
export function differences(expected: unknown, actual: unknown, path = ""): string[] {
  const differ = () => [
    `${path || "the value"}: ${JSON.stringify(expected)} in Electron, ${JSON.stringify(actual)} headless`,
  ];
  if (typeof expected === "number" && typeof actual === "number") {
    return Math.abs(expected - actual) <= TOLERANCES.number + 1e-9 ? [] : differ();
  }
  if (typeof expected === "string" && typeof actual === "string") {
    const style = /(^|\.)styles\./.test(path);
    return expected === actual || (style && sameStyle(expected, asElectronWrites(actual)))
      ? []
      : differ();
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return differ();
    return expected.flatMap((each, i) => differences(each, actual[i], `${path}[${i}]`));
  }
  if (isRecord(expected) && isRecord(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    return [...keys].flatMap((key) =>
      differences(expected[key], actual[key], path === "" ? key : `${path}.${key}`),
    );
  }
  return Object.is(expected, actual) ? [] : differ();
}

/** `12.5px 3px` and `12.51px 3px`: the same words around numbers that are close. */
function sameStyle(expected: string, actual: string): boolean {
  const [words, others] = [expected.split(NUMBER), actual.split(NUMBER)];
  const [numbers, near] = [expected.match(NUMBER) ?? [], actual.match(NUMBER) ?? []];
  return (
    words.length === others.length &&
    words.every((word, i) => word === others[i]) &&
    numbers.every(
      (value, i) => Math.abs(Number(value) - Number(near[i])) <= TOLERANCES.number + 1e-9,
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** How two PNGs captured at `scale` differ, or `undefined` when they are close enough. */
export function compareImages(
  expected: Uint8Array,
  actual: Uint8Array,
  scale: number,
): string | undefined {
  const [a, b] = [decodePng(expected), decodePng(actual)];
  if (a === undefined || b === undefined) return "not a PNG";
  if (a.width !== b.width || a.height !== b.height) {
    return `${a.width}×${a.height} in Electron, ${b.width}×${b.height} headless`;
  }
  let apart = 0;
  for (let at = 0; at < a.data.length; at += 4) {
    for (let channel = at; channel < at + 4; channel++) {
      if (Math.abs((a.data[channel] as number) - (b.data[channel] as number)) > PIXEL_STEP) {
        apart++;
        break;
      }
    }
  }
  const share = apart / (a.width * a.height);
  const most = scale > 1 ? TOLERANCES.pixels.above : TOLERANCES.pixels.scale1;
  if (share <= most) return undefined;
  return `${(share * 100).toFixed(2)}% of the pixels differ, over ${most * 100}%`;
}
