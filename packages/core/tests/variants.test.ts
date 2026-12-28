import { describe, expect, test } from "bun:test";
import {
  ARTBOARD_GAP_PX,
  artboardPosition,
  createIdGenerator,
  createSession,
  executeCommand,
  exportHtml,
  getChildren,
  MAX_COORDINATE,
  MAX_VARIANTS,
  placementHeight,
  placementWidth,
  serializeDocument,
  validateDocument,
  variantName,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

type W = ReturnType<typeof workspace>;

function artboard(w: W, pageId: string, width: number, height: number, name = "Home"): string {
  return w.ok<{ nodeId: string }>("createArtboard", { pageId, name, width, height }).output.nodeId;
}

function place(w: W, nodeId: string, x: number, y: number): void {
  w.ok("setArtboardPositions", { positions: [{ nodeId, x, y }] });
}

function variants(w: W, input: Record<string, unknown>): string[] {
  return w.ok<{ nodeIds: string[] }>("createVariants", input).output.nodeIds;
}

/** The box placement counts for an artboard, without end for an unknown height. */
function box(w: W, id: string) {
  const { x, y } = artboardPosition(w.doc, id) ?? { x: Number.NaN, y: Number.NaN };
  const styles = w.doc.nodes[id]?.styles ?? {};
  const height = placementHeight(styles, w.doc.tokens) ?? Number.POSITIVE_INFINITY;
  return { left: x, top: y, right: x + placementWidth(styles, w.doc.tokens), bottom: y + height };
}

function overlap(a: ReturnType<typeof box>, b: ReturnType<typeof box>): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** No two artboards of the page overlap. */
function expectNoOverlap(w: W, pageId: string): void {
  const ids = getChildren(w.doc, pageId);
  const pairs: string[] = [];
  for (const [i, a] of ids.entries()) {
    for (const b of ids.slice(i + 1)) if (overlap(box(w, a), box(w, b))) pairs.push(`${a} ${b}`);
  }
  expect(pairs).toEqual([]);
}

/** The HTML of `id`, its root's `data-od-name` set to `name`. */
function html(w: W, id: string, name?: string): string {
  const exported = exportHtml(w.doc, id);
  if (!exported.ok) throw new Error(exported.message);
  if (name === undefined) return exported.html;
  return exported.html.replace(/data-od-name="[^"]*"/, `data-od-name="${name}"`);
}

/** A page with artboard "Home" (390×844) at the origin, holding a card with a title and text. */
function fixture() {
  const w = workspace();
  const pageId = w.page();
  const home = artboard(w, pageId, 390, 844);
  w.ok("insertHtml", {
    parent: home,
    html:
      `<section data-od-name="Card" style="padding: 16px; background-color: #f0f0f0">` +
      `<h1 data-od-name="Title">Hello</h1><p>Body</p></section>`,
  });
  return { w, pageId, home };
}

describe("createVariants", () => {
  test("three variants: the same HTML as the original but for their names, distinct IDs, after it in page order", () => {
    const { w, pageId, home } = fixture();
    const later = artboard(w, pageId, 200, 200, "Later");
    const nodeIds = variants(w, { artboardId: home, count: 3 });
    expect(nodeIds).toHaveLength(3);
    expect(new Set([home, ...nodeIds]).size).toBe(4);
    expect(getChildren(w.doc, pageId)).toEqual([home, ...nodeIds, later]);
    expect(nodeIds.map((id) => w.doc.nodes[id]?.name)).toEqual([
      "Home · Variant 1",
      "Home · Variant 2",
      "Home · Variant 3",
    ]);
    expect(nodeIds.map((id, i) => w.doc.nodes[id]?.name === variantName("Home", i + 1))).toEqual([
      true,
      true,
      true,
    ]);
    for (const id of nodeIds) expect(html(w, id, "Home")).toBe(html(w, home));
    // Every node inside is copied: the original's four, four times, and "Later".
    expect(Object.keys(w.doc.nodes)).toHaveLength(4 * 4 + 1);
  });

  test("with `names`, each variant takes its own; named as the original, it exports identically", () => {
    const { w, home } = fixture();
    const named = variants(w, { artboardId: home, count: 2, names: ["Bold", "Calm"] });
    expect(named.map((id) => w.doc.nodes[id]?.name)).toEqual(["Bold", "Calm"]);
    const [same = ""] = variants(w, { artboardId: home, count: 1, names: ["Home"] });
    expect(html(w, same)).toBe(html(w, home));
  });

  test("the variants go side by side right of the original, on its row, without overlapping", () => {
    const { w, pageId, home } = fixture();
    place(w, home, 100, 50);
    const nodeIds = variants(w, { artboardId: home, count: MAX_VARIANTS });
    const step = 390 + ARTBOARD_GAP_PX;
    expect(nodeIds.map((id) => artboardPosition(w.doc, id))).toEqual(
      nodeIds.map((_, i) => ({ x: 100 + step * (i + 1), y: 50 })),
    );
    expectNoOverlap(w, pageId);
  });

  test("an artboard on the row is stepped over; one on another row is not", () => {
    const { w, pageId, home } = fixture();
    // On the row, right after the original: the variants go past it.
    const near = artboard(w, pageId, 300, 300, "Near");
    place(w, near, 390 + ARTBOARD_GAP_PX, 500);
    // Far below the row, gap included: ignored.
    const below = artboard(w, pageId, 2000, 100, "Below");
    place(w, below, 0, 844 + ARTBOARD_GAP_PX);
    const nodeIds = variants(w, { artboardId: home, count: 2 });
    const start = 390 + ARTBOARD_GAP_PX + 300 + ARTBOARD_GAP_PX;
    expect(nodeIds.map((id) => artboardPosition(w.doc, id))).toEqual([
      { x: start, y: 0 },
      { x: start + 390 + ARTBOARD_GAP_PX, y: 0 },
    ]);
    expectNoOverlap(w, pageId);
  });

  test("a row that fits in the space before the next artboard goes there", () => {
    const { w, pageId, home } = fixture();
    const step = 390 + ARTBOARD_GAP_PX;
    const far = artboard(w, pageId, 100, 100, "Far");
    // Room for two variants and their gaps exactly, not for three.
    place(w, far, step * 3, 0);
    const two = variants(w, { artboardId: home, count: 2 });
    expect(two.map((id) => artboardPosition(w.doc, id)?.x)).toEqual([step, step * 2]);
    expectNoOverlap(w, pageId);
  });

  test("a row that does not fit before the next artboard goes past it", () => {
    const { w, pageId, home } = fixture();
    const step = 390 + ARTBOARD_GAP_PX;
    const far = artboard(w, pageId, 100, 100, "Far");
    place(w, far, step * 3 - 1, 0);
    const two = variants(w, { artboardId: home, count: 2 });
    const start = step * 3 - 1 + 100 + ARTBOARD_GAP_PX;
    expect(two.map((id) => artboardPosition(w.doc, id)?.x)).toEqual([start, start + step]);
    expectNoOverlap(w, pageId);
  });

  test("an artboard of unknown height reaches down without end: one above the row is stepped over", () => {
    const { w, pageId, home } = fixture();
    place(w, home, 0, 5000);
    const tall = w.frame(pageId);
    w.ok("setStyles", {
      nodeIds: [tall],
      declarations: [{ property: "width", value: "100px" }],
    });
    place(w, tall, 500, 0);
    const [variant = ""] = variants(w, { artboardId: home, count: 1 });
    expect(artboardPosition(w.doc, variant)).toEqual({ x: 600 + ARTBOARD_GAP_PX, y: 5000 });
    expectNoOverlap(w, pageId);
  });

  test("an original of unknown height steps over what lies anywhere below it", () => {
    const w = workspace();
    const pageId = w.page();
    const auto = w.frame(pageId);
    w.ok("setStyles", { nodeIds: [auto], declarations: [{ property: "width", value: "200px" }] });
    const deep = artboard(w, pageId, 100, 100, "Deep");
    place(w, deep, 300, 90_000);
    const [variant = ""] = variants(w, { artboardId: auto, count: 1 });
    expect(artboardPosition(w.doc, variant)).toEqual({ x: 400 + ARTBOARD_GAP_PX, y: 0 });
    expectNoOverlap(w, pageId);
  });

  test("`min-height` above `height` counts", () => {
    const { w, pageId, home } = fixture();
    w.ok("setStyles", {
      nodeIds: [home],
      declarations: [{ property: "min-height", value: "2000px" }],
    });
    const low = artboard(w, pageId, 100, 100, "Low");
    place(w, low, 500, 1500);
    const [variant = ""] = variants(w, { artboardId: home, count: 1 });
    expect(artboardPosition(w.doc, variant)?.x).toBe(600 + ARTBOARD_GAP_PX);
  });

  // Rendered widths worked out by hand from CSS, not from `placementWidth`: each variant must
  // start past the previous one's rendered right edge.
  test.each([
    ["a `min-width` above the width", [["min-width", "600px"]], 600],
    // A new artboard is in border-box (#122): content-box is set.
    [
      "side padding in content-box",
      [
        ["box-sizing", "content-box"],
        ["padding", "0 64px"],
      ],
      390 + 128,
    ],
    [
      "side borders in content-box",
      [
        ["box-sizing", "content-box"],
        ["border", "50px solid red"],
      ],
      390 + 100,
    ],
    [
      "padding and borders with border-box: inside the width",
      [
        ["box-sizing", "border-box"],
        ["padding", "0 64px"],
        ["border", "50px solid red"],
      ],
      390,
    ],
    [
      "a `min-width` in border-box with padding",
      [
        ["box-sizing", "border-box"],
        ["padding", "0 64px"],
        ["min-width", "100px"],
      ],
      390,
    ],
  ] as const)("no overlap with %s", (_, declarations, rendered) => {
    const { w, home } = fixture();
    w.ok("setStyles", {
      nodeIds: [home],
      declarations: declarations.map(([property, value]) => ({ property, value })),
    });
    const nodeIds = variants(w, { artboardId: home, count: 2 });
    const xs = [home, ...nodeIds].map((id) => artboardPosition(w.doc, id)?.x ?? Number.NaN);
    for (let i = 1; i < xs.length; i++) {
      expect(xs[i] as number).toBeGreaterThanOrEqual((xs[i - 1] as number) + rendered);
    }
  });

  test("no overlap with a width token wider in another mode", () => {
    const { w, home } = fixture();
    w.ok("setToken", { name: "--board", type: "dimension", value: "390px" });
    w.ok("addMode", { name: "wide" });
    w.ok("setToken", { name: "--board", type: "dimension", value: "750px", mode: "wide" });
    w.ok("setStyles", {
      nodeIds: [home],
      declarations: [{ property: "width", value: "var(--board)" }],
    });
    const nodeIds = variants(w, { artboardId: home, count: 2 });
    const xs = [home, ...nodeIds].map((id) => artboardPosition(w.doc, id)?.x ?? Number.NaN);
    for (let i = 1; i < xs.length; i++) {
      expect(xs[i] as number).toBeGreaterThanOrEqual((xs[i - 1] as number) + 750);
    }
  });

  test.each(["100%", "0px"])(
    "a width token unreadable in another mode (%s) keeps the widths the other modes give",
    (other) => {
      const { w, home } = fixture();
      w.ok("setToken", { name: "--board", type: "dimension", value: "750px" });
      w.ok("addMode", { name: "fluid" });
      w.ok("setToken", { name: "--board", type: "dimension", value: other, mode: "fluid" });
      w.ok("setStyles", {
        nodeIds: [home],
        declarations: [{ property: "width", value: "var(--board)" }],
      });
      const nodeIds = variants(w, { artboardId: home, count: 2 });
      const xs = [home, ...nodeIds].map((id) => artboardPosition(w.doc, id)?.x ?? Number.NaN);
      for (let i = 1; i < xs.length; i++) {
        expect(xs[i] as number).toBeGreaterThanOrEqual((xs[i - 1] as number) + 750);
      }
    },
  );

  test("a height unreadable in one mode reaches down without end", () => {
    const { w, pageId, home } = fixture();
    w.ok("setToken", { name: "--tall", type: "dimension", value: "844px" });
    w.ok("addMode", { name: "fluid" });
    w.ok("setToken", { name: "--tall", type: "dimension", value: "100%", mode: "fluid" });
    w.ok("setStyles", {
      nodeIds: [home],
      declarations: [{ property: "height", value: "var(--tall)" }],
    });
    // Far below the default mode's height, right of the original: in the row after all.
    const deep = artboard(w, pageId, 100, 100, "Deep");
    place(w, deep, 390 + ARTBOARD_GAP_PX, 50_000);
    const [variant = ""] = variants(w, { artboardId: home, count: 1 });
    expect(artboardPosition(w.doc, variant)?.x).toBe(390 + ARTBOARD_GAP_PX + 100 + ARTBOARD_GAP_PX);
  });

  test("`names` is read by index: a custom iterator cannot hide an invalid name", () => {
    const { w, home } = fixture();
    const names: unknown[] = ["One", 42];
    Object.defineProperty(names, Symbol.iterator, {
      value: function* () {
        yield "One";
      },
    });
    w.rejected("createVariants", { artboardId: home, count: 2, names }, "invalid-input");
  });

  test("a row with no room before the coordinate limit is refused, and nothing changes", () => {
    const { w, home } = fixture();
    place(w, home, MAX_COORDINATE - 500, 0);
    w.rejected("createVariants", { artboardId: home, count: 2 }, "rejected", "no room");
  });

  test("`names` is read once: a list that changes after validation, or has holes, is refused", () => {
    const { w, home } = fixture();
    let reads = 0;
    const shifty = ["A"];
    Object.defineProperty(shifty, 0, {
      get: () => (reads++ === 0 ? "A" : 42),
      enumerable: true,
    });
    const result = executeCommand(
      w.doc,
      "createVariants",
      { artboardId: home, count: 1, names: shifty },
      { ids: createIdGenerator("s"), author: { kind: "human" }, time: 0 },
    );
    if (result.ok) {
      const [id = ""] = result.output.nodeIds;
      expect(w.doc.nodes[id]?.name).toBe("A");
    }
    const valid = validateDocument(w.doc);
    expect(valid.ok ? [] : valid.errors).toEqual([]);
    // oxlint-disable-next-line no-sparse-arrays -- a hole is the case under test
    w.rejected("createVariants", { artboardId: home, count: 2, names: [, "B"] }, "invalid-input");
  });

  test("is one history entry: one undo removes every variant, redo brings them back", () => {
    const { w, home } = fixture();
    const session = createSession({ document: w.doc, sessionSuffix: "u" });
    const before = serializeDocument(w.doc);
    const result = session.execute(
      "createVariants",
      { artboardId: home, count: 3 },
      { author: { kind: "agent", id: "a" }, time: 0 },
    );
    expect(result.ok).toBe(true);
    const after = serializeDocument(w.doc);
    session.undo();
    expect(serializeDocument(w.doc)).toBe(before);
    session.redo();
    expect(serializeDocument(w.doc)).toBe(after);
  });

  test.each([
    ["no `count`", { names: ["A"] }, "invalid-input", undefined],
    ["`count` 0", { count: 0 }, "invalid-input", "from 1 to 6"],
    ["`count` past the most", { count: MAX_VARIANTS + 1 }, "invalid-input", "from 1 to 6"],
    ["a fractional `count`", { count: 1.5 }, "invalid-input", "integer"],
    ["`count` as text", { count: "2" }, "invalid-input", "integer"],
    ["fewer names than variants", { count: 2, names: ["A"] }, "invalid-input", "as many"],
    ["`names` not a list", { count: 1, names: "A" }, "invalid-input", "as many"],
    ["an empty name", { count: 2, names: ["A", ""] }, "invalid-input", "non-empty"],
    ["a name with a newline", { count: 1, names: ["A\nB"] }, "invalid-input", "control"],
    ["an unknown argument", { count: 1, parent: "p" }, "invalid-input", undefined],
  ])("refuses %s", (_, extra, reason, message) => {
    const { w, home } = fixture();
    w.rejected("createVariants", { artboardId: home, ...extra }, reason, message);
  });

  test("refuses an unknown node, a node inside an artboard and a page", () => {
    const { w, pageId, home } = fixture();
    const card = getChildren(w.doc, home)[0] as string;
    w.rejected("createVariants", { artboardId: "zz", count: 1 }, "rejected", "is not a node");
    w.rejected("createVariants", { artboardId: card, count: 1 }, "rejected", "not an artboard");
    w.rejected("createVariants", { artboardId: pageId, count: 1 }, "rejected", "is a page");
    w.rejected("createVariants", { artboardId: 3, count: 1 }, "invalid-input", "must be an ID");
  });
});
