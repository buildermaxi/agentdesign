import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CssDiagnosticReason,
  EXCLUDED_PROPERTIES,
  exportHtml,
  importHtml,
  listAssetReferences,
  MVP_PROPERTIES,
  normalizeDeclarations,
  parseInlineStyle,
  SHORTHAND_LONGHANDS,
  SHORTHANDS,
  type Styles,
  TOKEN_SHORTHANDS,
  type Tokens,
  validateDeclaration,
  validateDocument,
  validateStyle,
} from "../src/index.ts";
import {
  ASSETS,
  CSS_EXAMPLES,
  EXAMPLE_ASSET,
  generate,
  SHORTHAND_EXAMPLES,
} from "../src/testing.ts";
import { seededRandom, workspace } from "./helpers.ts";

// The second wave of the CSS subset (#56): reference screens, a round trip for every property,
// the new shorthands, the rejections that explain themselves, and the gradient token.

const SCREENS = join(import.meta.dir, "fixtures/screens");
const NO_TOKENS: Tokens = { modes: ["default"], items: {} };
const screens = readdirSync(SCREENS)
  .filter((file) => file.endsWith(".html"))
  .toSorted();

describe("reference screens", () => {
  test("there are five", () => {
    expect(screens).toEqual([
      "dashboard.html",
      "mobile.html",
      "pricing.html",
      "settings.html",
      "sign-in.html",
    ]);
  });

  test.each(screens)("%s imports as one tree, with no diagnostic", (file) => {
    const imported = importHtml(readFileSync(join(SCREENS, file), "utf8"), NO_TOKENS);
    expect(imported.diagnostics).toEqual([]);
    expect(imported.nodes).toHaveLength(1);
  });

  test("together they use most of the second wave", () => {
    const used = new Set<string>();
    const visit = (node: { styles: Styles; children: readonly unknown[] }) => {
      for (const property of Object.keys(node.styles)) used.add(property);
      for (const child of node.children) visit(child as typeof node);
    };
    for (const file of screens) {
      for (const node of importHtml(readFileSync(join(SCREENS, file), "utf8"), NO_TOKENS).nodes) {
        visit(node);
      }
    }
    for (const property of [
      "box-sizing",
      "aspect-ratio",
      "z-index",
      "grid-template-columns",
      "grid-column-start",
      "justify-items",
      "white-space",
      "text-overflow",
      "text-decoration-line",
      "text-transform",
      "font-variant-numeric",
      "text-shadow",
      "background-image",
      "transform",
      "filter",
      "backdrop-filter",
      "outline-width",
    ]) {
      expect(used).toContain(property);
    }
  });
});

describe("every property", () => {
  const tokens = NO_TOKENS;

  for (const property of MVP_PROPERTIES) {
    const accepted = CSS_EXAMPLES[property]?.accepted ?? [];

    test(`${property}: HTML round trip`, () => {
      expect(accepted.length).toBeGreaterThan(0);
      for (const [value, canonical] of accepted) {
        // A Text node: every property applies to one, `white-space: pre` only to one (#72).
        const html = `<div style="${property}: ${value.replaceAll('"', "&quot;")}">x</div>`;
        const first = importHtml(html, tokens);
        expect(first.diagnostics).toEqual([]);
        expect(first.nodes[0]?.styles).toEqual({ [property]: canonical });

        const w = workspace();
        const [id] = w.ok<{ nodeIds: string[] }>("insertHtml", { parent: w.page(), html }).output
          .nodeIds;
        const exported = exportHtml(w.doc, id as string);
        if (!exported.ok) throw new Error(exported.message);
        const again = importHtml(exported.html, tokens);
        expect(again.diagnostics).toEqual([]);
        expect(again.nodes[0]?.styles).toEqual({ [property]: canonical });
      }
    });

    test(`${property}: validateDocument accepts the canonical value`, () => {
      const w = workspace();
      const node = w.text(w.frame(w.page()), "x");
      for (const [, canonical] of accepted) {
        (w.doc.nodes[node] as { styles: Styles }).styles = { [property]: canonical };
        const valid = validateDocument(w.doc);
        expect(valid.ok ? [] : valid.errors).toEqual([]);
      }
    });
  }

  test("the style generators produce every property", () => {
    const rng = seededRandom(56);
    const w = workspace();
    w.frame(w.page());
    const seen = new Set<string>();
    for (let i = 0; i < 4000; i++) {
      type Update = { declarations: { property: string; value: string | null }[] | string };
      const input = generate("setStyles", w.doc, rng) as Update | { updates: Update[] };
      const updates = "updates" in input ? input.updates : [input];
      for (const { property, value } of updates.flatMap(({ declarations }) =>
        typeof declarations === "string" ? [] : declarations,
      )) {
        if (value === null) continue;
        const { styles } = normalizeDeclarations([{ property, value }], w.doc.tokens);
        for (const longhand of Object.keys(styles)) seen.add(longhand);
      }
    }
    expect([...MVP_PROPERTIES].filter((property) => !seen.has(property))).toEqual([]);
  });
});

/** Expects `text` to store nothing and give one diagnostic, whose message contains `hint`. */
function expectExplained(text: string, reason: CssDiagnosticReason, hint: string): void {
  const { styles, diagnostics } = parseInlineStyle(text);
  expect(styles).toEqual({});
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.reason).toBe(reason);
  expect(diagnostics[0]?.message).toContain(hint);
}

describe("rejections that explain themselves", () => {
  test.each(["fixed", "sticky"])("position: %s: there is no viewport", (value) => {
    expectExplained(`position: ${value}`, "unsupported-value", "no viewport");
    expectExplained(`position: ${value}`, "unsupported-value", "`absolute`");
  });

  test.each(["10vw", "50vh", "10vmin", "100dvh", "1svw"])(
    "width: %s: there is no viewport",
    (value) => {
      expectExplained(`width: ${value}`, "unsupported-unit", "no viewport");
    },
  );

  test.each([
    "transition: opacity 1s",
    "transition-duration: 1s",
    "animation: spin 1s infinite",
    "animation-name: spin",
  ])("%s: a design is static", (text) => {
    expectExplained(text, "unsupported-property", "a design is static");
  });

  test.each(["cursor: pointer", "pointer-events: none", "user-select: none"])(
    "%s: the canvas is inert, a state is an artboard",
    (text) => {
      expectExplained(text, "unsupported-property", "draw a state");
    },
  );

  test("content: only pseudo-elements read it", () => {
    expectExplained('content: "→"', "unsupported-property", "`::before`");
  });

  test("a pseudo-class or a nested rule in a style attribute", () => {
    for (const text of ["&:hover { color: red }", ":focus { outline-style: solid }"]) {
      expectExplained(text, "syntax-error", "no pseudo-class");
    }
    expectExplained("@media (min-width: 1px) { color: red }", "syntax-error", "no `@media`");
  });

  test("white-space: pre-line and break-spaces: pre-wrap or a line break says it", () => {
    for (const value of ["pre-line", "break-spaces"]) {
      expectExplained(
        `white-space: ${value}`,
        "unsupported-value",
        "a line break is part of any text",
      );
      expectExplained(`white-space: ${value}`, "unsupported-value", "`pre-wrap` on the Text node");
    }
  });

  test("3D transforms", () => {
    expectExplained("transform: rotateY(30deg)", "unsupported-function", "only 2D transforms");
  });

  test("named grid lines", () => {
    expectExplained("grid-column-start: sidebar", "unsupported-value", "named grid lines");
    expectExplained("grid-column: main / 3", "unsupported-value", "named grid lines");
    // A track keyword is a line name where a line goes: Chrome reads `min-content` as one.
    expectExplained("grid-column: min-content", "unsupported-value", "named grid lines");
    expectExplained("grid-row-end: span max-content", "unsupported-value", "named grid lines");
  });

  test("a named line after `span n` in a shorthand is explained as one", () => {
    expectExplained("grid-column: span 2 header", "unsupported-value", "named grid lines");
    expectExplained("grid-row: 1 / span 2 footer", "unsupported-value", "named grid lines");
  });

  test("a math constant in a track is no line name", () => {
    expect(validateDeclaration("grid-template-columns", "calc(pi * 10px) 1fr")).toEqual({
      ok: true,
      value: "calc(pi*10px) 1fr",
    });
  });

  test.each(["background", "place-items", "place-content", "place-self"])(
    "%s: a CSS-wide keyword is unsupported, as in every shorthand",
    (property) => {
      for (const keyword of ["inherit", "unset"]) {
        expectExplained(`${property}: ${keyword}`, "unsupported-value", "write the value itself");
      }
    },
  );

  test("a grid line has one `span` at most", () => {
    expect(validateDeclaration("grid-row-start", "span span")).toMatchObject({ ok: false });
    expect(parseInlineStyle("grid-row: span span").styles).toEqual({});
  });

  test("url(): only in background-image, only an image of the library", () => {
    expectExplained("filter: url(#a)", "unsupported-function", "`background-image`");
    expectExplained(
      "background-image: url(https://example.com/a.png)",
      "unsupported-value",
      "image of the library",
    );
    expectExplained("background: fixed red", "unsupported-value", "no viewport");
  });

  test("url(): every image of a list is checked, not only the first", () => {
    const value = `url(${EXAMPLE_ASSET}), url(https://example.com/a.png)`;
    expectExplained(`background-image: ${value}`, "unsupported-value", "image of the library");
    expectExplained(`background: ${value}`, "unsupported-value", "image of the library");
  });

  test("a logical border property names the physical ones", () => {
    for (const [property, longhands] of [
      ["border-inline-color", "`border-left-color` and `border-right-color`"],
      ["border-block-end-width", "write `border-bottom-width`."],
      ["border-inline-start-style", "write `border-left-style`."],
      ["border-start-end-radius", "write `border-top-right-radius`."],
      ["border-end-start-radius", "write `border-bottom-left-radius`."],
    ] as const) {
      expectExplained(`${property}: 1px`, "unsupported-property", longhands);
    }
  });

  test.each([
    ['font-feature-settings: "tnum"', "`tabular-nums`"],
    ['font-variation-settings: "wght" 650', "`font-weight`"],
    ["font-synthesis: none", "a weight and a style it has"],
    ["font-synthesis-weight: none", "a weight and a style it has"],
    ["line-clamp: 3", "`display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3"],
    ["-webkit-text-fill-color: transparent", "`color: transparent`"],
    ["mask-image: linear-gradient(#000, transparent)", "a gradient over it"],
    ["-webkit-mask-image: linear-gradient(#000, transparent)", "a gradient over it"],
    ["mask: none", "`clip-path`"],
    ['grid-template-areas: "a b"', "`grid-area: 1 / 2 / 3 / 4`"],
    ["hyphens: auto", "`&shy;`"],
    ["columns: 2", "`grid`"],
    ["column-count: 2", "`grid`"],
    ["writing-mode: vertical-rl", "`rotate: -90deg`"],
    ["image-rendering: pixelated", "smooth"],
  ])("%s: what to write instead (#126)", (text, hint) => {
    expectExplained(text, "unsupported-property", hint);
  });

  test.each([
    ["color: lab(50% 0 0)", "`oklch()`"],
    ["color: LCH(50% 0 0)", "`oklch()`"],
    ["background: hwb(0 0% 0%)", "`oklch()`"],
    ["border-top-color: color(display-p3 1 0 0)", "`oklch()`"],
    ["color: light-dark(#000, #fff)", "a token mode"],
    ["clip-path: path('M0 0h1v1z')", "`polygon()`"],
    ["clip-path: rect(0 1px 1px 0)", "`<svg>`"],
    ["clip-path: shape(from 0 0, line to 1px 1px)", "`<svg>`"],
  ])("%s: what to write instead (#126)", (text, hint) => {
    expectExplained(text, "unsupported-function", hint);
  });

  test("display: contents, 3D separate transforms and other spaces of a mix (#126)", () => {
    expectExplained("display: contents", "unsupported-value", "a node is a box");
    expectExplained("translate: 1px 2px 0", "unsupported-value", "`translate: 10px 20px`");
    expectExplained("rotate: x 45deg", "unsupported-value", "`rotate: 45deg`");
    expectExplained("scale: 1 1 2", "unsupported-value", "`scale: 1.2 1`");
    expectExplained("color: color-mix(in lch, red, blue)", "unsupported-value", "`oklch`");
  });

  test("a property without its prefix is suggested with it (#126)", () => {
    expectExplained("text-stroke: 1px red", "unsupported-property", "`-webkit-text-stroke`");
    const { diagnostics } = normalizeDeclarations([{ property: "WebkitLineClamp", value: "3" }]);
    expect(diagnostics[0]?.message).toContain("did you mean `-webkit-line-clamp`?");
  });

  test("EXCLUDED_PROPERTIES lists each reason once per property", () => {
    expect(Object.keys(EXCLUDED_PROPERTIES)).toContain("transition-*");
    for (const reason of Object.values(EXCLUDED_PROPERTIES)) expect(reason).toMatch(/\.$/);
  });
});

const stylesOf = (text: string) => parseInlineStyle(text).styles;

describe("every shorthand (#125)", () => {
  test("SHORTHAND_EXAMPLES has every shorthand, in order", () => {
    expect(Object.keys(SHORTHAND_EXAMPLES)).toEqual([...SHORTHANDS]);
  });

  for (const shorthand of SHORTHANDS) {
    const { accepted, rejected } = SHORTHAND_EXAMPLES[shorthand];
    const longhands = SHORTHAND_LONGHANDS[shorthand];

    test(`${shorthand}: accepted, every longhand it sets stored`, () => {
      expect(accepted.length).toBeGreaterThan(0);
      for (const [value, styles] of accepted) {
        const result = parseInlineStyle(`${shorthand}: ${value}`);
        expect(result.diagnostics).toEqual([]);
        expect(result.styles).toEqual(styles);
        expect(Object.keys(styles).toSorted()).toEqual([...longhands].toSorted());
      }
    });

    test(`${shorthand}: each rejection explains itself`, () => {
      expect(rejected.length).toBeGreaterThan(0);
      for (const [value, reason, hint] of rejected) {
        expectExplained(`${shorthand}: ${value}`, reason, hint);
      }
    });

    test(`${shorthand}: HTML round trip`, () => {
      for (const [value, styles] of accepted) {
        const html = `<div style="${shorthand}: ${value.replaceAll('"', "&quot;")}">x</div>`;
        const first = importHtml(html, NO_TOKENS);
        expect(first.diagnostics).toEqual([]);
        expect(first.nodes[0]?.styles).toEqual(styles);

        const w = workspace();
        const [id] = w.ok<{ nodeIds: string[] }>("insertHtml", { parent: w.page(), html }).output
          .nodeIds;
        const exported = exportHtml(w.doc, id as string);
        if (!exported.ok) throw new Error(exported.message);
        const again = importHtml(exported.html, NO_TOKENS);
        expect(again.diagnostics).toEqual([]);
        expect(again.nodes[0]?.styles).toEqual(styles);
      }
    });

    test(`${shorthand}: reading order is kept against its longhands`, () => {
      const [value, styles] = accepted[0] as (typeof accepted)[number];
      // A longhand it sets and an example value of that longhand that it does not set.
      const [longhand, other] = longhands
        .flatMap((name) =>
          (CSS_EXAMPLES[name]?.accepted ?? []).map(([, canonical]) => [name, canonical] as const),
        )
        .find(([name, canonical]) => canonical !== styles[name]) ?? ["", ""];
      expect(longhand).not.toBe("");
      // A prefixed name gives way to the property whatever the order: see `css-dependents.test.ts`.
      if (shorthand === "-webkit-background-clip" || shorthand === "-webkit-clip-path") return;
      // Before: the shorthand sets it again. After: it overrides what the shorthand set.
      expect(parseInlineStyle(`${longhand}: ${other}; ${shorthand}: ${value}`).styles).toEqual(
        styles,
      );
      expect(parseInlineStyle(`${shorthand}: ${value}; ${longhand}: ${other}`).styles).toEqual({
        ...styles,
        [longhand]: other,
      });
    });

    // The shorthands that take a token as a part are #124's (`TOKEN_SHORTHANDS`).
    if (!TOKEN_SHORTHANDS.has(shorthand)) {
      test(`${shorthand}: var() is refused, the longhands to write named`, () => {
        expectExplained(`${shorthand}: var(--x)`, "var-in-shorthand-not-supported", "longhands");
      });
    }
  }

  test("text-wrap makes a text wrap that `white-space` kept on its lines, as in Chrome (#126)", () => {
    expect(stylesOf("white-space: nowrap; text-wrap: balance")).toEqual({
      "white-space": "normal",
      "text-wrap-style": "balance",
    });
    expect(stylesOf("white-space: pre; text-wrap: pretty")["white-space"]).toBe("pre-wrap");
    expect(stylesOf("text-wrap: balance; white-space: nowrap")["white-space"]).toBe("nowrap");
    expect(stylesOf("white-space: pre-wrap; text-wrap: balance")["white-space"]).toBe("pre-wrap");
    expect(stylesOf("text-wrap: balance")).toEqual({ "text-wrap-style": "balance" });
    // The longhand says nothing of it.
    expect(stylesOf("white-space: nowrap; text-wrap-style: balance")["white-space"]).toBe("nowrap");

    const w = workspace();
    const [one, other] = [w.text(w.frame(w.page()), "a"), w.text(w.frame(w.page()), "b")];
    w.ok("setStyles", { nodeIds: [one], style: "white-space: nowrap" });
    w.ok("setStyles", { nodeIds: [one], style: "text-wrap: balance" });
    expect(w.doc.nodes[one]?.styles).toEqual({
      "white-space": "normal",
      "text-wrap-style": "balance",
    });
    // A `white-space` removed in the write no longer counts.
    w.ok("setStyles", { nodeIds: [one, other], style: "white-space: nowrap" });
    w.ok("setStyles", {
      nodeIds: [one, other],
      declarations: [
        { property: "white-space", value: null },
        { property: "text-wrap", value: "balance" },
      ],
    });
    expect(w.doc.nodes[other]?.styles).toEqual({ "text-wrap-style": "balance" });
  });

  test("removing a shorthand of one longhand removes it (#126)", () => {
    const w = workspace();
    const id = w.text(w.frame(w.page()), "a");
    w.ok("setStyles", { nodeIds: [id], style: "margin-left: 4px; background-clip: text" });
    w.ok("setStyles", {
      nodeIds: [id],
      declarations: [
        { property: "margin-inline-start", value: null },
        { property: "-webkit-background-clip", value: null },
      ],
    });
    expect(w.doc.nodes[id]?.styles).toEqual({});
  });

  test("font: an oblique angle out of Chrome's range refuses it whole", () => {
    expect(
      parseInlineStyle("font: italic 20px serif; font: oblique 100deg 12px Arial").styles,
    ).toMatchObject({ "font-style": "italic", "font-size": "20px", "font-family": "serif" });
  });

  test("a stored oblique angle out of Chrome's range still validates: older files open", () => {
    // Accepted before #125: tightening `font-style` would make such a document invalid.
    const w = workspace();
    const node = w.text(w.frame(w.page()), "x");
    (w.doc.nodes[node] as { styles: Styles }).styles = { "font-style": "oblique 100deg" };
    const valid = validateDocument(w.doc);
    expect(valid.ok ? [] : valid.errors).toEqual([]);
  });

  test("font resets font-variant-numeric and line-height, as Chrome does", () => {
    expect(
      parseInlineStyle("font-variant-numeric: tabular-nums; line-height: 2; font: 12px serif")
        .styles,
    ).toMatchObject({ "font-variant-numeric": "normal", "line-height": "normal" });
  });

  test("the logical shorthands are physical: horizontal, left to right", () => {
    expect(parseInlineStyle("padding-inline: 1px 2px; margin-block: 3px 4px").styles).toEqual({
      "padding-left": "1px",
      "padding-right": "2px",
      "margin-top": "3px",
      "margin-bottom": "4px",
    });
    expect(parseInlineStyle("padding: 8px; padding-inline: 0").styles).toEqual({
      "padding-top": "8px",
      "padding-right": "0",
      "padding-bottom": "8px",
      "padding-left": "0",
    });
  });
});

describe("math functions", () => {
  test.each([
    ["width", "calc(100% - 2rem)", "calc(100% - 2rem)"],
    ["width", "min(100%, 40em)", "min(100%,40em)"],
    ["font-size", "clamp(1rem, 2.5%, 2rem)", "clamp(1rem,2.5%,2rem)"],
    ["transform", "rotate(calc(45deg * 2))", "rotate(calc(45deg*2))"],
    ["z-index", "calc(1 + 2)", "calc(1 + 2)"],
    [
      "grid-template-columns",
      "repeat(2, minmax(calc(50% - 8px), 1fr))",
      "repeat(2,minmax(calc(50% - 8px),1fr))",
    ],
    ["width", "calc((100% - 16px) / 3)", "calc((100% - 16px)/3)"],
  ] as const)("%s: %s", (property, value, canonical) => {
    expect(validateDeclaration(property, value)).toEqual({ ok: true, value: canonical });
  });

  test.each([
    ["width", "calc(1px +2px)"],
    ["width", "calc(1px * 2px)"],
    ["width", "calc(2 / 1px)"],
    ["width", "calc(1px + 1deg)"],
    ["width", "clamp(1px, 2px)"],
    ["width", "min()"],
    ["width", "calc(1fr)"],
    ["opacity", "calc(1px)"],
    ["width", "calc(1px + 1 + 3px)"],
    ["width", "calc(1 + 1px + 1)"],
    ["width", "calc(10deg + 1 + 1px)"],
    ["opacity", "calc(1 + 1px + 1)"],
    ["border-top-width", "calc(10%)"],
    ["transform", "rotate(calc(1px))"],
  ] as const)("%s: %s is invalid", (property, value) => {
    expect(validateDeclaration(property, value)).toMatchObject({
      ok: false,
      diagnostic: { reason: "invalid-value" },
    });
  });
});

function expectStyles(text: string, styles: Styles): void {
  expect(parseInlineStyle(text)).toEqual({ styles, diagnostics: [] });
}

describe("new shorthands", () => {
  test("grid-column and grid-row: start, then end or auto", () => {
    expectStyles("grid-column: 1 / 3", { "grid-column-start": "1", "grid-column-end": "3" });
    expectStyles("grid-column: span 2", {
      "grid-column-start": "span 2",
      "grid-column-end": "auto",
    });
    expectStyles("grid-row: 2 / span 3", { "grid-row-start": "2", "grid-row-end": "span 3" });
    expect(parseInlineStyle("grid-row: 1 / 2 / 3").diagnostics[0]?.reason).toBe("invalid-value");
  });

  test("place-*: align, then justify (the align value when omitted)", () => {
    expectStyles("place-items: center", { "align-items": "center", "justify-items": "center" });
    expectStyles("place-items: first baseline end", {
      "align-items": "first baseline",
      "justify-items": "end",
    });
    expectStyles("place-content: space-between center", {
      "align-content": "space-between",
      "justify-content": "center",
    });
    // A baseline has no meaning for `justify-content`: CSS gives it `start`.
    expectStyles("place-content: baseline", {
      "align-content": "baseline",
      "justify-content": "start",
    });
    expectStyles("place-self: auto stretch", { "align-self": "auto", "justify-self": "stretch" });
  });

  test("background: every longhand, the omitted ones at their initial value", () => {
    expectStyles("background: red", {
      "background-image": "none",
      "background-position": "0% 0%",
      "background-size": "auto",
      "background-repeat": "repeat",
      "background-origin": "padding-box",
      "background-clip": "border-box",
      "background-color": "red",
    });
    expectStyles(
      `background: url(${ASSETS[0]}) center / cover no-repeat content-box, linear-gradient(red, blue) #fff`,
      {
        "background-image": `url(${ASSETS[0]}),linear-gradient(red,blue)`,
        "background-position": "center,0% 0%",
        "background-size": "cover,auto",
        "background-repeat": "no-repeat,repeat",
        "background-origin": "content-box,padding-box",
        "background-clip": "content-box,border-box",
        "background-color": "#fff",
      },
    );
    expectStyles("background: padding-box border-box", {
      "background-image": "none",
      "background-position": "0% 0%",
      "background-size": "auto",
      "background-repeat": "repeat",
      "background-origin": "padding-box",
      "background-clip": "border-box",
      "background-color": "transparent",
    });
    // `scroll` is the initial attachment, so it changes nothing.
    expect(parseInlineStyle("background: scroll red").diagnostics).toEqual([]);
    // A color only in the last layer.
    expect(parseInlineStyle("background: red, blue").diagnostics[0]?.reason).toBe("invalid-value");
  });

  test("reading order holds for background and grid-column, as for padding", () => {
    expect(parseInlineStyle("background: red; background-color: blue").styles).toMatchObject({
      "background-color": "blue",
      "background-image": "none",
    });
    expect(
      parseInlineStyle(
        "background-color: blue; background-image: linear-gradient(red, blue); background: red",
      ).styles,
    ).toMatchObject({ "background-color": "red", "background-image": "none" });
    expect(parseInlineStyle("grid-column: 1 / 3; grid-column-end: 4").styles).toEqual({
      "grid-column-start": "1",
      "grid-column-end": "4",
    });
    expect(parseInlineStyle("grid-column-end: 4; grid-column: 2").styles).toEqual({
      "grid-column-start": "2",
      "grid-column-end": "auto",
    });
  });

  test("flex: a math function of a number is a factor, as in Chrome", () => {
    expectStyles("flex: calc(1 + 1)", {
      "flex-grow": "calc(1 + 1)",
      "flex-shrink": "1",
      "flex-basis": "0%",
    });
    expectStyles("flex: 1 calc(2 * 1) calc(10px + 5%)", {
      "flex-grow": "1",
      "flex-shrink": "calc(2*1)",
      "flex-basis": "calc(10px + 5%)",
    });
  });

  test("a rejected longhand rejects the shorthand, with its reason", () => {
    const { styles, diagnostics } = parseInlineStyle(
      "background-color: red; background: url(https://example.com/a.png)",
    );
    expect(styles).toEqual({ "background-color": "red" });
    expect(diagnostics[0]?.reason).toBe("unsupported-value");
    expect(diagnostics[0]?.message).toContain("image of the library");
  });

  test.each([
    ["grid-column", "1 / 2"],
    ["grid-row", "span 2"],
    ["place-items", "center"],
    ["place-content", "center"],
    ["place-self", "end"],
    ["background", "red"],
  ] as const)("SHORTHAND_LONGHANDS lists exactly what `%s: %s` sets", (property, value) => {
    const { styles, diagnostics } = normalizeDeclarations([{ property, value }]);
    expect(diagnostics).toEqual([]);
    expect(Object.keys(styles).toSorted()).toEqual([...SHORTHAND_LONGHANDS[property]].toSorted());
  });
});

describe("gradient tokens and asset references", () => {
  const tokens: Tokens = {
    modes: ["default"],
    items: {
      "--hero": { type: "gradient", values: { default: "linear-gradient(red,blue)" } },
      "--brand": { type: "color", values: { default: "#3366ff" } },
    },
  };

  test("a gradient token fits background-image, not a color", () => {
    expect(validateStyle("background-image", "var(--hero)", tokens)).toEqual({
      ok: true,
      value: "var(--hero)",
    });
    expect(validateStyle("background-color", "var(--hero)", tokens)).toMatchObject({
      ok: false,
      diagnostic: { reason: "token-mismatch" },
    });
    expect(validateStyle("background-image", "var(--brand)", tokens)).toMatchObject({
      ok: false,
      diagnostic: { reason: "token-mismatch" },
    });
  });

  test("setToken accepts a gradient, and a style can use it", () => {
    const w = workspace();
    const frame = w.frame(w.page());
    w.ok("setToken", {
      name: "--hero",
      type: "gradient",
      value: "linear-gradient(to right, RED, blue)",
    });
    expect(w.doc.tokens.items["--hero"]?.values.default).toBe("linear-gradient(to right,red,blue)");
    w.ok("setStyles", {
      nodeIds: [frame],
      declarations: [{ property: "background-image", value: "var(--hero)" }],
    });
    expect(w.doc.nodes[frame]?.styles["background-image"]).toBe("var(--hero)");
  });

  test("listAssetReferences reads background images too", () => {
    const [a, b, c] = ASSETS;
    const w = workspace();
    const page = w.page();
    const frame = w.frame(page);
    w.image(frame, a);
    w.ok("setStyles", {
      nodeIds: [frame],
      declarations: [
        {
          property: "background",
          value: `url(${b}) center / cover, url(${a}), linear-gradient(red, blue)`,
        },
      ],
    });
    w.ok("setStyles", {
      nodeIds: [w.frame(page)],
      declarations: [{ property: "background-image", value: `url("${c}")` }],
    });
    expect(listAssetReferences(w.doc)).toEqual([a, b, c].toSorted());
  });

  test("listAssetReferences reads a background image written in any form validateDocument accepts", () => {
    const [a] = ASSETS;
    const w = workspace();
    const frame = w.frame(w.page());
    (w.doc.nodes[frame] as { styles: Styles }).styles = {
      "background-image": `URL( "${a}" ), none`,
    };
    expect(validateDocument(w.doc).ok).toBe(true);
    expect(listAssetReferences(w.doc)).toEqual([a]);
  });
});
