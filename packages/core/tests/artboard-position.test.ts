import { describe, expect, test } from "bun:test";
import {
  ARTBOARD_FALLBACK_WIDTH_PX,
  ARTBOARD_GAP_PX,
  artboardPosition,
  createIdGenerator,
  createSession,
  executeCommand,
  getChildren,
  isArtboard,
  MAX_COORDINATE,
  type MeasuredWidths,
  serializeDocument,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

function artboard(w: ReturnType<typeof workspace>, pageId: string, width: number, height = 100) {
  return w.ok<{ nodeId: string }>("createArtboard", { pageId, name: "Board", width, height }).output
    .nodeId;
}

describe("artboard positions", () => {
  test("createArtboard places a new artboard right of the page's artboards, at the last one's top", () => {
    const w = workspace();
    const pageId = w.page();
    const first = artboard(w, pageId, 390);
    expect(artboardPosition(w.doc, first)).toEqual({ x: 0, y: 0 });
    const second = artboard(w, pageId, 200);
    expect(artboardPosition(w.doc, second)).toEqual({ x: 390 + ARTBOARD_GAP_PX, y: 0 });
    // Right of the rightmost edge, wherever it is, at the top of the last artboard in page order.
    w.ok("setArtboardPositions", {
      positions: [
        { nodeId: first, x: 2000, y: 50 },
        { nodeId: second, x: -300, y: 700 },
      ],
    });
    const third = artboard(w, pageId, 100);
    expect(artboardPosition(w.doc, third)).toEqual({ x: 2390 + ARTBOARD_GAP_PX, y: 700 });
  });

  test("a width placement cannot read counts the fallback width", () => {
    const w = workspace();
    const pageId = w.page();
    const auto = w.frame(pageId);
    const next = artboard(w, pageId, 100);
    expect(artboardPosition(w.doc, auto)).toEqual({ x: 0, y: 0 });
    expect(artboardPosition(w.doc, next)).toEqual({
      x: ARTBOARD_FALLBACK_WIDTH_PX + ARTBOARD_GAP_PX,
      y: 0,
    });
  });

  test("a node moved onto a page becomes an artboard, placed; moved into a frame, it loses its position", () => {
    const w = workspace();
    const pageId = w.page();
    const board = artboard(w, pageId, 300);
    const child = w.frame(board);
    w.ok("setStyles", { nodeIds: [child], declarations: [{ property: "width", value: "50px" }] });
    expect(isArtboard(w.doc, child)).toBe(false);
    expect(artboardPosition(w.doc, child)).toBeNull();

    w.ok("moveNodes", { nodeIds: [child], parent: pageId });
    expect(isArtboard(w.doc, child)).toBe(true);
    expect(artboardPosition(w.doc, child)).toEqual({ x: 300 + ARTBOARD_GAP_PX, y: 0 });

    w.ok("moveNodes", { nodeIds: [child], parent: board });
    expect(w.doc.relations[child]).toEqual({ parent: board, sortKey: expect.any(String) });
  });

  test("an artboard moved into a frame stops being one; undo puts it back where it was", () => {
    const w = workspace();
    const pageId = w.page();
    const a = artboard(w, pageId, 300);
    const b = artboard(w, pageId, 300);
    w.ok("setArtboardPositions", { positions: [{ nodeId: b, x: 12.5, y: 900 }] });
    const session = createSession({ document: w.doc, sessionSuffix: "u" });
    const before = serializeDocument(w.doc);
    const moved = session.execute(
      "moveNodes",
      { nodeIds: [b], parent: a },
      { author: { kind: "human" }, time: 0 },
    );
    expect(moved.ok).toBe(true);
    expect(w.doc.relations[b]?.position).toBeUndefined();
    session.undo();
    expect(serializeDocument(w.doc)).toBe(before);
    expect(artboardPosition(w.doc, b)).toEqual({ x: 12.5, y: 900 });
  });

  test("reordering artboards on their page keeps their positions; moving to another page places them", () => {
    const w = workspace();
    const pageId = w.page();
    const other = w.page();
    const a = artboard(w, pageId, 100);
    const b = artboard(w, pageId, 100);
    const target = artboard(w, other, 500);
    w.ok("moveNodes", { nodeIds: [b], parent: pageId, index: 0 });
    expect(artboardPosition(w.doc, a)).toEqual({ x: 0, y: 0 });
    expect(artboardPosition(w.doc, b)).toEqual({ x: 100 + ARTBOARD_GAP_PX, y: 0 });

    w.ok("moveNodes", { nodeIds: [a, b], parent: other });
    expect(artboardPosition(w.doc, target)).toEqual({ x: 0, y: 0 });
    expect(artboardPosition(w.doc, a)).toEqual({ x: 500 + ARTBOARD_GAP_PX, y: 0 });
    expect(artboardPosition(w.doc, b)).toEqual({ x: 600 + 2 * ARTBOARD_GAP_PX, y: 0 });
  });

  test("a duplicated artboard goes right of the page's artboards; a duplicated child gets no position", () => {
    const w = workspace();
    const pageId = w.page();
    const a = artboard(w, pageId, 100);
    const child = w.frame(a);
    const copies = w.ok<{ nodeIds: string[] }>("duplicateNodes", { nodeIds: [a, a, child] }).output
      .nodeIds;
    expect(copies.map((id) => artboardPosition(w.doc, id))).toEqual([
      { x: 100 + ARTBOARD_GAP_PX, y: 0 },
      { x: 200 + 2 * ARTBOARD_GAP_PX, y: 0 },
      null,
    ]);
    // Duplicated into a frame, an artboard's copy is not an artboard.
    const nested = w.ok<{ nodeIds: string[] }>("duplicateNodes", {
      nodeIds: [a],
      parent: child,
    }).output.nodeIds[0] as string;
    expect(artboardPosition(w.doc, nested)).toBeNull();
  });

  test("HTML inserted on a page is placed; a replaced artboard's position goes to its first replacement", () => {
    const w = workspace();
    const pageId = w.page();
    const a = artboard(w, pageId, 100);
    const inserted = w.ok<{ nodeIds: string[] }>("insertHtml", {
      parent: pageId,
      html: `<div style="width: 50px"></div><section style="width: 70px"></section>`,
    }).output.nodeIds;
    expect(inserted.map((id) => artboardPosition(w.doc, id))).toEqual([
      { x: 100 + ARTBOARD_GAP_PX, y: 0 },
      { x: 150 + 2 * ARTBOARD_GAP_PX, y: 0 },
    ]);
    w.ok("setArtboardPositions", { positions: [{ nodeId: a, x: -40, y: 300 }] });
    const replaced = w.ok<{ nodeIds: string[] }>("insertHtml", {
      replace: a,
      html: `<div style="width: 10px"></div><div></div>`,
    }).output.nodeIds;
    expect(artboardPosition(w.doc, replaced[0] as string)).toEqual({ x: -40, y: 300 });
    expect(artboardPosition(w.doc, replaced[1] as string)).not.toBeNull();
  });

  test("setArtboardPositions moves artboards, only patching what changes", () => {
    const w = workspace();
    const pageId = w.page();
    const a = artboard(w, pageId, 100);
    const b = artboard(w, pageId, 100);
    const { patches } = w.ok("setArtboardPositions", {
      positions: [
        { nodeId: a, x: 0, y: 0 },
        { nodeId: b, x: 1, y: 2 },
        { nodeId: b, x: 3, y: 4 },
      ],
    });
    expect(patches).toEqual([
      { op: "update", path: ["relations", b, "position"], value: { x: 3, y: 4 } },
    ]);
  });

  test("setArtboardPositions refuses what is not an artboard, and bad coordinates", () => {
    const w = workspace();
    const pageId = w.page();
    const a = artboard(w, pageId, 100);
    const child = w.frame(a);
    w.rejected("setArtboardPositions", { positions: [{ nodeId: child, x: 0, y: 0 }] }, "rejected");
    w.rejected("setArtboardPositions", { positions: [{ nodeId: "9-zz", x: 0, y: 0 }] }, "rejected");
    w.rejected("setArtboardPositions", { positions: [] }, "invalid-input");
    for (const x of [Number.NaN, Infinity, "1", 1_000_001]) {
      w.rejected("setArtboardPositions", { positions: [{ nodeId: a, x, y: 0 }] }, "invalid-input");
    }
    w.rejected(
      "setArtboardPositions",
      { positions: [{ nodeId: a, x: 0, y: 0, z: 0 }] },
      "invalid-input",
    );
  });
});

describe("artboard positions: review of #88", () => {
  test("a move onto a page places what arrives right of the artboards it keeps", () => {
    const w = workspace();
    const pageId = w.page();
    const other = artboard(w, pageId, 100);
    const kept = artboard(w, pageId, 300);
    const child = w.frame(other);
    // `kept`, the rightmost, stays on the page (reordered after `child`); `child` arrives.
    w.ok("moveNodes", { nodeIds: [child, kept], parent: pageId });
    expect(artboardPosition(w.doc, kept)).toEqual({ x: 100 + ARTBOARD_GAP_PX, y: 0 });
    expect(artboardPosition(w.doc, child)).toEqual({
      x: 100 + ARTBOARD_GAP_PX + 300 + ARTBOARD_GAP_PX,
      y: 0,
    });
  });

  test("placement reads `em` through a token, and a font size given by a token", () => {
    const w = workspace();
    const pageId = w.page();
    w.ok("setToken", { name: "--wide", type: "dimension", value: "10em" });
    w.ok("setToken", { name: "--fs", type: "dimension", value: "20px" });
    const tokenWidth = artboard(w, pageId, 100);
    w.ok("setStyles", {
      nodeIds: [tokenWidth],
      declarations: [
        { property: "width", value: "var(--wide)" },
        { property: "font-size", value: "20px" },
      ],
    });
    const tokenSize = artboard(w, pageId, 100);
    w.ok("setStyles", {
      nodeIds: [tokenSize],
      declarations: [
        { property: "width", value: "10em" },
        { property: "font-size", value: "var(--fs)" },
      ],
    });
    // Both are 200 px wide: each next artboard goes right of them.
    w.ok("setArtboardPositions", {
      positions: [
        { nodeId: tokenWidth, x: 0, y: 0 },
        { nodeId: tokenSize, x: 0, y: 500 },
      ],
    });
    const next = artboard(w, pageId, 100);
    expect(artboardPosition(w.doc, next)).toEqual({ x: 200 + ARTBOARD_GAP_PX, y: 500 });
  });

  test("an artboard replaced by several: each next one goes right of the one before", () => {
    const w = workspace();
    const pageId = w.page();
    const board = artboard(w, pageId, 100);
    const { nodeIds } = w.ok<{ nodeIds: string[] }>("insertHtml", {
      replace: board,
      html: '<div style="width: 500px"></div><div style="width: 50px"></div>',
    }).output;
    expect(nodeIds.map((id) => artboardPosition(w.doc, id))).toEqual([
      { x: 0, y: 0 },
      { x: 500 + ARTBOARD_GAP_PX, y: 0 },
    ]);
  });
});

/** A page whose artboards reach `MAX_COORDINATE`: the next slot is past it. */
function fullPage() {
  const w = workspace();
  const pageId = w.page();
  const wide = artboard(w, pageId, MAX_COORDINATE);
  return { w, pageId, wide };
}

describe("artboard positions: no room past MAX_COORDINATE (#117)", () => {
  test("two createArtboard after a 1,000,000 px artboard never give the same position", () => {
    const { w, pageId } = fullPage();
    const placed: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const result = executeCommand(
        w.doc,
        "createArtboard",
        { pageId, name: "Next", width: 100, height: 100 },
        w.context,
      );
      if (result.ok)
        placed.push(artboardPosition(w.doc, (result.output as { nodeId: string }).nodeId));
    }
    expect(new Set(placed.map((p) => JSON.stringify(p))).size).toBe(placed.length);
  });

  test("createArtboard is refused with a reason, and nothing changes", () => {
    const { w, pageId } = fullPage();
    w.rejected(
      "createArtboard",
      { pageId, name: "Next", width: 100, height: 100 },
      "rejected",
      "no room",
    );
  });

  test("a slot right at MAX_COORDINATE is still accepted", () => {
    const w = workspace();
    const pageId = w.page();
    artboard(w, pageId, MAX_COORDINATE - ARTBOARD_GAP_PX);
    const next = artboard(w, pageId, 100);
    expect(artboardPosition(w.doc, next)).toEqual({ x: MAX_COORDINATE, y: 0 });
  });

  test("an artboard widened past the limit by setStyles blocks the next one too", () => {
    const w = workspace();
    const pageId = w.page();
    const board = artboard(w, pageId, 100);
    w.ok("setStyles", {
      nodeIds: [board],
      declarations: [{ property: "width", value: "1000000000px" }],
    });
    w.rejected(
      "createArtboard",
      { pageId, name: "Next", width: 100, height: 100 },
      "rejected",
      "no room",
    );
  });

  test("every other command that places an artboard on the page is refused the same way", () => {
    const { w, pageId, wide } = fullPage();
    const child = w.frame(wide);
    w.rejected(
      "createNode",
      { parent: pageId, type: "Frame", tag: "div", name: "div" },
      "rejected",
      "no room",
    );
    w.rejected("duplicateNodes", { nodeIds: [wide] }, "rejected", "no room");
    w.rejected("duplicateNodes", { nodeIds: [child], parent: pageId }, "rejected", "no room");
    w.rejected("moveNodes", { nodeIds: [child], parent: pageId }, "rejected", "no room");
    w.rejected("insertHtml", { parent: pageId, html: "<div></div>" }, "rejected", "no room");
    // The first replacement takes the replaced artboard's place; the next ones go right of it.
    w.rejected(
      "insertHtml",
      { replace: wide, html: '<div style="width: 1000000px"></div><div></div>' },
      "rejected",
      "no room",
    );
  });

  test("a replacement alone keeps the replaced artboard's place, wherever its edge reaches", () => {
    const { w, wide } = fullPage();
    const [first] = w.ok<{ nodeIds: string[] }>("insertHtml", {
      replace: wide,
      html: '<div style="width: 1000000px"></div>',
    }).output.nodeIds;
    expect(artboardPosition(w.doc, first as string)).toEqual({ x: 0, y: 0 });
  });
});

describe("artboard positions: no room past MAX_COORDINATE, review of #144", () => {
  test("a refusal uses no ID: the next command gets the ID it would have without it", () => {
    for (const [name, input] of [
      ["createArtboard", { name: "Next", width: 100, height: 100 }],
      ["createNode", { type: "Frame", tag: "div", name: "div" }],
    ] as const) {
      const refused = fullPage();
      const twin = fullPage();
      refused.w.rejected(
        name,
        { ...input, [name === "createArtboard" ? "pageId" : "parent"]: refused.pageId },
        "rejected",
        "no room",
      );
      expect(refused.w.page()).toBe(twin.w.page());
    }
  });

  test("when the first slot fits and the second does not, nothing is placed", () => {
    const w = workspace();
    const pageId = w.page();
    const board = artboard(w, pageId, MAX_COORDINATE - ARTBOARD_GAP_PX);
    const one = w.frame(board);
    const two = w.frame(board);
    w.rejected("moveNodes", { nodeIds: [one, two], parent: pageId }, "rejected", "no room");
    w.rejected("duplicateNodes", { nodeIds: [one, two], parent: pageId }, "rejected", "no room");
    w.rejected(
      "insertHtml",
      { parent: pageId, html: "<div></div><div></div>" },
      "rejected",
      "no room",
    );
  });

  test("reordering artboards on a page with no room left keeps their positions", () => {
    const w = workspace();
    const pageId = w.page();
    const small = artboard(w, pageId, 100);
    const wide = artboard(w, pageId, MAX_COORDINATE);
    w.ok("moveNodes", { nodeIds: [wide], parent: pageId, index: 0 });
    expect(getChildren(w.doc, pageId)).toEqual([wide, small]);
    expect(artboardPosition(w.doc, small)).toEqual({ x: 0, y: 0 });
    expect(artboardPosition(w.doc, wide)).toEqual({ x: 100 + ARTBOARD_GAP_PX, y: 0 });
  });
});

describe("explicit positions: createNode, moveNodes and duplicateNodes (review of #144)", () => {
  test("createNode on a page takes `position` instead of being placed, even with no room left", () => {
    const { w, pageId, wide } = fullPage();
    const input = { parent: pageId, type: "Frame", tag: "div", name: "div" };
    const { nodeId } = w.ok<{ nodeId: string }>("createNode", {
      ...input,
      position: { x: 400, y: 120.5 },
    }).output;
    expect(artboardPosition(w.doc, nodeId)).toEqual({ x: 400, y: 120.5 });
    w.rejected(
      "createNode",
      { ...input, parent: wide, position: { x: 0, y: 0 } },
      "rejected",
      "only for a node that goes on a page",
    );
    for (const position of [{ x: MAX_COORDINATE + 1, y: 0 }, { x: 0 }, { x: 0, y: 0, z: 0 }, 3]) {
      w.rejected("createNode", { ...input, position }, "invalid-input", "`position`");
    }
  });

  test("moveNodes onto a page puts each node at its position, even with no room left", () => {
    const { w, pageId, wide } = fullPage();
    const one = w.frame(wide);
    const two = w.frame(wide);
    const positions = [
      { x: 10, y: 2000 },
      { x: 500, y: 2000 },
    ];
    w.ok("moveNodes", { nodeIds: [one, two], parent: pageId, positions });
    expect([one, two].map((id) => artboardPosition(w.doc, id))).toEqual(positions);
    // Already where they are: only the positions change.
    const result = w.ok("moveNodes", {
      nodeIds: [one, two],
      parent: pageId,
      positions: [
        { x: 10, y: 2000 },
        { x: 600, y: 3000 },
      ],
    });
    expect(result.patches).toEqual([
      { op: "update", path: ["relations", two, "position"], value: { x: 600, y: 3000 } },
    ]);
  });

  test("moveNodes refuses positions off a page, or not one per node", () => {
    const { w, pageId, wide } = fullPage();
    const one = w.frame(wide);
    const two = w.frame(wide);
    w.rejected(
      "moveNodes",
      { nodeIds: [one], parent: two, positions: [{ x: 0, y: 0 }] },
      "rejected",
      "only for a node that goes on a page",
    );
    for (const positions of [[{ x: 0, y: 0 }], [{ x: 0, y: 0 }, undefined], "x"]) {
      w.rejected(
        "moveNodes",
        { nodeIds: [one, two], parent: pageId, positions },
        "invalid-input",
        "positions",
      );
    }
  });

  test("duplicateNodes puts each copy at its position, even with no room left", () => {
    const { w, pageId, wide } = fullPage();
    const child = w.frame(wide);
    const [copy] = w.ok<{ nodeIds: string[] }>("duplicateNodes", {
      nodeIds: [wide],
      positions: [{ x: 0, y: 150 }],
    }).output.nodeIds;
    expect(artboardPosition(w.doc, copy as string)).toEqual({ x: 0, y: 150 });
    const [moved] = w.ok<{ nodeIds: string[] }>("duplicateNodes", {
      nodeIds: [child],
      parent: pageId,
      positions: [{ x: -20, y: 400 }],
    }).output.nodeIds;
    expect(artboardPosition(w.doc, moved as string)).toEqual({ x: -20, y: 400 });
    // A copy of a child stays in its frame without `parent`: it takes no position.
    w.rejected(
      "duplicateNodes",
      { nodeIds: [child], positions: [{ x: 0, y: 0 }] },
      "rejected",
      "only for a node that goes on a page",
    );
    w.rejected(
      "duplicateNodes",
      { nodeIds: [child, wide], parent: pageId, positions: [{ x: 0, y: 0 }] },
      "invalid-input",
      "one per listed node",
    );
  });
});

const measured = (
  nodes: Record<string, number | null> = {},
  added: (number | null)[] = [],
): MeasuredWidths => ({
  nodes: new Map(Object.entries(nodes)),
  added: new Map(added.entries()),
});

/** A page with an artboard of automatic width, and what a command run with `widths` gives. */
function untold() {
  const w = workspace();
  const pageId = w.page();
  const auto = w.frame(pageId);
  const ids = createIdGenerator("m");
  const run = (name: string, input: unknown, widths?: MeasuredWidths) =>
    executeCommand(w.doc, name, input, { ids, widths });
  return { w, pageId, auto, run };
}

describe("measured widths", () => {
  const html = "<div></div><div></div><div></div>";

  test("a width a placement lacks refuses the command: every one at once, and no ID is used", () => {
    const { w, pageId, auto, run } = untold();
    const before = serializeDocument(w.doc);
    expect(run("insertHtml", { parent: pageId, html }, measured())).toMatchObject({
      ok: false,
      reason: "rejected",
      // Nothing goes after the last one: its width is not asked for.
      unmeasured: { nodes: [auto], added: [0, 1] },
    });
    expect(serializeDocument(w.doc)).toBe(before);
    const placed = run(
      "insertHtml",
      { parent: pageId, html },
      measured({ [auto]: 800 }, [600, 50]),
    );
    if (!placed.ok) throw new Error(placed.message);
    const { nodeIds } = placed.output as { nodeIds: string[] };
    expect(nodeIds).toEqual(["1-m", "2-m", "3-m"]);
    expect(nodeIds.map((id) => artboardPosition(w.doc, id)?.x)).toEqual([880, 1560, 1690]);
  });

  test("`null`, or no widths at all, counts the fallback width", () => {
    for (const none of [true, false]) {
      const { w, auto, run } = untold();
      const given = none ? undefined : measured({ [auto]: null });
      const copied = run("createVariants", { artboardId: auto, count: 1 }, given);
      if (!copied.ok) throw new Error(copied.message);
      const [variant = ""] = (copied.output as { nodeIds: string[] }).nodeIds;
      expect(artboardPosition(w.doc, variant)?.x).toBe(
        ARTBOARD_FALLBACK_WIDTH_PX + ARTBOARD_GAP_PX,
      );
    }
  });

  test("a position given, or a width in the styles, asks for nothing", () => {
    const { w, pageId, auto, run } = untold();
    const positions = [{ x: 5, y: 5 }];
    expect(run("duplicateNodes", { nodeIds: [auto], positions }, measured()).ok).toBe(true);
    const other = w.page();
    const board = artboard(w, other, 300);
    expect(run("createVariants", { artboardId: board, count: 2 }, measured()).ok).toBe(true);
    // Its order on the page changes, not its place.
    expect(run("moveNodes", { nodeIds: [auto], parent: pageId }, measured()).ok).toBe(true);
  });
});
