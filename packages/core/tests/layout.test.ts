import { describe, expect, test } from "bun:test";
import {
  absoluteDeclarations,
  type Axis,
  type BoxMetrics,
  clampSize,
  createDocument,
  dropSlot,
  flowOf,
  type LayoutContext,
  layoutContext,
  type LayoutNode,
  resizeDeclarations,
  sizingDeclarations,
  sizingMode,
  sizingModes,
  type StyleDeclaration,
  type Tag,
  validateDeclaration,
} from "../src/index.ts";
import { chance, int, pick, type Rng, seededRandom } from "../src/testing.ts";

const TOKENS = createDocument().tokens;
const AXES: readonly Axis[] = ["x", "y"];

function node(styles: Record<string, string> = {}, tag: LayoutNode["tag"] = "div"): LayoutNode {
  return { tag, styles };
}

function apply(styles: Record<string, string>, list: readonly StyleDeclaration[]) {
  const next = { ...styles };
  for (const { property, value } of list) {
    if (value === null) delete next[property];
    else next[property] = value;
  }
  return next;
}

function asMap(list: readonly StyleDeclaration[] | null): Record<string, string | null> {
  return Object.fromEntries((list ?? []).map(({ property, value }) => [property, value]));
}

const NO_METRICS: BoxMetrics = {
  padding: { top: 0, right: 0, bottom: 0, left: 0 },
  border: { top: 0, right: 0, bottom: 0, left: 0 },
  boxSizing: "content-box",
  min: { width: 0, height: 0 },
  max: { width: Infinity, height: Infinity },
};

describe("layoutContext", () => {
  test.each([
    ["a page's child", node(), null, { kind: "artboard" }],
    ["an absolute node", node({ position: "absolute" }), { display: "flex" }, { kind: "absolute" }],
    [
      "a flex item",
      node(),
      { display: "flex", "flex-direction": "column-reverse", "flex-wrap": "wrap" },
      { kind: "flex", main: "y", reverse: true, wrap: true, alignItems: "normal" },
    ],
    [
      "a grid item",
      node({}, "img"),
      { display: "grid", "grid-auto-flow": "column dense", "justify-items": "center" },
      { kind: "grid", main: "y", justifyItems: "center", alignItems: "normal", replaced: true },
    ],
    ["a block", node(), {}, { kind: "block", inline: false }],
    ["a span", node({}, "span"), {}, { kind: "inline" }],
    [
      "an inline-block span",
      node({ display: "inline-block" }, "span"),
      {},
      { kind: "block", inline: true },
    ],
    ["an image in a block", node({}, "img"), {}, { kind: "block", inline: true }],
    ["a button", node({}, "button"), {}, { kind: "block", inline: true }],
  ] as const)("%s", (_, item, parent, expected) => {
    expect(layoutContext(item, parent, TOKENS)).toEqual(expected as LayoutContext);
  });

  test("reads `display` through a token", () => {
    const tokens = { modes: ["default"], items: {} } as typeof TOKENS;
    tokens.items["--d"] = { type: "dimension", values: { default: "flex" } };
    expect(layoutContext(node(), { display: "var(--d)" }, tokens)).toMatchObject({ kind: "flex" });
  });
});

const ROW: LayoutContext = {
  kind: "flex",
  main: "x",
  reverse: false,
  wrap: false,
  alignItems: "normal",
};
const GRID: LayoutContext = {
  kind: "grid",
  main: "x",
  justifyItems: "normal",
  alignItems: "normal",
  replaced: false,
};
const BLOCK: LayoutContext = { kind: "block", inline: false };

describe("sizingMode", () => {
  test.each([
    ["flex row, nothing set", ROW, {}, "hug", "fill"],
    ["flex row, centered", { ...ROW, alignItems: "center" }, {}, "hug", "hug"],
    ["flex row, grows", ROW, { "flex-grow": "1", width: "40px" }, "fill", "fill"],
    ["flex row, fixed basis", ROW, { "flex-basis": "120px" }, "fixed", "fill"],
    ["flex row, sized", ROW, { width: "40px", height: "10%" }, "fixed", "fixed"],
    [
      "flex row, 100% wide, starts",
      ROW,
      { width: "100%", "align-self": "flex-start" },
      "fill",
      "hug",
    ],
    ["flex column, grows", { ...ROW, main: "y" }, { "flex-grow": "2" }, "fill", "fill"],
    ["grid item", GRID, {}, "fill", "fill"],
    ["grid image", { ...GRID, replaced: true }, {}, "hug", "hug"],
    [
      "grid item, start and stretch",
      GRID,
      { "justify-self": "start", "align-self": "stretch" },
      "hug",
      "fill",
    ],
    ["block", BLOCK, {}, "fill", "hug"],
    [
      "block, fit-content, 100% high",
      BLOCK,
      { width: "fit-content", height: "100%" },
      "hug",
      "fill",
    ],
    ["inline-level block", { kind: "block", inline: true }, {}, "hug", "hug"],
    ["inline", { kind: "inline" }, { width: "40px" }, "hug", "hug"],
    ["absolute, both sides", { kind: "absolute" }, { left: "0px", right: "4px" }, "fill", "hug"],
    [
      "absolute, sized",
      { kind: "absolute" },
      { left: "0px", right: "4px", width: "5px" },
      "fixed",
      "hug",
    ],
    ["artboard", { kind: "artboard" }, { width: "390px" }, "fixed", "hug"],
  ] as const)("%s", (_, context, styles, x, y) => {
    const item = node(styles as Record<string, string>);
    expect(sizingMode(item, context as LayoutContext, "x", TOKENS)).toBe(x);
    expect(sizingMode(item, context as LayoutContext, "y", TOKENS)).toBe(y);
  });

  test("the modes each context offers", () => {
    expect(sizingModes({ kind: "inline" }, "x")).toEqual([]);
    expect(sizingModes({ kind: "artboard" }, "x")).toEqual(["fixed", "hug"]);
    expect(sizingModes(ROW, "y")).toEqual(["fixed", "fill", "hug"]);
  });
});

describe("sizingDeclarations", () => {
  test.each([
    [
      "flex row: fill",
      ROW,
      { width: "40px", "flex-shrink": "0" },
      "x",
      "fill",
      0,
      { width: null, "flex-grow": "1", "flex-basis": "0", "flex-shrink": null },
    ],
    [
      "flex row: fixed",
      ROW,
      { "flex-grow": "1", "flex-basis": "0" },
      "x",
      "fixed",
      120,
      { width: "120px", "flex-grow": null, "flex-basis": null, "flex-shrink": "0" },
    ],
    ["flex row: hug", ROW, { "flex-grow": "1" }, "x", "hug", 0, { "flex-grow": null }],
    [
      "flex row: hug across, stretched by default",
      ROW,
      {},
      "y",
      "hug",
      0,
      { "align-self": "flex-start" },
    ],
    [
      "flex row: fill across, its own alignment removed",
      ROW,
      { "align-self": "center" },
      "y",
      "fill",
      0,
      { "align-self": null },
    ],
    [
      "flex row: fill across a centering row",
      { ...ROW, alignItems: "center" },
      {},
      "y",
      "fill",
      0,
      { "align-self": "stretch" },
    ],
    ["grid: hug", GRID, {}, "x", "hug", 0, { "justify-self": "start" }],
    ["block: hug", BLOCK, {}, "x", "hug", 0, { width: "fit-content" }],
    ["block: fill high", BLOCK, { height: "20px" }, "y", "fill", 0, { height: "100%" }],
    [
      "absolute: fill",
      { kind: "absolute" },
      { left: "10px", width: "5px" },
      "x",
      "fill",
      0,
      { width: null, right: "0px" },
    ],
    [
      "absolute: fixed, one anchor kept",
      { kind: "absolute" },
      { left: "10px", right: "0px" },
      "x",
      "fixed",
      7.125,
      { width: "7.13px", right: null },
    ],
    ["artboard: hug", { kind: "artboard" }, { width: "390px" }, "x", "hug", 0, { width: null }],
  ] as const)("%s", (_, context, styles, axis, mode, size, expected) => {
    const result = sizingDeclarations(
      node(styles as Record<string, string>),
      context as LayoutContext,
      axis,
      mode,
      TOKENS,
      size,
    );
    expect(asMap(result)).toEqual(expected);
  });

  test("refuses a mode the context does not offer", () => {
    expect(sizingDeclarations(node(), { kind: "artboard" }, "x", "fill", TOKENS)).toBeNull();
    expect(
      sizingDeclarations(node({}, "span"), { kind: "inline" }, "x", "fixed", TOKENS, 4),
    ).toBeNull();
  });

  test("a mode already in place needs nothing", () => {
    expect(sizingDeclarations(node({ width: "4px" }), BLOCK, "x", "fixed", TOKENS, 4)).toEqual([]);
  });
});

/** Styles drawn at random from what the translation reads. */
function randomStyles(rng: Rng): Record<string, string> {
  const pools: Record<string, readonly string[]> = {
    width: ["10px", "100%", "50%", "auto", "fit-content", "2.5rem", "calc(100% - 4px)"],
    height: ["10px", "100%", "33%", "auto", "max-content"],
    "flex-grow": ["0", "1", "2.5"],
    "flex-shrink": ["0", "1"],
    "flex-basis": ["auto", "0", "40px", "100%", "content"],
    "align-self": ["auto", "stretch", "center", "flex-start", "normal", "baseline"],
    "justify-self": ["auto", "stretch", "center", "start", "normal"],
    left: ["auto", "0px", "10px", "5%"],
    right: ["auto", "0px", "12px"],
    top: ["auto", "3px"],
    bottom: ["auto", "0px", "10%"],
  };
  const styles: Record<string, string> = {};
  for (const [property, values] of Object.entries(pools)) {
    if (chance(rng, 0.35)) styles[property] = pick(rng, values) as string;
  }
  return styles;
}

function randomParent(rng: Rng): Record<string, string> | null {
  const roll = rng();
  if (roll < 0.1) return null;
  if (roll < 0.5) {
    return {
      display: pick(rng, ["flex", "inline-flex"]) as string,
      "flex-direction": pick(rng, ["row", "row-reverse", "column", "column-reverse"]) as string,
      ...(chance(rng, 0.5)
        ? {
            "align-items": pick(rng, [
              "normal",
              "stretch",
              "center",
              "flex-start",
              "baseline",
            ]) as string,
          }
        : {}),
    };
  }
  if (roll < 0.75) {
    return {
      display: "grid",
      ...(chance(rng, 0.5) ? { "grid-auto-flow": pick(rng, ["row", "column"]) as string } : {}),
      ...(chance(rng, 0.5)
        ? { "justify-items": pick(rng, ["normal", "stretch", "center", "start"]) as string }
        : {}),
      ...(chance(rng, 0.5)
        ? { "align-items": pick(rng, ["normal", "stretch", "end"]) as string }
        : {}),
    };
  }
  return chance(rng, 0.5) ? {} : { display: "block" };
}

const TAGS_TO_TRY: readonly LayoutNode["tag"][] = ["div", "p", "span", "button", "img", "svg"];

describe("property: after applying the declarations of a mode, the node is in that mode", () => {
  test("2000 random nodes, every offered mode on each axis, the other axis untouched", () => {
    let checked = 0;
    for (let seed = 1; seed <= 2000; seed++) {
      const rng = seededRandom(seed);
      const tag = pick(rng, TAGS_TO_TRY) as LayoutNode["tag"];
      const styles = randomStyles(rng);
      if (chance(rng, 0.2)) styles.position = "absolute";
      if (chance(rng, 0.15))
        styles.display = pick(rng, ["inline-block", "block", "inline"]) as string;
      const parent = randomParent(rng);
      const context = layoutContext(node(styles, tag), parent, TOKENS);
      for (const axis of AXES) {
        const other: Axis = axis === "x" ? "y" : "x";
        for (const mode of sizingModes(context, axis)) {
          const size = int(rng, 500) + (chance(rng, 0.3) ? 0.25 : 0);
          const list = sizingDeclarations(node(styles, tag), context, axis, mode, TOKENS, size);
          if (list === null) throw new Error(`seed ${seed}: ${mode} offered but refused`);
          for (const { property, value } of list) {
            if (value !== null)
              expect(validateDeclaration(property, value)).toMatchObject({ ok: true });
          }
          const after = apply(styles, list);
          const where = `seed ${seed}, ${context.kind}, ${axis}, ${mode}: ${JSON.stringify(styles)} → ${JSON.stringify(after)}`;
          expect(layoutContext(node(after, tag), parent, TOKENS), where).toEqual(context);
          expect(sizingMode(node(after, tag), context, axis, TOKENS), where).toBe(mode);
          expect(sizingMode(node(after, tag), context, other, TOKENS), where).toBe(
            sizingMode(node(styles, tag), context, other, TOKENS),
          );
          // Asking again changes nothing.
          expect(
            sizingDeclarations(node(after, tag), context, axis, mode, TOKENS, size),
            where,
          ).toEqual([]);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(8000);
  });
});

describe("resize", () => {
  const metrics: BoxMetrics = {
    padding: { top: 4, right: 10, bottom: 4, left: 10 },
    border: { top: 1, right: 1, bottom: 1, left: 1 },
    boxSizing: "content-box",
    min: { width: 50, height: 0 },
    max: { width: 80, height: Infinity },
  };

  test("a border-box size becomes the CSS width of the node's box-sizing", () => {
    const free = { ...metrics, max: { width: Infinity, height: Infinity } };
    expect(asMap(resizeDeclarations(node(), BLOCK, "x", 100, free, TOKENS))).toEqual({
      width: "78px",
    });
    expect(
      asMap(
        resizeDeclarations(node(), BLOCK, "x", 100, { ...free, boxSizing: "border-box" }, TOKENS),
      ),
    ).toEqual({ width: "100px" });
  });

  test("a handle stops where min-* and max-* stop, and at the padding and border", () => {
    expect(clampSize("x", 100, metrics)).toBe(80);
    expect(clampSize("x", 10, metrics)).toBe(50);
    expect(clampSize("y", 2, metrics)).toBe(10);
    // A min above the max: the min wins, as in CSS.
    expect(clampSize("x", 10, { ...metrics, min: { width: 90, height: 0 } })).toBe(90);
  });

  test("resizing a filling flex item makes it fixed", () => {
    const item = node({ "flex-grow": "1", "flex-basis": "0" });
    expect(asMap(resizeDeclarations(item, ROW, "x", 60, metrics, TOKENS))).toEqual({
      width: "38px",
      "flex-grow": null,
      "flex-basis": null,
      "flex-shrink": "0",
    });
    expect(
      sizingMode(
        node(apply(item.styles, resizeDeclarations(item, ROW, "x", 60, metrics, TOKENS))),
        ROW,
        "x",
        TOKENS,
      ),
    ).toBe("fixed");
  });
});

describe("absoluteDeclarations", () => {
  const container = { width: 400, height: 200 };
  const margins = { top: 0, right: 0, bottom: 0, left: 0 };
  const box = { x: 30, y: 20, width: 50, height: 40 };
  const still = { x: false, y: false };

  test("an unanchored node gets left and top", () => {
    expect(
      asMap(
        absoluteDeclarations(
          node({ position: "absolute" }),
          box,
          container,
          margins,
          NO_METRICS,
          still,
          TOKENS,
        ),
      ),
    ).toEqual({
      left: "30px",
      top: "20px",
    });
  });

  test("a node anchored right and bottom stays so, in %, a margin counted", () => {
    const anchored = node({ position: "absolute", right: "10%", bottom: "0px" });
    expect(
      asMap(
        absoluteDeclarations(
          anchored,
          box,
          container,
          { ...margins, bottom: 5 },
          NO_METRICS,
          still,
          TOKENS,
        ),
      ),
    ).toEqual({ right: "80%", bottom: "135px" });
  });

  test("a node anchored on both sides keeps both when moved, and one when resized", () => {
    const both = node({ position: "absolute", left: "0px", right: "0px" });
    expect(
      asMap(absoluteDeclarations(both, box, container, margins, NO_METRICS, still, TOKENS)),
    ).toEqual({
      left: "30px",
      right: "320px",
      top: "20px",
    });
    expect(
      asMap(
        absoluteDeclarations(
          both,
          box,
          container,
          margins,
          NO_METRICS,
          { x: true, y: false },
          TOKENS,
        ),
      ),
    ).toEqual({ width: "50px", right: null, left: "30px", top: "20px" });
  });
});

describe("drops", () => {
  const row = [
    { x: 0, y: 0, width: 10, height: 10 },
    { x: 20, y: 0, width: 10, height: 10 },
    { x: 40, y: 0, width: 10, height: 10 },
  ];
  const flow = { axis: "x" as const, reverse: false, wrap: false };

  test("between two items, halfway; before the first and after the last, on their edges", () => {
    expect(dropSlot(row, flow, { x: 16, y: 5 })).toEqual({
      index: 1,
      line: { from: { x: 15, y: 0 }, to: { x: 15, y: 10 } },
    });
    expect(dropSlot(row, flow, { x: -30, y: 5 })).toMatchObject({
      index: 0,
      line: { from: { x: 0 } },
    });
    expect(dropSlot(row, flow, { x: 90, y: 50 })).toMatchObject({
      index: 3,
      line: { from: { x: 50 } },
    });
  });

  test("a reversed row is entered from its right", () => {
    const reversed = row.toReversed();
    // In document order, the first item is on the right.
    expect(dropSlot(reversed, { ...flow, reverse: true }, { x: 55, y: 5 })).toMatchObject({
      index: 0,
    });
    expect(dropSlot(reversed, { ...flow, reverse: true }, { x: -5, y: 5 })).toMatchObject({
      index: 3,
    });
  });

  test("wrapped lines: the end of a line and the start of the next are the same index", () => {
    const wrapped = [
      { x: 0, y: 0, width: 10, height: 10 },
      { x: 20, y: 0, width: 10, height: 10 },
      { x: 0, y: 20, width: 10, height: 10 },
    ];
    expect(dropSlot(wrapped, { ...flow, wrap: true }, { x: 33, y: 4 })).toMatchObject({
      index: 2,
      line: { from: { x: 30 } },
    });
    expect(dropSlot(wrapped, { ...flow, wrap: true }, { x: -2, y: 24 })).toMatchObject({
      index: 2,
      line: { from: { x: 0, y: 20 } },
    });
  });

  test("an empty container takes the item at 0, with no line", () => {
    expect(dropSlot([], flow, { x: 0, y: 0 })).toEqual({ index: 0, line: null });
  });

  test("the flow of a container's items", () => {
    expect(flowOf({}, node(), TOKENS)).toEqual({ axis: "y", reverse: false, wrap: false });
    expect(flowOf({}, node({}, "span" satisfies Tag), TOKENS)).toEqual({
      axis: "x",
      reverse: false,
      wrap: true,
    });
    expect(flowOf({ display: "flex", "flex-direction": "row-reverse" }, node(), TOKENS)).toEqual({
      axis: "x",
      reverse: true,
      wrap: false,
    });
    expect(flowOf({ display: "grid" }, node(), TOKENS)).toEqual({
      axis: "x",
      reverse: false,
      wrap: true,
    });
  });
});
