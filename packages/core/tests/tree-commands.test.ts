import { describe, expect, test } from "bun:test";
import {
  executeCommand,
  getChildren,
  MAX_MOVED_CHILDREN,
  type MoveNodesOutput,
  type Patch,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

/** page > board > [a > [a1 > [a1x], a2], b, c] */
function tree() {
  const w = workspace();
  const pageId = w.page();
  const board = w.frame(pageId, "main");
  const a = w.frame(board);
  const a1 = w.frame(a);
  const a1x = w.frame(a1);
  const a2 = w.frame(a);
  const b = w.frame(board);
  const c = w.frame(board);
  return { w, pageId, board, a, a1, a1x, a2, b, c };
}

type DeleteOutput = { deleted: string[]; deletedCount: number };

const touched = (patches: readonly Patch[]) => new Set(patches.map((patch) => patch.path[1]));

describe("deleteNodes", () => {
  test("deletes a node with its children and grandchildren: 2 removes per node", () => {
    const { w, board, a, a1, a1x, a2, b, c } = tree();
    const relationsBefore = structuredClone(w.doc.relations);
    const { output, patches } = w.ok<DeleteOutput>("deleteNodes", { nodeIds: [a] });
    expect(output).toEqual({ deleted: [a], deletedCount: 4 });
    expect(patches).toHaveLength(2 * 4);
    expect(patches.every((patch) => patch.op === "remove")).toBe(true);
    for (const id of [a, a1, a1x, a2]) {
      expect(patches).toContainEqual({ op: "remove", path: ["nodes", id] });
      expect(patches).toContainEqual({ op: "remove", path: ["relations", id] });
    }
    expect(touched(patches).has(b) || touched(patches).has(c)).toBe(false);
    expect(getChildren(w.doc, board)).toEqual([b, c]);
    expect(w.doc.relations[b]).toEqual(relationsBefore[b]);
    // `w.ok` also checks that `inverse` restores every node with its ID, parent and sortKey.
  });

  test("deletes a node listed twice, or under another listed node, once", () => {
    const { w, a, a1, a1x, c } = tree();
    const { output, patches } = w.ok<DeleteOutput>("deleteNodes", {
      nodeIds: [a1x, a, a1, c, a],
    });
    // The roots in the order first listed: `a1x` and `a1` are inside `a`.
    expect(output).toEqual({ deleted: [a, c], deletedCount: 5 });
    expect(patches).toHaveLength(2 * 5);
  });

  test("its output does not grow with the subtree: the roots and a count (#118)", () => {
    const w = workspace();
    const board = w.frame(w.page(), "main");
    // Not through `w.frame`, whose checks after every node grow with the document (#142): only
    // the delete is under test, and `w.ok` checks it.
    const frame = (parent: string) => {
      const input = { parent, type: "Frame", tag: "div", name: "div" };
      const result = executeCommand(w.doc, "createNode", input, w.context);
      if (!result.ok) throw new Error(result.message);
      return (result.output as { nodeId: string }).nodeId;
    };
    let parent = board;
    for (let i = 0; i < 200; i++) {
      const row = frame(parent);
      frame(row);
      parent = row;
    }
    const { output } = w.ok<DeleteOutput>("deleteNodes", { nodeIds: [board] });
    expect(output).toEqual({ deleted: [board], deletedCount: 401 });
  });

  test.each([
    ["unknown ID", (ids: { a: string }) => ({ nodeIds: [ids.a, "zz-z"] }), "rejected"],
    ["empty list", () => ({ nodeIds: [] }), "invalid-input"],
    ["a page ID", (ids: { pageId: string }) => ({ nodeIds: [ids.pageId] }), "rejected"],
    ["non-string ID", () => ({ nodeIds: [1] }), "invalid-input"],
    ["not a list", (ids: { a: string }) => ({ nodeIds: ids.a }), "invalid-input"],
  ] as const)("rejects the whole command: %s", (_, input, reason) => {
    const { w, ...ids } = tree();
    w.rejected("deleteNodes", input(ids as never), reason);
  });
});

describe("moveNodes", () => {
  test("reorders within a parent with `sortKey` updates on the moved nodes only", () => {
    const { w, board, a, b, c } = tree();
    const { patches } = w.ok("moveNodes", { nodeIds: [c], parent: board, index: 0 });
    expect(getChildren(w.doc, board)).toEqual([c, a, b]);
    expect(patches).toEqual([
      { op: "update", path: ["relations", c, "sortKey"], value: expect.any(String) },
    ]);
  });

  test("emits no patch for a move to where the nodes already are", () => {
    const { w, board, a, b, c } = tree();
    expect(w.ok("moveNodes", { nodeIds: [b], parent: board, index: 1 }).patches).toEqual([]);
    expect(w.ok("moveNodes", { nodeIds: [b, c], parent: board }).patches).toEqual([]);
    expect(w.ok("moveNodes", { nodeIds: [a, b], parent: board, index: 0 }).patches).toEqual([]);
    expect(getChildren(w.doc, board)).toEqual([a, b, c]);
  });

  test("swapping two nodes still moves them, in `nodeIds` order", () => {
    const { w, board, a, b, c } = tree();
    w.ok("moveNodes", { nodeIds: [b, a], parent: board, index: 0 });
    expect(getChildren(w.doc, board)).toEqual([b, a, c]);
  });

  test("lands nodes from different parents in `nodeIds` order at `index`", () => {
    const { w, board, a, a1, a1x, a2, b, c } = tree();
    const { patches } = w.ok("moveNodes", { nodeIds: [c, a1x, a2], parent: board, index: 1 });
    expect(getChildren(w.doc, board)).toEqual([a, c, a1x, a2, b]);
    expect(getChildren(w.doc, a)).toEqual([a1]);
    expect(touched(patches)).toEqual(new Set([c, a1x, a2]));
    // `c` keeps its parent: only its sortKey changes.
    expect(patches.filter((patch) => patch.path[1] === c).map((patch) => patch.path[2])).toEqual([
      "sortKey",
    ]);
    for (const patch of patches) expect(patch.op).toBe("update");
  });

  test("appends at the end when `index` is absent, and moves to another page", () => {
    const { w, board, a } = tree();
    const other = w.page("Other");
    const artboard = w.frame(other);
    w.ok("moveNodes", { nodeIds: [a], parent: artboard });
    w.ok("moveNodes", { nodeIds: [board], parent: other, index: 0 });
    expect(getChildren(w.doc, other)).toEqual([board, artboard]);
    expect(getChildren(w.doc, artboard)).toEqual([a]);
  });

  test("counts `index` without the moved nodes", () => {
    const { w, board, a, b, c } = tree();
    w.ok("moveNodes", { nodeIds: [a], parent: board, index: 2 });
    expect(getChildren(w.doc, board)).toEqual([b, c, a]);
  });

  test("checks a moved node's subtree without the moved nodes it contains", () => {
    const { w, board, a, a1, a1x } = tree();
    // `a1x` leaves `a1` and lands next to it, so both are siblings under `board` afterwards.
    w.ok("moveNodes", { nodeIds: [a1, a1x], parent: board, index: 0 });
    expect(getChildren(w.doc, board).slice(0, 2)).toEqual([a1, a1x]);
    expect(getChildren(w.doc, a1)).toEqual([]);
    expect(getChildren(w.doc, a).length).toBe(1);
  });

  test("leaves unmoved siblings untouched", () => {
    const { w, board, a, b, c } = tree();
    const before = structuredClone(w.doc.relations);
    const { patches } = w.ok("moveNodes", { nodeIds: [a], parent: board, index: 1 });
    expect(touched(patches)).toEqual(new Set([a]));
    expect(w.doc.relations[b]).toEqual(before[b]);
    expect(w.doc.relations[c]).toEqual(before[c]);
  });

  test("says where each node is and the new order of the parents it changed (#197)", () => {
    const { w, board, a, a1, a1x, a2, b, c } = tree();
    const move = (input: unknown) => w.ok<MoveNodesOutput>("moveNodes", input).output;
    expect(move({ nodeIds: [c, a1x, a2], parent: board, index: 1 })).toEqual({
      moved: [
        { id: c, parent: board, index: 1 },
        { id: a1x, parent: board, index: 2 },
        { id: a2, parent: board, index: 3 },
      ],
      // The destination first, then the parents left, in `nodeIds` order.
      affectedParents: [
        { id: board, childCount: 5, children: [a, c, a1x, a2, b] },
        { id: a1, childCount: 0, children: [] },
        { id: a, childCount: 1, children: [a1] },
      ],
    });
    // Without `index`, the end is resolved; reordered, the one parent is listed once.
    expect(move({ nodeIds: [a], parent: board })).toEqual({
      moved: [{ id: a, parent: board, index: 4 }],
      affectedParents: [{ id: board, childCount: 5, children: [c, a1x, a2, b, a] }],
    });
    // Nothing moves: no parent changed.
    expect(move({ nodeIds: [a], parent: board })).toEqual({
      moved: [{ id: a, parent: board, index: 4 }],
      affectedParents: [],
    });
    // Onto a page.
    const page = w.doc.relations[board]?.parent as string;
    expect(move({ nodeIds: [b], parent: page, index: 0 })).toEqual({
      moved: [{ id: b, parent: page, index: 0 }],
      affectedParents: [
        { id: page, childCount: 2, children: [b, board] },
        { id: board, childCount: 4, children: [c, a1x, a2, a] },
      ],
    });
  });

  test("lists a bounded number of children, all its parents together (#197)", () => {
    const w = workspace();
    const page = w.page();
    const [from, to] = [w.frame(page), w.frame(page)];
    // Straight through the command: `w.ok`'s checks grow with the document (#142).
    const html = "<div></div>".repeat(150);
    const [first] = [from, to].map((parent) => {
      const result = executeCommand(w.doc, "insertHtml", { parent, html }, w.context);
      if (!result.ok) throw new Error(result.message);
      return (result.output as { nodeIds: string[] }).nodeIds[0] as string;
    });
    const { output } = w.ok<MoveNodesOutput>("moveNodes", { nodeIds: [first], parent: to });
    expect(output.moved).toEqual([{ id: first as string, parent: to, index: 150 }]);
    expect(output.childrenCut).toBe(true);
    expect(output.affectedParents).toEqual([
      { id: to, childCount: 151, children: getChildren(w.doc, to) },
      {
        id: from,
        childCount: 149,
        children: getChildren(w.doc, from).slice(0, MAX_MOVED_CHILDREN - 151),
      },
    ]);
  });

  type Ids = ReturnType<typeof tree> & { p: string; text: string; span: string };
  const cases: [string, (ids: Ids) => unknown, string, string][] = [
    ["unknown ID", (t) => ({ nodeIds: ["zz-z"], parent: t.board }), "rejected", "not a node"],
    ["duplicate ID", (t) => ({ nodeIds: [t.a, t.a], parent: t.board }), "invalid-input", "twice"],
    ["empty list", (t) => ({ nodeIds: [], parent: t.board }), "invalid-input", "empty"],
    ["unknown parent", (t) => ({ nodeIds: [t.a], parent: "zz-z" }), "rejected", "not a page"],
    ["Text parent", (t) => ({ nodeIds: [t.a], parent: t.text }), "rejected", "not a Frame"],
    ["into itself", (t) => ({ nodeIds: [t.a], parent: t.a }), "rejected", "moved nodes"],
    ["into own descendant", (t) => ({ nodeIds: [t.b, t.a], parent: t.a1x }), "rejected", "inside"],
    ["div under p", (t) => ({ nodeIds: [t.a], parent: t.p }), "rejected", "inside a `p`"],
    // `span` is allowed in a `p`, but the `div` inside it is not.
    ["subtree under p", (t) => ({ nodeIds: [t.span], parent: t.p }), "rejected", "inside a `p`"],
    [
      "negative index",
      (t) => ({ nodeIds: [t.a], parent: t.board, index: -1 }),
      "invalid-input",
      "index",
    ],
    ["missing parent", (t) => ({ nodeIds: [t.a] }), "invalid-input", "parent"],
  ];

  test.each(cases)("rejects: %s", (_, input, reason, message) => {
    const ids = tree();
    const { w, c } = ids;
    const p = w.frame(c, "p");
    const text = w.text(p, "x", "span");
    const span = w.frame(c, "span");
    w.frame(span, "div");
    w.rejected("moveNodes", input({ ...ids, p, text, span }), reason, message);
  });
});
