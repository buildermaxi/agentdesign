import { describe, expect, test } from "bun:test";
import {
  importHtml,
  normalizeDeclarations,
  parseInlineStyle,
  type StyleDiagnostic,
  type Styles,
  type Tokens,
} from "../src/index.ts";
import { TRANSFORM_EXAMPLES } from "../src/testing.ts";
import { growthRatio, workspace } from "./helpers.ts";

/** What a write must never leave: part of a set of declarations that only make sense together (#123). */

const TOKENS: Tokens = {
  modes: ["light", "dark"],
  items: {
    "--brand": { type: "color", values: { light: "#123456", dark: "#654321" } },
    "--ghost": { type: "color", values: { light: "#12345600", dark: "#123456" } },
    "--ink": { type: "color", values: { light: "#000", dark: "transparent" } },
    "--glow": { type: "shadow", values: { light: "none", dark: "0 0 4px red" } },
    "--x": { type: "dimension", values: { light: "4px", dark: "8px" } },
  },
};

const read = (style: string, tokens: Tokens = TOKENS) => {
  const { styles, diagnostics } = parseInlineStyle(style, tokens);
  return { styles, reasons: diagnostics.map(({ property, reason }) => [property, reason]) };
};
const DEPENDS = "depends-on-refused";

/** Whether `color` goes with the stroke refused before it: it is transparent. */
const goes = (color: string) =>
  !Object.hasOwn(read(`-webkit-text-stroke: 1pt red; color: ${color}`).styles, "color");

describe("a color left without what paints its text", () => {
  test("`color: transparent` goes with a refused text stroke", () => {
    expect(read("-webkit-text-stroke: 2pt #000; color: transparent; font-size: 40px")).toEqual({
      styles: { "font-size": "40px" },
      reasons: [
        ["-webkit-text-stroke", "unsupported-unit"],
        ["color", DEPENDS],
      ],
    });
  });

  test.each([
    "-webkit-background-clip: words; background-image: linear-gradient(red, blue)",
    "background: linear-gradient(red, blue) fixed; background-clip: text",
    "-webkit-text-fill-color: red",
    "text-shadow: 0 0 1vw red",
    "background-clip: text !important; background-image: linear-gradient(red, blue)",
  ])("`color: transparent` goes with `%s`", (style) => {
    for (const color of ["transparent", "#0000", "rgb(0 0 0 / 0%)", "hsla(0, 0%, 0%, 0)"]) {
      for (const whole of [`${style}; color: ${color}`, `color: ${color}; ${style}`]) {
        const { styles, reasons } = read(whole);
        expect(styles).not.toHaveProperty("color");
        expect(reasons).toContainEqual(["color", DEPENDS]);
      }
    }
  });

  test("the diagnostics stay in reading order, and name the cause", () => {
    const { diagnostics } = parseInlineStyle(
      "color: transparent; width: 1vw; -webkit-text-stroke: 1pt red",
    );
    expect(diagnostics.map(({ property }) => property)).toEqual([
      "color",
      "width",
      "-webkit-text-stroke",
    ]);
    expect(diagnostics[0]).toMatchObject({ value: "transparent", reason: DEPENDS });
    expect(diagnostics[0]?.message).toContain("`-webkit-text-stroke`");
  });

  test("it stays when something accepted paints the glyphs", () => {
    const gradient = "background-image: linear-gradient(red, blue)";
    for (const style of [
      // The usual pair, then each alone.
      `${gradient}; -webkit-background-clip: text; background-clip: text; color: transparent`,
      `${gradient}; -webkit-background-clip: text; -webkit-text-fill-color: transparent; color: transparent`,
      `${gradient}; background-clip: text; -webkit-text-fill-color: transparent; color: transparent`,
      "-webkit-text-stroke: 1pt red; text-shadow: 0 0 2px red; color: transparent",
    ]) {
      const { styles, reasons } = read(style);
      expect(styles.color).toBe("transparent");
      expect(reasons).not.toContainEqual(["color", DEPENDS]);
    }
  });

  test("it stays with a stroke that paints the glyphs, whatever else was refused (#126)", () => {
    const refused = "text-shadow: 0 0 1vw red; color: transparent";
    for (const stroke of ["2px #000", "thin var(--brand)", "1px color-mix(in srgb, red, #0000)"]) {
      expect(read(`-webkit-text-stroke: ${stroke}; ${refused}`).styles.color).toBe("transparent");
    }
    // No width, the text's own color, or a transparent one: nothing shows.
    for (const stroke of [
      "red",
      "0 red",
      "2px",
      "2px currentColor",
      "2px #0000",
      "0.0px red",
      "0e3px red",
      "calc(0px) red",
      "1px color-mix(in srgb, currentColor, transparent)",
    ]) {
      const { styles, reasons } = read(`-webkit-text-stroke: ${stroke}; ${refused}`);
      expect(styles).not.toHaveProperty("color");
      expect(reasons).toContainEqual(["color", DEPENDS]);
    }
  });

  test("a mix is transparent when every color it takes some of is (#126)", () => {
    for (const color of [
      "color-mix(in srgb, transparent, #0000)",
      "color-mix(in srgb, red 0%, transparent)",
      "color-mix(in srgb, transparent 100%, red)",
      "color-mix(in oklab, color-mix(in srgb, transparent, transparent), var(--none, #0000))",
    ]) {
      expect(goes(color)).toBe(true);
    }
    for (const color of [
      "color-mix(in srgb, red, transparent)",
      "color-mix(in srgb, red 1%, transparent)",
      "color-mix(in srgb, transparent 99%, red)",
    ]) {
      expect(goes(color)).toBe(false);
    }
  });

  test("it stays when nothing it depends on was refused", () => {
    expect(read("color: transparent; width: 1vw").styles).toEqual({ color: "transparent" });
    expect(read("color: transparent; -webkit-text-fill-color: transparent").styles).toEqual({
      color: "transparent",
    });
  });

  test("a token transparent in one mode counts", () => {
    expect(read("-webkit-text-stroke: 1pt red; color: var(--ghost)").styles).toEqual({});
    expect(read("-webkit-text-stroke: 1pt red; color: var(--brand)").styles).toEqual({
      color: "var(--brand)",
    });
  });
});

describe("what paints a transparent text, as Chrome would", () => {
  const STROKE = "-webkit-text-stroke: 1pt red; color: transparent";
  const GRADIENT = "linear-gradient(red, blue)";

  test.each([
    // No color of its own: `currentcolor`, transparent here.
    "text-shadow: 0 0 2px",
    "text-shadow: 0 0 2px transparent, 1px 1px #f000",
    "text-shadow: 0 0 2px currentColor",
    "text-shadow: none",
    // Nothing in light mode.
    "text-shadow: var(--glow)",
    // Only as many clips as there are images count, and the color takes the last one's.
    `background-image: ${GRADIENT}; background-clip: border-box, text`,
    `background-image: none, ${GRADIENT}; background-clip: text, border-box`,
    `background-image: none, none; background-clip: text`,
    "background-color: red; background-image: none, none; background-clip: text, border-box",
    "background-color: currentColor; background-clip: text",
    "background-color: var(--ink); background-clip: text",
  ])("not `%s`", (style) => {
    const { styles, reasons } = read(`${style}; ${STROKE}`);
    expect(styles).not.toHaveProperty("color");
    expect(reasons).toContainEqual(["color", DEPENDS]);
  });

  test.each([
    "text-shadow: 0 0 2px transparent, 1px 1px red",
    "text-shadow: 0 0 2px hsl(0 100% 50%)",
    `background-image: ${GRADIENT}, none; background-clip: text, border-box`,
    `background-image: ${GRADIENT}, ${GRADIENT}, ${GRADIENT}; background-clip: border-box, text`,
    "background-color: red; background-clip: text",
    "background-color: red; background-image: none, none; background-clip: border-box, text",
  ])("`%s`", (style) => {
    expect(read(`${style}; ${STROKE}`).styles.color).toBe("transparent");
  });

  test("only in the modes where the color is transparent", () => {
    // `--ghost` is transparent in light mode, where `--ink` is black; opaque in dark mode.
    const style = "-webkit-text-stroke: 1pt red; color: var(--ghost); background-clip: text";
    expect(read(`${style}; background-color: var(--ink)`).styles.color).toBe("var(--ghost)");
    expect(read(`${style}; background-color: var(--ghost)`).styles).not.toHaveProperty("color");
  });
});

describe("a text color left without its background", () => {
  test("the case of the issue, `background: var(--brand)`, is accepted whole", () => {
    const { styles, reasons } = read("background: var(--brand); color: white");
    expect(styles).toMatchObject({ "background-color": "var(--brand)", color: "white" });
    expect(reasons).toEqual([]);
  });

  test.each([
    "background: var(--nope)",
    "background-color: lab(20% 0 0)",
    "background-image: repeating-linear-gradient(#000, #111 4px)",
    "background: url(https://example.com/dark.png)",
    "background: #000 !important",
    "background: url(https://example.com/dark.png); background-color: transparent",
    "background-color: lab(1% 0 0); background-image: none, none",
    "background-color: lab(1% 0 0); background-color: var(--ink)",
  ])("`color: white` goes with `%s`", (background) => {
    const { styles, reasons } = read(`${background}; color: white; padding: 8px`);
    expect(styles).not.toHaveProperty("color");
    expect(styles["padding-top"]).toBe("8px");
    expect(reasons).toContainEqual(["color", DEPENDS]);
  });

  test("it stays when the write paints another background", () => {
    for (const style of [
      "background: #000; background: lab(20% 0 0); color: white",
      "background-image: url(https://example.com/a.png); background-color: #000; color: white",
    ]) {
      expect(read(style).styles.color).toBe("white");
    }
  });

  test("it stays when the refused background would have painted nothing", () => {
    for (const style of ["background: none !important", "background: transparent !important"]) {
      expect(read(`${style}; color: #333`).styles).toEqual({ color: "#333" });
    }
  });

  test("a warning on a fallback goes with the color it was stored for", () => {
    expect(read("background: var(--nope); color: var(--other, white)").reasons).toEqual([
      ["background", "unknown-token"],
      ["color", DEPENDS],
    ]);
  });
});

describe("a box left without its `clip-path`", () => {
  test("the triangle paints nothing, and keeps its size", () => {
    const triangle = "clip-path: path('M0 0h9v9z')";
    const { diagnostics, styles } = parseInlineStyle(
      `width: 40px; height: 40px; background: #000; ${triangle}`,
    );
    expect(styles).toEqual({ width: "40px", height: "40px" });
    expect(diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["background", DEPENDS],
      ["clip-path", "unsupported-function"],
    ]);
    expect(diagnostics[0]?.message).toContain("<svg>");
  });

  test("borders, shadows, outlines and backdrop filters go too, and the text's color", () => {
    const { styles, reasons } = read(
      "-webkit-clip-path: path('M0 0h9v9z'); border: 2px solid red; border-radius: 4px; " +
        "box-shadow: 0 0 4px #000; outline: 1px solid red; backdrop-filter: blur(2px); " +
        "background-color: #000; color: white",
    );
    expect(Object.keys(styles).every((property) => property.endsWith("-radius"))).toBe(true);
    expect(
      reasons.filter(([, reason]) => reason === DEPENDS).map(([property]) => property),
    ).toEqual(["border", "box-shadow", "outline", "backdrop-filter", "background-color", "color"]);
  });

  test.each([
    // In one mode is enough: the square would show there.
    "background-color: var(--ink)",
    "background: var(--ghost)",
    "background-image: none, linear-gradient(red, blue)",
    "box-shadow: var(--glow)",
    "border: 1px solid var(--ink)",
    // Each side on its own: the bottom one has a style, and the initial width.
    "border-top-width: 0; border-bottom-style: solid",
    "border: none; border-left: 2px solid red",
    "outline-style: solid",
  ])("`%s` goes", (style) => {
    expect(read(`${style}; clip-path: path('M0 0h9v9z')`).styles).toEqual({});
    expect(read(`clip-path: path('M0 0h9v9z'); ${style}`).styles).toEqual({});
  });

  test.each([
    "border-top-width: 0; border-bottom-style: none",
    "border: 2px solid transparent",
    "box-shadow: 0 0 4px transparent",
    "background-image: none, none",
  ])("`%s` stays: it paints nothing", (style) => {
    expect(read(`clip-path: path('M0 0h9v9z'); ${style}`)).toEqual({
      styles: parseInlineStyle(style).styles,
      reasons: [["clip-path", "unsupported-function"]],
    });
  });

  test("what paints nothing stays", () => {
    const { styles, reasons } = read(
      "clip-path: path('M0 0h9v9z'); background: none; border: none; box-shadow: none; color: red",
    );
    expect(styles).toMatchObject({
      "background-image": "none",
      "border-top-style": "none",
      "box-shadow": "none",
      color: "red",
    });
    expect(reasons).toEqual([["clip-path", "unsupported-function"]]);
  });

  test("a prefixed name gives way to the property without counting as refused, in either order", () => {
    for (const style of [
      "clip-path: none; -webkit-clip-path: circle(50%); background-color: #000",
      "-webkit-clip-path: circle(50%); clip-path: none; background-color: #000",
    ]) {
      const { styles, reasons } = read(style);
      expect(styles).toEqual({ "clip-path": "none", "background-color": "#000" });
      expect(reasons).toEqual([["-webkit-clip-path", "unsupported-value"]]);
    }
  });

  test("`clip-path: none` clips nothing: the box stays, as when it comes last", () => {
    expect(read("clip-path: none; background-color: #000").styles).toEqual({
      "clip-path": "none",
      "background-color": "#000",
    });
    expect(
      read("clip-path: path('M0 0h9v9z'); clip-path: none; background-color: #000").styles,
    ).toEqual({
      "clip-path": "none",
      "background-color": "#000",
    });
  });

  test("the box stays when another `clip-path` clips it (#126)", () => {
    const refused = "clip-path: path('M0 0h9v9z'); background-color: #000";
    for (const clip of ["clip-path: circle(50%)", "-webkit-clip-path: circle(50%)"]) {
      for (const style of [`${clip}; ${refused}`, `${refused}; ${clip}`]) {
        expect(read(style)).toEqual({
          styles: { "clip-path": "circle(50%)", "background-color": "#000" },
          reasons: [["clip-path", "unsupported-function"]],
        });
      }
    }
  });

  test("an accepted `clip-path` takes nothing with it", () => {
    expect(read("clip-path: polygon(50% 0, 0 100%, 100% 100%); background-color: #000")).toEqual({
      styles: { "clip-path": "polygon(50% 0,0 100%,100% 100%)", "background-color": "#000" },
      reasons: [],
    });
  });
});

describe("a prefixed name beside the property it stands for (#126)", () => {
  const GRADIENT = "background-image: linear-gradient(red, blue)";
  const PREFIXED = "-webkit-background-clip";

  test("alone, or with the same value, it is the property", () => {
    for (const style of [
      `${PREFIXED}: text`,
      `${PREFIXED}: text; background-clip: text`,
      `background-clip: text; ${PREFIXED}: TEXT`,
    ]) {
      expect(read(style)).toEqual({ styles: { "background-clip": "text" }, reasons: [] });
    }
  });

  test("with another value, the property wins in either order, and the prefixed one says so", () => {
    for (const style of [
      `${PREFIXED}: text; background-clip: padding-box`,
      `background-clip: padding-box; ${PREFIXED}: text`,
    ]) {
      const { styles, diagnostics } = parseInlineStyle(style);
      expect(styles).toEqual({ "background-clip": "padding-box" });
      expect(diagnostics).toMatchObject([
        { property: PREFIXED, value: "text", reason: "unsupported-value" },
      ]);
      expect(diagnostics[0]?.message).toContain("`background-clip: padding-box`");
    }
    // The gradient text it was for is then not one.
    expect(
      read(`${GRADIENT}; ${PREFIXED}: text; background-clip: border-box; color: transparent`)
        .reasons,
    ).toEqual([
      [PREFIXED, "unsupported-value"],
      ["color", DEPENDS],
    ]);
  });

  test("it applies when the property is refused, or only a shorthand sets it", () => {
    expect(read(`background-clip: nope; ${PREFIXED}: text`)).toEqual({
      styles: { "background-clip": "text" },
      reasons: [["background-clip", "invalid-value"]],
    });
    expect(read(`background: red; ${PREFIXED}: text`).styles["background-clip"]).toBe("text");
    // As CSS reads it, a later `background` resets the clip.
    expect(read(`${PREFIXED}: text; background: red`).styles["background-clip"]).toBe("border-box");
  });
});

const rejected = (value: string) => {
  const { styles, diagnostics } = normalizeDeclarations([{ property: "transform", value }]);
  expect(styles).toEqual({});
  return diagnostics.map(({ reason, message }) => [reason, message.includes("read as")]);
};

describe("3D transforms that change nothing (#123)", () => {
  test.each(TRANSFORM_EXAMPLES.accepted)("`%s` is stored as `%s`, with no diagnostic", (a, b) => {
    expect(read(`transform: ${a}`)).toEqual({ styles: { transform: b }, reasons: [] });
  });

  test.each(TRANSFORM_EXAMPLES.rejected)("`%s` is refused: %s", (value, reason) => {
    const { styles, diagnostics } = parseInlineStyle(`transform: ${value}`);
    expect(styles).toEqual({});
    expect(diagnostics.map((each) => each.reason)).toEqual([reason]);
    expect(diagnostics[0]?.value).toBe(value);
  });

  test("a 2D transform, or no transform at all, is read as written (review of #191)", () => {
    expect(rejected("/* translateX(10px) */")).toEqual([["invalid-value", false]]);
    expect(rejected("var(--missing, /* 3d */)")).toEqual([["invalid-value", true]]);
    expect(rejected("translateX(1vw)  scaleY(2)")).toEqual([["unsupported-unit", false]]);
  });

  test("a token keeps its place", () => {
    expect(read("transform: translate3d(var(--x), 0, 0)")).toEqual({
      styles: { transform: "translate(var(--x),0)" },
      reasons: [],
    });
  });
});

function nodes() {
  const w = workspace();
  const pageId = w.page();
  const div = w.frame(pageId);
  return { w, pageId, div, p: w.text(div, "hello") };
}
const stylesOf = (w: ReturnType<typeof workspace>, id: string): Styles | undefined =>
  w.doc.nodes[id]?.styles;

describe("every style write", () => {
  type Output = { diagnostics: StyleDiagnostic[]; nodeId: string; nodeIds: string[] };
  const reasonsOf = ({ diagnostics }: Output) =>
    diagnostics.map(({ property, reason }) => [property, reason]);
  const BAD = [
    { property: "background", value: "lab(20% 0 0)" },
    { property: "color", value: "white" },
  ];

  test("setStyles keeps what the node had, in both forms", () => {
    const { w, div } = nodes();
    w.ok("setStyles", { nodeIds: [div], style: "background-color: #fff; color: #111" });
    const before = stylesOf(w, div);
    const list = w.ok<Output>("setStyles", { nodeIds: [div], declarations: BAD });
    const text = w.ok<Output>("setStyles", {
      nodeIds: [div],
      style: "background: lab(20% 0 0); color: white",
    });
    for (const { patches, output } of [list, text]) {
      expect(patches).toEqual([]);
      expect(reasonsOf(output)).toEqual([
        ["background", "unsupported-function"],
        ["color", DEPENDS],
      ]);
    }
    expect(stylesOf(w, div)).toEqual(before);
  });

  test("setStyles: a gradient text already on every node keeps its transparent color", () => {
    const { w, div, p } = nodes();
    w.ok("setStyles", {
      nodeIds: [p],
      style: "background-image: linear-gradient(red, blue); background-clip: text",
    });
    const style = "-webkit-background-clip: text; color: transparent";
    w.ok("setStyles", { nodeIds: [p], style });
    expect(stylesOf(w, p)?.color).toBe("transparent");
    // Not when one of them has none: the styles set are the same on each.
    const refused = "text-shadow: 0 0 1vw red; color: transparent";
    expect(reasonsOf(w.ok<Output>("setStyles", { nodeIds: [p], style: refused }).output)).toEqual([
      ["text-shadow", "unsupported-unit"],
    ]);
    const { output } = w.ok<Output>("setStyles", { nodeIds: [p, div], style: refused });
    expect(reasonsOf(output)).toContainEqual(["color", DEPENDS]);
    // Nor when the same write takes the gradient away.
    const removed = w.ok<Output>("setStyles", {
      nodeIds: [p],
      declarations: [
        { property: "background-image", value: null },
        { property: "-webkit-text-stroke", value: "1pt red" },
        { property: "color", value: "transparent" },
      ],
    });
    expect(reasonsOf(removed.output)).toContainEqual(["color", DEPENDS]);
  });

  test("setStyles: removing what it cannot set refuses nothing else", () => {
    const { w, div } = nodes();
    w.ok("setStyles", {
      nodeIds: [div],
      declarations: [
        { property: "clip-path", value: null },
        { property: "-webkit-text-stroke", value: null },
        { property: "background-color", value: "#000" },
        { property: "color", value: "transparent" },
      ],
    });
    expect(stylesOf(w, div)).toEqual({ "background-color": "#000", color: "transparent" });
  });

  test("setTextStyles: a part of a text", () => {
    const { w, p } = nodes();
    const at = { nodeId: p, start: 0, end: 2 };
    const { output } = w.ok<Output>("setTextStyles", { ...at, declarations: BAD });
    expect(reasonsOf(output)).toEqual([
      ["background", "unsupported-function"],
      ["color", DEPENDS],
    ]);
    // A background a part of a text does not take is refused too.
    const whole = w.ok<Output>("setTextStyles", { ...at, style: "background: #000; color: white" });
    expect(reasonsOf(whole.output)).toEqual([
      ["background", "unsupported-property"],
      ["color", DEPENDS],
    ]);
    expect(w.doc.nodes[p]).not.toHaveProperty("ranges");
  });

  test("setTextStyles reads what each part it styles already has", () => {
    const style = "color: transparent; -webkit-text-stroke: 1pt red";
    const { w, p } = nodes();
    const kept = (start: number, end: number) =>
      !reasonsOf(w.ok<Output>("setTextStyles", { nodeId: p, start, end, style }).output).some(
        ([, reason]) => reason === DEPENDS,
      );
    w.ok("setStyles", { nodeIds: [p], style: "text-shadow: 0 0 2px red" });
    w.ok("setTextStyles", { nodeId: p, start: 0, end: 2, style: "text-shadow: none" });
    // "he" has no shadow anymore, "llo" has the node's.
    expect([kept(0, 2), kept(1, 4), kept(2, 5)]).toEqual([false, false, true]);

    // A part's own background is a box behind it: only the node's is clipped to the text.
    const other = nodes();
    other.w.ok("setStyles", { nodeIds: [other.p], style: "background-clip: text" });
    const { output } = other.w.ok<Output>("setTextStyles", {
      nodeId: other.p,
      start: 0,
      end: 2,
      style: `background-color: red; ${style}`,
    });
    expect(reasonsOf(output)).toContainEqual(["color", DEPENDS]);
  });

  test("createArtboard and insertHtml, a clone's overrides included", () => {
    const { w, pageId, div, p } = nodes();
    const style = "background: lab(20% 0 0); color: white";
    const board = w.ok<Output>("createArtboard", {
      pageId,
      name: "A",
      width: 100,
      height: 100,
      style,
    }).output;
    expect(reasonsOf(board)).toEqual([
      ["background", "unsupported-function"],
      ["color", DEPENDS],
    ]);
    expect(stylesOf(w, board.nodeId)).not.toHaveProperty("color");

    w.ok("setStyles", {
      nodeIds: [p],
      style: "background-image: linear-gradient(red, blue); background-clip: text",
    });
    const { nodeIds, diagnostics } = w.ok<Output>("insertHtml", {
      parent: div,
      html:
        `<div style="${style}">a <span style="${style}">b</span></div>` +
        `<od-clone node="${p}" style="${style}"></od-clone>` +
        `<od-clone node="${p}" style="-webkit-background-clip: text; color: transparent"></od-clone>`,
    }).output;
    expect(diagnostics.filter(({ reason }) => reason === DEPENDS)).toHaveLength(3);
    expect(nodeIds.map((id) => stylesOf(w, id)?.color)).toEqual([
      undefined,
      undefined,
      "transparent",
    ]);
    expect(w.doc.nodes[nodeIds[0] as string]).not.toHaveProperty("ranges");
  });

  test("importHtml stores no half of a pair whatever the case of the property", () => {
    const { nodes: imported } = importHtml(
      '<p style="-WEBKIT-TEXT-STROKE: 2pt #000; COLOR: transparent">OUTLINE</p>',
      TOKENS,
    );
    expect(imported[0]?.styles).toEqual({});
  });
});

const repeat = (times: number) => {
  parseInlineStyle("background: var(--missing); color: white;".repeat(times), TOKENS);
};

test("a write that repeats a refused pair takes linear time", () => {
  expect(growthRatio(repeat, 1000, 8000)).toBeLessThan(24);
}, 60_000);
