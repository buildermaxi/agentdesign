import { describe, expect, test } from "bun:test";
import { getChildren, type NodeId } from "@opendesign/core";
import type { Rect } from "../src/camera.ts";
import { type HitNode, hitTest, hitTrees, marqueeHits, paintOrder } from "../src/hit-test.ts";
import {
  artboardOf,
  clickTarget,
  escapeSelection,
  pageOf,
  pruneSelection,
  selectAll,
  toggle,
  union,
} from "../src/selection.ts";
import { editor } from "./helpers.ts";

/** A hit node of 10 × 10 at the origin, clipping nothing. */
function hitNode(id: string, positioned: boolean, children: HitNode[] = []): HitNode {
  return {
    id,
    box: { x: 0, y: 0, width: 10, height: 10 },
    positioned,
    context: false,
    zIndex: null,
    visible: true,
    shape: null,
    clipX: false,
    clipY: false,
    children,
  };
}

/** A box 10 high at the top, from `x`, `width` wide. */
function strip(x: number, width: number): Rect {
  return { x, y: 0, width, height: 10 };
}

/**
 * Page "Page" > artboard A > [Card > [Inner, Abs (absolute, overflowing Card)], Late (over Card),
 * Clip (overflow hidden) > Over (wider than Clip), Locked (locked) > UnderLocked, Hidden (hidden)],
 * and artboard B > Solo. A second page with artboard C. Boxes are given, not laid out.
 */
function fixture() {
  const { doc, execute } = editor();
  const page = execute("createPage", { name: "Page" }).output.pageId as string;
  const other = execute("createPage", { name: "Other" }).output.pageId as string;
  const a = execute("createArtboard", { pageId: page, name: "A", width: 400, height: 300 }).output
    .nodeId as string;
  execute("insertHtml", {
    parent: a,
    html:
      `<div data-od-name="Card"><div data-od-name="Inner"></div>` +
      `<div data-od-name="Abs" style="position: absolute"></div></div>` +
      `<div data-od-name="Late"></div>` +
      `<div data-od-name="Clip" style="overflow: hidden"><div data-od-name="Over"></div></div>` +
      `<div data-od-name="Locked" data-od-locked="true"><div data-od-name="UnderLocked"></div></div>` +
      `<div data-od-name="Hidden" data-od-hidden="true"></div>`,
  });
  const b = execute("createArtboard", { pageId: page, name: "B", width: 200, height: 200 }).output
    .nodeId as string;
  execute("insertHtml", { parent: b, html: `<div data-od-name="Solo"></div>` });
  execute("createArtboard", { pageId: other, name: "C", width: 100, height: 100 });
  const id = (name: string): NodeId => {
    const found = Object.entries(doc.nodes).find(([, node]) => node.name === name);
    if (found === undefined) throw new Error(`No node ${name}.`);
    return found[0];
  };
  const boxes = new Map<NodeId, Rect>(
    (
      [
        ["A", [0, 0, 400, 300]],
        ["Card", [40, 40, 200, 120]],
        ["Inner", [40, 40, 80, 40]],
        ["Abs", [200, 140, 60, 60]],
        ["Late", [100, 100, 50, 50]],
        ["Clip", [40, 180, 100, 50]],
        ["Over", [40, 180, 300, 50]],
        ["Locked", [300, 20, 80, 80]],
        ["UnderLocked", [300, 20, 80, 80]],
        ["Hidden", [0, 0, 400, 300]],
        ["B", [480, 0, 200, 200]],
        ["Solo", [500, 20, 50, 50]],
      ] as const
    ).map(([name, [x, y, width, height]]) => [id(name), { x, y, width, height }]),
  );
  return { doc, page, other, id, boxes, execute };
}

describe("hit-testing", () => {
  const f = fixture();
  const trees = hitTrees(f.doc, f.page, f.boxes);
  const marquee = (x: number, y: number, width: number, height: number) =>
    marqueeHits(trees, { x, y, width, height }).map((id) => f.doc.nodes[id]?.name);
  const entries = paintOrder(trees);
  const names = (path: readonly NodeId[] | null) =>
    path === null ? null : path.map((id) => f.doc.nodes[id]?.name);

  test("hidden and locked nodes are left out with what they hold", () => {
    expect(entries.map((entry) => f.doc.nodes[entry.id]?.name)).toEqual([
      "A",
      "Card",
      "Inner",
      "Late",
      "Clip",
      "Over",
      // Positioned: after the normal flow of its stacking context.
      "Abs",
      "B",
      "Solo",
    ]);
  });

  test.each([
    [{ x: 50, y: 50 }, ["A", "Card", "Inner"]],
    [{ x: 200, y: 60 }, ["A", "Card"]],
    // A later sibling paints over an earlier one.
    [{ x: 110, y: 110 }, ["A", "Late"]],
    // A positioned node paints over the normal flow.
    [{ x: 205, y: 145 }, ["A", "Card", "Abs"]],
    // Outside its parent's box, overflow visible: still hit.
    [{ x: 250, y: 190 }, ["A", "Card", "Abs"]],
    [{ x: 60, y: 200 }, ["A", "Clip", "Over"]],
    // Clipped by its parent's overflow: the artboard is under it.
    [{ x: 200, y: 200 }, ["A"]],
    // Locked: what is under it.
    [{ x: 320, y: 40 }, ["A"]],
    [{ x: 510, y: 30 }, ["B", "Solo"]],
    [{ x: 600, y: 150 }, ["B"]],
    [{ x: 440, y: 10 }, null],
    [{ x: -1, y: 10 }, null],
  ])("at %j: %j", (point, expected) => {
    expect(names(hitTest(entries, point))).toEqual(expected);
  });

  test("an edge belongs to one box: left and top in, right and bottom out", () => {
    expect(names(hitTest(entries, { x: 40, y: 40 }))).toEqual(["A", "Card", "Inner"]);
    expect(names(hitTest(entries, { x: 120, y: 60 }))).toEqual(["A", "Card"]);
  });

  test("a node with no box is left out, and so is its subtree", () => {
    const boxes = new Map(f.boxes);
    boxes.delete(f.id("Card"));
    const without = paintOrder(hitTrees(f.doc, f.page, boxes));
    expect(without.map((entry) => entry.id)).not.toContain(f.id("Inner"));
    expect(names(hitTest(without, { x: 50, y: 50 }))).toEqual(["A"]);
  });

  test("a positioned node inside a positioned one paints with it, before later siblings' positioned nodes", () => {
    const { doc, execute } = editor();
    const page = execute("createPage", { name: "P" }).output.pageId as string;
    const board = execute("createArtboard", { pageId: page, name: "Z", width: 10, height: 10 })
      .output.nodeId as string;
    execute("insertHtml", {
      parent: board,
      html:
        `<div data-od-name="P1" style="position: relative"><div data-od-name="P1a" style="position: absolute"></div>` +
        `<div data-od-name="P1b"></div></div>` +
        `<div data-od-name="P2" style="position: relative"></div><div data-od-name="Flow"></div>`,
    });
    const all = new Map<NodeId, Rect>(
      Object.keys(doc.nodes).map((id) => [id, { x: 0, y: 0, width: 10, height: 10 }]),
    );
    const order = paintOrder(hitTrees(doc, page, all)).map((entry) => doc.nodes[entry.id]?.name);
    expect(order).toEqual(["Z", "Flow", "P1", "P1b", "P1a", "P2"]);
  });

  test("a deep tree does not overflow the stack", () => {
    const { doc, execute } = editor();
    const page = execute("createPage", { name: "P" }).output.pageId as string;
    const board = execute("createArtboard", { pageId: page, name: "Z", width: 10, height: 10 })
      .output.nodeId as string;
    execute("insertHtml", {
      parent: board,
      html: "<div>".repeat(3000) + "</div>".repeat(3000),
    });
    const all = new Map<NodeId, Rect>(
      Object.keys(doc.nodes).map((id) => [id, { x: 0, y: 0, width: 10, height: 10 }]),
    );
    const order = paintOrder(hitTrees(doc, page, all));
    expect(order).toHaveLength(Object.keys(doc.nodes).length);
    expect(hitTest(order, { x: 1, y: 1 })).toHaveLength(Object.keys(doc.nodes).length);
  });

  test("positioned nodes paint in tree order, even one inside a static wrapper before another", () => {
    // Board > [Wrapper (static) > Red (absolute), Blue (absolute)]: Blue is painted last.
    const board = hitNode("Board", false, [
      hitNode("Wrapper", false, [hitNode("Red", true)]),
      hitNode("Blue", true),
    ]);
    expect(paintOrder([board]).map((entry) => entry.id)).toEqual([
      "Board",
      "Wrapper",
      "Red",
      "Blue",
    ]);
    expect(hitTest(paintOrder([board]), { x: 5, y: 5 })).toEqual(["Board", "Blue"]);
  });

  test("a marquee does not select a child its artboard clips away", () => {
    const board: HitNode = {
      id: "Board",
      box: strip(0, 100),
      positioned: false,
      context: false,
      zIndex: null,
      visible: true,
      shape: null,
      clipX: true,
      clipY: false,
      children: [
        {
          id: "Out",
          box: strip(150, 20),
          positioned: true,
          context: false,
          zIndex: null,
          visible: true,
          shape: null,
          clipX: false,
          clipY: false,
          children: [],
        },
        {
          id: "Edge",
          box: strip(90, 40),
          positioned: true,
          context: false,
          zIndex: null,
          visible: true,
          shape: null,
          clipX: false,
          clipY: false,
          children: [],
        },
      ],
    };
    // Over what shows of Edge, and the part of Out the clip hides: only Edge.
    expect(marqueeHits([board], { x: 95, y: -5, width: 100, height: 20 })).toEqual(["Edge"]);
    expect(marqueeHits([board], { x: 120, y: -5, width: 100, height: 20 })).toEqual([]);
  });

  test("a marquee selects the artboards it holds whole, else the children it touches", () => {
    expect(marquee(-10, -10, 420, 320)).toEqual(["A"]);
    expect(marquee(-10, -10, 800, 320)).toEqual(["A", "B"]);
    // Over part of A: its children it touches, never a locked or hidden one.
    expect(marquee(30, 90, 400, 30)).toEqual(["Card", "Late"]);
    expect(marquee(290, 10, 20, 20)).toEqual([]);
    expect(marquee(30, 90, 470, 30)).toEqual(["Card", "Late"]);
    expect(marquee(30, 30, 480, 30)).toEqual(["Card", "Solo"]);
    expect(marquee(420, 10, 30, 30)).toEqual([]);
  });
});

describe("selection rules", () => {
  const f = fixture();
  const path = [f.id("A"), f.id("Card"), f.id("Inner")];

  test("a click takes the outermost node, the artboard when on nothing inside it", () => {
    expect(clickTarget(path, [], "outermost")).toBe(f.id("Card"));
    expect(clickTarget([f.id("A")], [], "outermost")).toBe(f.id("A"));
  });

  test("the modifier takes the deepest node", () => {
    expect(clickTarget(path, [], "deepest")).toBe(f.id("Inner"));
  });

  test("a double click goes one level below the selected node on the path", () => {
    expect(clickTarget(path, [f.id("Card")], "deeper")).toBe(f.id("Inner"));
    expect(clickTarget(path, [f.id("A")], "deeper")).toBe(f.id("Card"));
    // At the bottom already: it stays.
    expect(clickTarget(path, [f.id("Inner")], "deeper")).toBe(f.id("Inner"));
    // Nothing selected on this path: the outermost.
    expect(clickTarget(path, [f.id("Solo")], "deeper")).toBe(f.id("Card"));
  });

  test("Shift adds and removes", () => {
    expect(toggle([f.id("Card")], f.id("Late"))).toEqual([f.id("Card"), f.id("Late")]);
    expect(toggle([f.id("Card"), f.id("Late")], f.id("Card"))).toEqual([f.id("Late")]);
    expect(union([f.id("Card")], [f.id("Late"), f.id("Card")])).toEqual([
      f.id("Card"),
      f.id("Late"),
    ]);
  });

  test("Escape goes to the parent, skipping a locked one, then clears", () => {
    expect(escapeSelection(f.doc, [f.id("Inner"), f.id("Abs")])).toEqual([f.id("Card")]);
    expect(escapeSelection(f.doc, [f.id("Card")])).toEqual([f.id("A")]);
    expect(escapeSelection(f.doc, [f.id("A")])).toEqual([]);
    // UnderLocked's parent is locked: the artboard.
    expect(escapeSelection(f.doc, [f.id("UnderLocked")])).toEqual([f.id("A")]);
  });

  test("select all takes the selectable children of the current parent, or the artboards", () => {
    expect(selectAll(f.doc, [f.id("Late")], f.page)).toEqual(
      ["Card", "Late", "Clip"].map((name) => f.id(name)),
    );
    expect(selectAll(f.doc, [], f.page)).toEqual(getChildren(f.doc, f.page));
  });

  test("deleted nodes, and nodes on another page, leave the selection", () => {
    const g = fixture();
    const selected = [g.id("Card"), g.id("Solo"), g.id("Inner")];
    expect(pruneSelection(g.doc, selected, g.page)).toBe(selected);
    g.execute("deleteNodes", { nodeIds: [g.id("Card")] });
    expect(pruneSelection(g.doc, selected, g.page)).toEqual([g.id("Solo")]);
    expect(pruneSelection(g.doc, selected, g.other)).toEqual([]);
    expect(pruneSelection(g.doc, selected, null)).toEqual([]);
  });

  test("a node hidden or locked, itself or by an ancestor, leaves the selection", () => {
    const g = fixture();
    const selected = [g.id("Inner"), g.id("Late"), g.id("Solo")];
    g.execute("setNodeProps", { nodeIds: [g.id("Card")], locked: true });
    g.execute("setNodeProps", { nodeIds: [g.id("Late")], hidden: true });
    expect(pruneSelection(g.doc, selected, g.page)).toEqual([g.id("Solo")]);
  });

  test("a node's artboard and page", () => {
    expect(artboardOf(f.doc, f.id("Inner"))).toBe(f.id("A"));
    expect(artboardOf(f.doc, f.id("A"))).toBe(f.id("A"));
    expect(artboardOf(f.doc, "zz-z")).toBeNull();
    expect(pageOf(f.doc, f.id("Solo"))).toBe(f.page);
  });
});

/**
 * An artboard holding `html`, every node's box the same 10 × 10 square unless `boxes` says
 * otherwise, and what a click at the square's middle hits, by name.
 */
function stacked(html: string, setup?: (execute: ReturnType<typeof editor>["execute"]) => void) {
  const { doc, execute } = editor();
  setup?.(execute);
  const page = execute("createPage", { name: "P" }).output.pageId as string;
  const board = execute("createArtboard", { pageId: page, name: "Board", width: 10, height: 10 })
    .output.nodeId as string;
  execute("insertHtml", { parent: board, html });
  const square = { x: 0, y: 0, width: 10, height: 10 };
  const all = new Map<NodeId, Rect>(Object.keys(doc.nodes).map((id) => [id, square]));
  const entries = paintOrder(hitTrees(doc, page, all));
  const name = (id: NodeId) => doc.nodes[id]?.name;
  return {
    order: entries.map((entry) => name(entry.id)),
    top: hitTest(entries, { x: 5, y: 5 })?.map(name) ?? null,
  };
}

const red = (style: string) => `<div data-od-name="Red" style="${style}"></div>`;
const blue = (style: string) => `<div data-od-name="Blue" style="${style}"></div>`;

describe("stacking levels and visibility (#240)", () => {
  test("a higher z-index paints over a later sibling", () => {
    const { top } = stacked(
      `<div data-od-name="Row" style="position: relative">` +
        red("position: relative; z-index: 10") +
        blue("position: relative; z-index: 1") +
        `</div>`,
    );
    expect(top).toEqual(["Board", "Row", "Red"]);
  });

  test("a negative z-index paints under the normal flow of its stacking context", () => {
    const { order, top } = stacked(
      `<div data-od-name="Context" style="position: relative; z-index: 0">` +
        red("") +
        blue("position: relative; z-index: -1") +
        `</div>`,
    );
    expect(order).toEqual(["Board", "Context", "Blue", "Red"]);
    expect(top).toEqual(["Board", "Context", "Red"]);
  });

  test("a z-index counts only inside its stacking context", () => {
    // A (z 1) holds A1 (z 100); B (z 2) is over both, A1's 100 is only compared inside A.
    const { top } = stacked(
      `<div data-od-name="A" style="position: relative; z-index: 1">` +
        `<div data-od-name="A1" style="position: relative; z-index: 100"></div></div>` +
        `<div data-od-name="B" style="position: relative; z-index: 2"></div>`,
    );
    expect(top).toEqual(["Board", "B"]);
  });

  test("a positioned node with z-index auto lets what it holds stack in its parent's context", () => {
    // P (auto) holds P1 (z 5); Q (z 2) is later but under P1.
    const { top } = stacked(
      `<div data-od-name="P" style="position: relative">` +
        `<div data-od-name="P1" style="position: relative; z-index: 5"></div></div>` +
        `<div data-od-name="Q" style="position: relative; z-index: 2"></div>`,
    );
    expect(top).toEqual(["Board", "P", "P1"]);
  });

  test("a z-index on a static node is ignored, unless it is a flex or grid item", () => {
    // A new artboard lays out its children as flex items: a block row holds these.
    const block = stacked(`<div data-od-name="Row">` + red("z-index: 10") + blue("") + `</div>`);
    expect(block.top).toEqual(["Board", "Row", "Blue"]);
    for (const display of ["flex", "inline-flex", "grid", "inline-grid"]) {
      const { top } = stacked(
        `<div data-od-name="Row" style="display: ${display}">` +
          red("z-index: 10") +
          blue("") +
          `</div>`,
      );
      expect(top).toEqual(["Board", "Row", "Red"]);
    }
  });

  test.each([
    "transform: translate(0, 0)",
    "translate: 1px",
    "rotate: 1deg",
    "scale: 2",
    "filter: blur(0px)",
    "backdrop-filter: blur(1px)",
    "opacity: 0.9",
    "opacity: 90%",
    "mix-blend-mode: multiply",
    "clip-path: inset(1px)",
  ])("a stacking context in the flow (%s) paints over later flow", (style) => {
    expect(stacked(red(style) + blue("")).top).toEqual(["Board", "Red"]);
  });

  test("an opacity of 1 makes no stacking context", () => {
    expect(stacked(red("opacity: 1") + blue("")).top).toEqual(["Board", "Blue"]);
  });

  test("a z-index from a token stacks as its value", () => {
    const { top } = stacked(
      red("position: relative; z-index: var(--z)") + blue("position: relative; z-index: 1"),
      (execute) => execute("setToken", { name: "--z", type: "number", value: "10" }),
    );
    expect(top).toEqual(["Board", "Red"]);
  });

  test.each(["hidden", "collapse"])("a node with visibility %s is not hit", (value) => {
    expect(stacked(red("") + blue(`visibility: ${value}`)).top).toEqual(["Board", "Red"]);
  });

  test("a visible node inside a hidden one is hit, the hidden one around it is not", () => {
    const html =
      `<div data-od-name="Shown"></div>` +
      `<div data-od-name="Hidden" style="visibility: hidden">` +
      `<div data-od-name="Inside"></div>` +
      `<div data-od-name="Back" style="visibility: visible"></div></div>`;
    const { order, top } = stacked(html);
    // Inside inherits hidden; Back overrides it.
    expect(order).toEqual(["Board", "Shown", "Back"]);
    expect(top).toEqual(["Board", "Hidden", "Back"]);
  });

  test("flex and grid items paint in the order `order` gives them", () => {
    const { top } = stacked(
      `<div data-od-name="Row" style="display: flex">` + red("order: 1") + blue("") + `</div>`,
    );
    expect(top).toEqual(["Board", "Row", "Red"]);
  });
});

describe("stacking: review of #254", () => {
  test("an absolutely positioned child of a flex or grid container paints as `order: 0`", () => {
    for (const display of ["flex", "grid"]) {
      const { top } = stacked(
        `<div data-od-name="Row" style="display: ${display}">` +
          red("position: absolute; order: 1") +
          blue("position: absolute") +
          `</div>`,
      );
      expect(top).toEqual(["Board", "Row", "Blue"]);
    }
  });

  test("an artboard makes no stacking context: a negative z-index paints under its background", () => {
    expect(stacked(red("position: relative; z-index: -1")).top).toEqual(["Board"]);
    // Inside a real stacking context, it stays over that context's background.
    const { top } = stacked(
      `<div data-od-name="Wrap" style="opacity: 0.99">` +
        red("position: relative; z-index: -1") +
        `</div>`,
    );
    expect(top).toEqual(["Board", "Wrap", "Red"]);
  });

  test("an artboard that makes a stacking context keeps a negative z-index over its background", () => {
    const { doc, execute } = editor();
    const page = execute("createPage", { name: "P" }).output.pageId as string;
    const board = execute("createArtboard", {
      pageId: page,
      name: "Board",
      width: 10,
      height: 10,
      style: "opacity: 0.5",
    }).output.nodeId as string;
    execute("insertHtml", { parent: board, html: red("position: relative; z-index: -1") });
    const square = { x: 0, y: 0, width: 10, height: 10 };
    const all = new Map<NodeId, Rect>(Object.keys(doc.nodes).map((id) => [id, square]));
    const path = hitTest(paintOrder(hitTrees(doc, page, all)), { x: 5, y: 5 });
    expect(path?.map((id) => doc.nodes[id]?.name)).toEqual(["Board", "Red"]);
  });

  test.each([
    // The shape keeps its left 2 px of 10: the point at 5 is cut away.
    ["inset(0 8px 0 0)", ["Board", "Blue"]],
    ["inset(0 80% 0 0)", ["Board", "Blue"]],
    ["circle(2px at 0 0)", ["Board", "Blue"]],
    ["ellipse(2px 2px at left top)", ["Board", "Blue"]],
    ["polygon(0 0, 2px 0, 2px 2px)", ["Board", "Blue"]],
    // The shape holds the point.
    ["inset(1px)", ["Board", "Red"]],
    ["circle(50%)", ["Board", "Red"]],
    ["circle()", ["Board", "Red"]],
    ["polygon(0 0, 100% 0, 100% 100%, 0 100%)", ["Board", "Red"]],
  ])("a `clip-path: %s` is hit only where its shape can show", (shape, expected) => {
    expect(stacked(red(`clip-path: ${shape}`) + blue("")).top).toEqual(expected);
  });

  test("a clip-path clips what the node holds too", () => {
    const { top } = stacked(
      `<div data-od-name="Shape" style="clip-path: inset(0 8px 0 0)">${red("")}</div>` + blue(""),
    );
    expect(top).toEqual(["Board", "Blue"]);
  });

  test("a z-index, an opacity and an order computed with calc() are read as their value", () => {
    expect(
      stacked(
        red("position: relative; z-index: 1") + blue("position: relative; z-index: calc(9 + 1)"),
      ).top,
    ).toEqual(["Board", "Blue"]);
    expect(
      stacked(
        red("position: relative; z-index: calc(2 * (3 - 1))") +
          blue("position: relative; z-index: 3"),
      ).top,
    ).toEqual(["Board", "Red"]);
    // An opacity of 1 makes no stacking context.
    expect(stacked(red("opacity: calc(1)") + blue("")).top).toEqual(["Board", "Blue"]);
    expect(stacked(red("opacity: calc(0.5 + 0.1)") + blue("")).top).toEqual(["Board", "Red"]);
    const { top } = stacked(
      `<div data-od-name="Row" style="display: flex">` +
        red("order: calc(2 - 1)") +
        blue("") +
        `</div>`,
    );
    expect(top).toEqual(["Board", "Row", "Red"]);
  });

  test("a stacking context of 1,000,000 nodes paints without a stack overflow", () => {
    const children = Array.from({ length: 1_000_000 }, (_, i) => ({
      id: `n${i}`,
      box: { x: 0, y: 0, width: 10, height: 10 },
      positioned: false,
      context: false,
      zIndex: null,
      visible: true,
      shape: null,
      clipX: false,
      clipY: false,
      children: [],
    }));
    const board: HitNode = { ...children[0]!, id: "Board", children };
    expect(paintOrder([board])).toHaveLength(1_000_001);
  });
});
