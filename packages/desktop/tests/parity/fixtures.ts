// The designs both engines render (`main.ts`): one artboard each, written as an agent writes them.
// Each holds what could make two builds of Chrome differ, and what a headless one is most likely to
// get wrong: scrollbars, font metrics, the fallback of a font that is not there.

import { SVG_ICONS } from "@opendesign/core/testing";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Fixture = {
  name: string;
  width: number;
  height: number;
  html: string;
  /** Node, by name, and the part of it captured as `region`. */
  region?: { node: string; x: number; y: number; width: number; height: number };
  /** The reasons of the diagnostics its import gives. Default: none. */
  diagnostics?: readonly string[];
  /** Rules `lint` finds something for. */
  findings?: readonly string[];
};

/** The family in the font cache of the run, one regular face. */
export const CACHED_FAMILY = "Redacted";
/** A family no computer has. */
const MISSING_FAMILY = "Opendesign Missing Sans";
/** The name of an image large enough to be late, made by the run. */
export const LARGE_IMAGE = "large";
/** An image the library does not hold. */
const MISSING_IMAGE = `asset://${"0f".repeat(32)}`;

const box = (name: string, style: string, inside = "") =>
  `<div data-od-name="${name}" style="${style}">${inside}</div>`;

/** `images`: the references of the library's images, by file name. `screens`: the reference screens. */
export function parityFixtures(
  images: Readonly<Record<string, string>>,
  screens: string,
): Fixture[] {
  const image = (file: string) => {
    const src = images[file];
    if (src === undefined) throw new Error(`No image ${file}.`);
    return src;
  };
  const row = "display: flex; flex-wrap: wrap; gap: 12px; padding: 12px";
  return [
    ...readdirSync(screens)
      .filter((file) => file.endsWith(".html"))
      .toSorted()
      .map((file) => ({
        name: `screen ${file.slice(0, -".html".length)}`,
        width: 1280,
        height: 900,
        html: readFileSync(join(screens, file), "utf8"),
      })),
    {
      name: "clipping",
      findings: ["outside-artboard"],
      width: 400,
      height: 420,
      html:
        // Starts left of and above the artboard: its capture shifts the page.
        box(
          "Overhang",
          "position: absolute; left: -40px; top: -30px; width: 120px; height: 80px; background-color: #ff0000",
        ) +
        box(
          "Turned",
          "position: absolute; left: 200px; top: 40px; width: 120px; height: 60px; rotate: 20deg; background-color: #0000ff",
        ) +
        box(
          "Rounded",
          "position: absolute; left: 20px; top: 120px; width: 120px; height: 80px; border-radius: 24px; overflow: hidden",
          box("Inside", "width: 200px; height: 200px; background-color: #00aa55"),
        ) +
        box(
          "Cut",
          "position: absolute; left: 180px; top: 140px; width: 100px; height: 100px; clip-path: circle(40%); background-color: #aa00aa",
        ) +
        // A scrollbar takes room where the browser shows one.
        box(
          "Scroll",
          "position: absolute; left: 20px; top: 260px; width: 150px; height: 100px; overflow: scroll",
          box("Tall", "width: 100%; height: 300px; background-color: #ddeeff"),
        ) +
        box(
          "Auto",
          "position: absolute; left: 200px; top: 260px; width: 150px; height: 100px; overflow: auto",
          box("Wide", "width: 100%; height: 300px; background-color: #ffeedd"),
        ),
      region: { node: "Rounded", x: -10, y: 40, width: 80, height: 60 },
    },
    {
      name: "svg",
      width: 320,
      height: 200,
      html: `<div data-od-name="Icons" style="${row}; color: #3366ff">${[
        SVG_ICONS.stroke,
        SVG_ICONS.fill,
        SVG_ICONS.gradient,
        SVG_ICONS.sameId,
        SVG_ICONS.clip,
        SVG_ICONS.title,
        `<svg data-od-name="Blurred" width="60" height="60" viewBox="0 0 60 60"><defs><filter id="b">` +
          `<feGaussianBlur stdDeviation="4"/></filter></defs>` +
          `<rect x="15" y="15" width="30" height="30" fill="#ff8800" filter="url(#b)"/></svg>`,
      ].join("")}</div>`,
    },
    {
      name: "svg text",
      diagnostics: ["missing-font"],
      findings: ["missing-font"],
      width: 360,
      height: 300,
      html: `<div data-od-name="Lettering" style="${row}">${[
        SVG_ICONS.text,
        `<svg width="300" height="50"><text x="150" y="25" text-anchor="middle" dominant-baseline="central" ` +
          `font-family="${CACHED_FAMILY}, serif" font-size="32">Cached <tspan font-style="italic">font</tspan></text></svg>`,
        `<svg width="300" height="50"><text y="30" font-family="'${MISSING_FAMILY}', monospace" font-size="20" ` +
          `letter-spacing="2" font-weight="700">Missing</text></svg>`,
        `<svg width="300" height="50"><defs><clipPath id="c"><text y="40" font-family="${CACHED_FAMILY}" ` +
          `font-size="40">Clip</text></clipPath></defs><rect width="300" height="50" fill="#aa00aa" clip-path="url(#c)"/></svg>`,
      ].join("")}</div>`,
    },
    {
      name: "backgrounds",
      findings: ["missing-image"],
      width: 480,
      height: 520,
      html:
        `<div data-od-name="Paints" style="${row}">` +
        box(
          "Linear",
          "width: 120px; height: 80px; background-image: linear-gradient(135deg, #ff0080, #7928ca)",
        ) +
        box(
          "Radial",
          "width: 120px; height: 80px; background-image: radial-gradient(circle at 30% 30%, #ffffff, #0070f3)",
        ) +
        box(
          "Cover",
          `width: 120px; height: 80px; background-image: url(${image("photo.png")}); background-size: cover; background-position: center`,
        ) +
        box(
          "Large",
          `width: 120px; height: 80px; background-image: url(${image(LARGE_IMAGE)}); background-size: 100% 100%`,
        ) +
        box(
          "Repeated",
          `width: 120px; height: 80px; background-image: url(${image("image.png")}); background-size: 20px 20px`,
        ) +
        box(
          "Shadow",
          "width: 100px; height: 60px; margin: 10px; border-radius: 12px; background-color: #ffffff; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3)",
        ) +
        box(
          "Behind missing",
          `width: 120px; height: 80px; background-color: #eeeeee; background-image: url(${MISSING_IMAGE})`,
        ) +
        `</div>` +
        `<div data-od-name="Images" style="${row}">` +
        ["image.jpg", "image.webp", "image.avif", "image.gif", "image-alpha.webp"]
          .map(
            (file) =>
              `<img data-od-name="${file}" src="${image(file)}" style="width: 72px; height: 72px; object-fit: cover">`,
          )
          .join("") +
        `<img data-od-name="Missing" src="${MISSING_IMAGE}" style="width: 72px; height: 72px">` +
        `</div>`,
    },
    {
      name: "fonts",
      diagnostics: ["missing-font"],
      findings: ["missing-font"],
      width: 520,
      height: 640,
      html: `<div data-od-name="Texts" style="display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 16px; font-size: 20px">${[
        ["Cached", `'${CACHED_FAMILY}', serif`, "Downloaded font"],
        ["Missing", `'${MISSING_FAMILY}', serif`, "A font that is not there"],
        ["Missing alone", `'${MISSING_FAMILY}'`, "With no fallback named"],
        ["Sans", "sans-serif", "Sphinx of black quartz, judge my vow"],
        ["Mono", "monospace", "const answer = 42;"],
        ["System", "system-ui", "The quick brown fox, 0123456789"],
      ]
        .map(
          ([name, family, text]) =>
            `<p data-od-name="${name}" style="margin: 0; font-family: ${family}">${text}</p>`,
        )
        .join(
          "",
        )}<p data-od-name="Small" style="margin: 0; width: 260px; font-family: sans-serif; font-size: 13px; line-height: 1.5">A paragraph of small text that wraps over several lines, <b>bold in places</b> and <i>slanted in others</i>, where a width a little off moves a word to the next line.</p><p data-od-name="Spaced" style="margin: 0; font-family: sans-serif; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase">Section label</p></div>`,
    },
    {
      name: "modes",
      width: 300,
      height: 160,
      html:
        `<div data-od-name="Themed" style="padding: 16px; background-color: var(--surface); color: var(--ink)">` +
        `<h2 data-od-name="Heading" style="margin: 0; font-size: 20px">Balance</h2>` +
        `<p data-od-name="Muted" style="margin: 0; color: var(--muted)">Hard to read in one mode</p></div>`,
    },
    {
      name: "structure",
      findings: ["contrast", "tap-target"],
      width: 390,
      height: 600,
      html:
        `<main data-od-name="Main"><nav data-od-name="Nav"><a>Home</a><a>Wallet</a></nav>` +
        `<h1 data-od-name="Title">Account</h1><section data-od-name="Section"><h2>Recent</h2>` +
        `<ul data-od-name="List"><li>Coffee</li><li>Rent <strong>due</strong></li></ul></section>` +
        `<div data-od-name="Form"><label>Amount</label><button data-od-name="Send" style="width: 20px; height: 18px">${SVG_ICONS.title}</button></div>` +
        `<p data-od-name="Gone" data-od-hidden="true">Hidden</p>` +
        `<p data-od-name="Faint" style="color: #dddddd">Faint</p></main>`,
    },
  ];
}

/** The tokens of the `modes` fixture: their values in each mode, the first given first. */
export const PARITY_MODES = ["light", "dark", "brand"] as const;
export const PARITY_TOKENS: Record<string, readonly [string, string, string]> = {
  "--surface": ["#ffffff", "#0b1020", "#ffe08a"],
  "--ink": ["#111827", "#f9fafb", "#3b1d00"],
  "--muted": ["#6b7280", "#374151", "#7a4b00"],
};

/** The fixtures of a run: all of them, or the one named `only`. None would compare nothing, and pass. */
export function chosenFixtures(fixtures: readonly Fixture[], only: string | undefined): Fixture[] {
  const chosen = fixtures.filter(({ name }) => only === undefined || name === only);
  if (chosen.length === 0) {
    throw new Error(only === undefined ? "There is no fixture." : `No fixture is named ${only}.`);
  }
  return chosen;
}
