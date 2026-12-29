import { describe, expect, test } from "bun:test";
import { checkColors, readPalette } from "./check-colors.ts";

const PALETTE = `.od-a, .od-b {
  --od-ui-text: #111;
  @media (prefers-color-scheme: dark) { --od-ui-text: #eee; }
}
`;
const messages = (css: string) => checkColors(PALETTE + css).map(({ message }) => message);

describe("the colors of a stylesheet", () => {
  test("may be roles, inherited, see-through, or mixed from roles", () => {
    const css = `.od-x {
      color: var(--od-ui-text);
      border-color: currentcolor;
      outline: 2px solid transparent;
      background: color-mix(in srgb, var(--od-ui-text) 40%, transparent);
      content: "#fff red";
      font: 13px/1.4 system-ui, sans-serif;
    }
    /* #fff in a comment, as issue #167 */
    #fff:hover { color: inherit }`;
    expect(checkColors(PALETTE + css)).toEqual([]);
  });

  test.each([
    "color: #fff",
    "background: #FFFFFF00 url(x)",
    "border: 1px solid rgb(0 0 0 / 12%)",
    "box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3)",
    "color: hsl(0 0% 0%)",
    "color: oklch(0.5 0 0)",
    "color: light-dark(white, black)",
    "background: White",
    "background: linear-gradient(red, transparent)",
    "fill: color(display-p3 1 0 0)",
    "--od-mine: #123456",
  ])("are refused raw: %s", (declaration) => {
    expect(messages(`.od-x { ${declaration} }`)).not.toEqual([]);
    // Last in its block, with no semicolon, after a nested rule, in a media query.
    expect(messages(`.od-x { &:hover { top: 0 } ${declaration}; }`)).not.toEqual([]);
    expect(messages(`@media print { .od-x { ${declaration} } }`)).not.toEqual([]);
  });

  test("may be raw in a rule that says why, and there only", () => {
    const fixed = `.od-x {
      /* Fixed colors: the color space itself. */
      color: #fff;
    }`;
    expect(messages(fixed)).toEqual([]);
    expect(messages(`${fixed} .od-y { color: #fff }`)).toHaveLength(1);
    expect(messages(".od-x { /* Fixed colors: */ color: #fff }")).toHaveLength(1);
    expect(messages("/* Fixed colors: all. */ .od-x { color: #fff }")).toHaveLength(1);
  });

  test("are named by their line", () => {
    const css = `${PALETTE}.od-x {\n  top: 0;\n\n  color:\n    #fff;\n}`;
    expect(checkColors(css).map(({ line }) => line)).toEqual([8]);
  });

  test("have one palette, with both values of each role, and no other role", () => {
    expect(messages(".od-x { color: var(--od-ui-gone) }")).toEqual([
      "`--od-ui-gone` is no role of the palette.",
    ]);
    expect(messages(".od-x { --od-ui-text: #222 }")).toHaveLength(1);
    expect(checkColors(".od-a { --od-ui-text: #111 }")[0]?.message).toContain("no dark value");
    expect(
      checkColors("@media (prefers-color-scheme: dark) { .od-a { --od-ui-x: #111 } }"),
    ).not.toEqual([]);
  });
});

type Rgb = [number, number, number];

function rgb(hex: string): Rgb {
  const full = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (full === null) throw new Error(`${hex} is no opaque color of six digits.`);
  return full.slice(1).map((pair) => Number.parseInt(pair, 16)) as Rgb;
}

/** WCAG's relative luminance. */
function luminance(hex: string): number {
  const [red, green, blue] = rgb(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** WCAG's contrast ratio between two opaque colors. */
function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].toSorted((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

describe("the editor's palette", async () => {
  const palette = readPalette(
    await Bun.file(new URL("../packages/ui/src/renderer.css", import.meta.url)).text(),
  );

  /** A text, what it is written on, and WCAG AA's ratio for small text. */
  const TEXTS: [text: string, on: string[]][] = [
    ["text", ["canvas", "top", "sunken", "surface", "field", "segment", "surface-hover"]],
    ["text", ["control-hover", "control-strong", "accent-soft"]],
    ["text-secondary", ["canvas", "top", "sunken", "surface", "field", "accent-soft"]],
    ["text-secondary", ["surface-hover", "control-hover"]],
    ["text-muted", ["canvas", "top", "sunken", "surface", "surface-hover", "field"]],
    ["accent-text", ["top", "surface", "accent-soft"]],
    ["danger", ["danger-surface", "surface", "field", "sunken", "control-hover"]],
    ["notice", ["notice-surface"]],
    ["success", ["surface", "success-surface"]],
    // The buttons that are filled, the pins, and the labels of the HUD.
    ["on-accent", ["accent", "accent-hover", "danger-fill", "danger-fill-hover", "refused"]],
    ["on-accent", ["pin-detached"]],
    ["on-guide", ["guide"]],
  ];
  /** A line or an icon, what it is drawn on, and WCAG AA's ratio for what is no text. */
  const MARKS: [mark: string, on: string[]][] = [
    ["icon", ["canvas", "top", "surface", "surface-hover", "field", "control-hover"]],
    ["accent", ["canvas", "top", "surface"]],
    ["agent", ["canvas", "top", "surface", "accent-soft"]],
    ["guide", ["canvas"]],
    ["online", ["top", "surface", "control-hover"]],
  ];

  for (const side of ["light", "dark"] as const) {
    test(`is readable in the ${side} appearance`, () => {
      const low: string[] = [];
      for (const [pairs, least] of [
        [TEXTS, 4.5],
        [MARKS, 3],
      ] as const) {
        for (const [front, backs] of pairs) {
          for (const back of backs) {
            const ratio = contrast(palette[side].get(front)!, palette[side].get(back)!);
            const pair = `${front} on ${back}`;
            if (ratio < least) low.push(`${pair}: ${ratio.toFixed(2)}`);
          }
        }
      }
      expect(low).toEqual([]);
    });
  }

  test("tells the surfaces apart in the dark appearance as in the light one", () => {
    for (const { 0: a, 1: b } of [
      ["surface", "canvas"],
      ["surface", "surface-hover"],
      ["surface", "accent-soft"],
      ["surface", "field"],
      ["field", "control-hover"],
      ["surface", "border"],
    ] as const) {
      for (const side of ["light", "dark"] as const) {
        expect(contrast(palette[side].get(a)!, palette[side].get(b)!)).toBeGreaterThan(1.05);
      }
    }
  });
});
