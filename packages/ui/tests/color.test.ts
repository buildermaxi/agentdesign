import { describe, expect, test } from "bun:test";
import {
  formatHex,
  NAMED_COLORS,
  parseColor,
  type Rgba,
  validateDeclaration,
} from "@opendesign/core";
import { CSS_EXAMPLES, seededRandom } from "@opendesign/core/testing";
import { formatHsl, formatRgb, hsvToRgb, rgbToHsv, sameColor } from "../src/color.ts";

const near = (a: Rgba | null, b: Rgba) => {
  expect(a).not.toBeNull();
  expect(Math.abs(a!.r - b.r)).toBeLessThan(1);
  expect(Math.abs(a!.g - b.g)).toBeLessThan(1);
  expect(Math.abs(a!.b - b.b)).toBeLessThan(1);
  expect(Math.abs(a!.a - b.a)).toBeLessThan(0.01);
};

describe("parseColor", () => {
  test.each([
    ["#fff", { r: 255, g: 255, b: 255, a: 1 }],
    ["#3366FF", { r: 51, g: 102, b: 255, a: 1 }],
    ["#33669980", { r: 51, g: 102, b: 153, a: 128 / 255 }],
    ["#0008", { r: 0, g: 0, b: 0, a: 136 / 255 }],
    ["rgb(1, 2, 3)", { r: 1, g: 2, b: 3, a: 1 }],
    ["rgba(0,0,0,.5)", { r: 0, g: 0, b: 0, a: 0.5 }],
    ["rgb(0 0 0/50%)", { r: 0, g: 0, b: 0, a: 0.5 }],
    ["rgb(100% 0% 0%)", { r: 255, g: 0, b: 0, a: 1 }],
    ["hsl(120deg 100% 50%)", { r: 0, g: 255, b: 0, a: 1 }],
    ["hsla(240, 100%, 50%, 0.25)", { r: 0, g: 0, b: 255, a: 0.25 }],
    ["hsl(0.5turn 100% 50%)", { r: 0, g: 255, b: 255, a: 1 }],
    ["red", { r: 255, g: 0, b: 0, a: 1 }],
    ["RebeccaPurple", { r: 102, g: 51, b: 153, a: 1 }],
    ["transparent", { r: 0, g: 0, b: 0, a: 0 }],
    ["oklch(62.8% 0.2577 29.23)", { r: 255, g: 0, b: 0, a: 1 }],
    ["oklab(1 0 0)", { r: 255, g: 255, b: 255, a: 1 }],
  ] as const)("reads %s", (text, expected) => {
    near(parseColor(text), expected);
  });

  test.each(["currentcolor", "var(--brand)", "#12", "rgb(1 2)", "lab(50% 0 0)", "nope", ""])(
    "has no color for %p",
    (text) => {
      expect(parseColor(text)).toBeNull();
    },
  );

  test("reads every color example `core` accepts, and every named color", () => {
    for (const [, canonical] of CSS_EXAMPLES.color?.accepted ?? []) {
      if (canonical.includes("currentcolor")) continue;
      expect(parseColor(canonical)).not.toBeNull();
    }
    for (const name of Object.keys(NAMED_COLORS)) {
      expect(validateDeclaration("color", name).ok).toBe(true);
    }
  });
});

describe("parseColor of a `color-mix()` (#126)", () => {
  // Each with what Chrome 156 computes of it, read by the same function.
  test.each([
    ["color-mix(in srgb, red, blue)", "color(srgb 0.5 0 0.5)"],
    ["color-mix(in srgb, red 0%, blue 0%)", "color(srgb 0.5 0 0.5 / 0)"],
    ["color-mix(in srgb, 20% red, 20% blue)", "color(srgb 0.5 0 0.5 / 0.4)"],
    [
      "color-mix(in srgb-linear, red 33.3%, #3366ff)",
      "color(srgb-linear 0.355081 0.0886231 0.667)",
    ],
    [
      "color-mix(in oklab, #11182780 100%, black 100%)",
      "oklab(0.0702099 -0.000984028 -0.0105676 / 0.75098)",
    ],
    [
      "color-mix(in oklch shorter hue, #3366ff, transparent 20%)",
      "oklch(0.572573 0.233739 265.288 / 0.8)",
    ],
    [
      "color-mix(in oklch, color-mix(in srgb, red, blue) 30%, white)",
      "oklch(0.825913 0.0579092 328.37)",
    ],
    ["color-mix(in oklch, red, blue)", "oklch(0.539974 0.285457 326.643)"],
    ["color-mix(in oklch longer hue, red, blue)", "oklch(0.539974 0.285457 146.643)"],
    // A gray has no hue: it takes the other's, and the longer way is then a whole turn.
    ["color-mix(in oklch longer hue, white, blue)", "oklch(0.725987 0.15663 84.0509)"],
    ["color-mix(in hsl, red, white)", "color(srgb 0.875 0.625 0.625)"],
    ["color-mix(in hsl longer hue, red, white)", "color(srgb 0.625 0.875 0.875)"],
    [
      "color-mix(in hsl increasing hue, hsl(350 80% 50%), hsl(20 60% 40%))",
      "color(srgb 0.765 0.1875 0.135)",
    ],
    [
      "color-mix(in hsl decreasing hue, hsl(350 80% 50%), hsl(20 60% 40%))",
      "color(srgb 0.135 0.7125 0.765)",
    ],
    // A part outside sRGB is mixed as it is.
    ["color-mix(in srgb, oklch(0.7 0.3 150), white)", "color(srgb 0.273617 0.898421 0.458059)"],
    // Opposite hues: neither way is shorter, and the angles are not turned (review of #213).
    ["color-mix(in hsl, cyan, red)", "color(srgb 0.5 1 0)"],
    ["color-mix(in hsl, red, cyan)", "color(srgb 0.5 1 0)"],
    ["color-mix(in hsl longer hue, red, cyan)", "color(srgb 0.5 1 0)"],
    ["color-mix(in hsl longer hue, cyan, red)", "color(srgb 0.5 1 0)"],
    // A gray written in the space of the mix keeps the hue written with it.
    ["color-mix(in oklch, oklch(0.6 0.2 264), oklch(1 0 0))", "oklch(0.8 0.1 312)"],
    ["color-mix(in hsl, hsl(0 0% 50%), blue)", "color(srgb 0.75 0.25 0.75)"],
    // A channel written `none` takes the other color's, in another space too.
    ["color-mix(in srgb, rgb(none 255 0), red)", "color(srgb 1 0.5 0)"],
    ["color-mix(in hsl, oklch(0.6 0.2 none), blue)", "color(srgb 0.115368 0.115368 0.919221)"],
    // Outside sRGB, `hsl` gives a lightness of 0 or a negative saturation.
    ["color-mix(in hsl, color(srgb 0.5 -0.5 0), white)", "color(srgb 0.5 0.5 0.5)"],
    [
      "color-mix(in hsl increasing hue, oklch(0.05 0.2 150) 20%, hsl(0 0% 50%))",
      "color(srgb 1.30503 -0.505387 -0.198571)",
    ],
  ])("%s is %s", (mix, computed) => {
    near(parseColor(mix), parseColor(computed)!);
  });

  test.each([
    "color-mix(in srgb, currentcolor, red)",
    "color-mix(in srgb, var(--brand), red)",
    "color-mix(in lab, red, blue)",
    "color-mix(in srgb, red)",
    "color-mix(in srgb longer hue, red, blue)",
    "color-mix(in srgb, red 150%, blue)",
    "color-mix(in srgb, red -20%, blue)",
    "color-mix(red, blue)",
    "color(display-p3 1 0 0)",
  ])("has no color for %p", (text) => {
    expect(parseColor(text)).toBeNull();
  });
});

describe("parseColor's numbers", () => {
  test("a malformed number is no color; a sign or an exponent is one, as in CSS", () => {
    expect(parseColor("hsl(. 50% 50%)")).toBeNull();
    expect(parseColor("hsl(1.2.3deg 50% 50%)")).toBeNull();
    expect(parseColor("rgb(1..2 0 0)")).toBeNull();
    expect(parseColor("hsl(+120deg 100% 50%)")).toEqual(parseColor("hsl(120deg 100% 50%)"));
    expect(parseColor("rgb(1e2 0 0)")).toEqual(parseColor("rgb(100 0 0)"));
  });
});

describe("formats", () => {
  test("writes hex, rgb() and hsl(), each accepted by core and read back as the same color", () => {
    const rng = seededRandom(3);
    for (let i = 0; i < 500; i++) {
      const color = {
        r: Math.round(rng() * 255),
        g: Math.round(rng() * 255),
        b: Math.round(rng() * 255),
        a: rng() < 0.5 ? 1 : Math.round(rng() * 100) / 100,
      };
      for (const text of [formatHex(color), formatRgb(color)]) {
        expect(validateDeclaration("color", text).ok).toBe(true);
        near(parseColor(text), {
          ...color,
          a: text.startsWith("#") ? Math.round(color.a * 255) / 255 : color.a,
        });
      }
      const hsl = formatHsl(color);
      expect(validateDeclaration("color", hsl).ok).toBe(true);
      // Whole degrees and percents: within a few channel steps.
      const back = parseColor(hsl)!;
      expect(
        Math.abs(back.r - color.r) + Math.abs(back.g - color.g) + Math.abs(back.b - color.b),
      ).toBeLessThan(12);
    }
    expect(formatHex({ r: 255, g: 0, b: 0, a: 1 })).toBe("#ff0000");
    expect(formatHex({ r: 255, g: 0, b: 0, a: 0.5 })).toBe("#ff000080");
    expect(formatRgb({ r: 1, g: 2, b: 3, a: 0.5 })).toBe("rgb(1 2 3 / 0.5)");
    expect(formatHsl({ r: 0, g: 255, b: 0, a: 1 })).toBe("hsl(120deg 100% 50%)");
  });

  test("HSV and RGB convert both ways", () => {
    const rng = seededRandom(9);
    for (let i = 0; i < 500; i++) {
      const color = { r: rng() * 255, g: rng() * 255, b: rng() * 255, a: rng() };
      expect(sameColor(hsvToRgb(rgbToHsv(color)), color)).toBe(true);
    }
  });
});
