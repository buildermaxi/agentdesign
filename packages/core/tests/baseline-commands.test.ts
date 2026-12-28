import { describe, expect, test } from "bun:test";
import {
  createDocument,
  createSession,
  exportHtml,
  getChildren,
  getPages,
  type NodeId,
  type Patch,
  serializeDocument,
} from "../src/index.ts";
import { ASSETS, SVG_ICONS } from "../src/testing.ts";
import { workspace } from "./helpers.ts";

type Workspace = ReturnType<typeof workspace>;
type InsertOutput = {
  nodeIds: string[];
  diagnostics: { reason: string; tag: string; message: string; attribute?: string }[];
  deleted?: string[];
  deletedCount?: number;
};

const html = (w: Workspace, id: NodeId) => {
  const exported = exportHtml(w.doc, id);
  if (!exported.ok) throw new Error(exported.message);
  return exported.html;
};

/**
 * Page "Main" > board > card (tokens, a hidden node, nested text, an image, an icon) and row; page
 * "Other" > other. Tokens `--ink` and `--gap`.
 */
function setup() {
  const w = workspace();
  w.ok("setToken", { name: "--ink", type: "color", value: "#111827" });
  w.ok("setToken", { name: "--gap", type: "dimension", value: "8px" });
  const main = w.page("Main");
  const other = w.page("Other");
  const board = w.ok<{ nodeId: string }>("createArtboard", {
    pageId: main,
    name: "Board",
    width: 390,
    height: 844,
  }).output.nodeId;
  const [card = "", row = ""] = w.ok<InsertOutput>("insertHtml", {
    parent: board,
    html:
      `<section data-od-name="Card" style="display: flex; row-gap: var(--gap); color: var(--ink)">` +
      `<h2 data-od-name="Title">Send <span style="font-weight: 700">now</span></h2>` +
      `<div data-od-name="Secret" data-od-hidden="true" data-od-locked="true"><p>Hidden</p></div>` +
      `<img data-od-name="Logo" src="${ASSETS[0]}" alt="" style="width: 16px; height: 16px">` +
      SVG_ICONS.gradient +
      `</section><div data-od-name="Row"><span data-od-name="Label">A</span></div>`,
  }).output.nodeIds;
  const otherBoard = w.frame(other);
  const label = getChildren(w.doc, row)[0] as NodeId;
  return { w, main, other, board, card, row, label, otherBoard };
}

describe("duplicateNodes", () => {
  test("copies a subtree right after its original: new IDs, the same HTML (acceptance)", () => {
    const { w, board, card, row } = setup();
    const before = html(w, card);
    const { output, patches } = w.ok<{ nodeIds: string[] }>("duplicateNodes", { nodeIds: [card] });
    const [copy = ""] = output.nodeIds;
    expect(output.nodeIds).toHaveLength(1);
    expect(copy).not.toBe(card);
    expect(getChildren(w.doc, board)).toEqual([card, copy, row]);
    // Tokens, the hidden and locked flags, nested text, the image and the icon: all copied.
    expect(html(w, copy)).toBe(before);
    expect(before).toContain("var(--gap)");
    expect(before).toContain('data-od-hidden="true"');
    expect(patches.every((patch) => patch.op === "add")).toBe(true);
    const copied = patches.filter((patch) => patch.path[0] === "nodes").map((p) => p.path[1]);
    const originals = new Set([card, ...descendants(w, card)]);
    expect(copied).toHaveLength(originals.size);
    for (const id of copied) expect(originals.has(id as string)).toBe(false);
  });

  test("copies several nodes, each after its own original; one listed twice gets two copies", () => {
    const { w, board, card, row, label } = setup();
    const { output } = w.ok<{ nodeIds: string[] }>("duplicateNodes", {
      nodeIds: [row, card, row, label],
    });
    const [row1 = "", card1 = "", row2 = "", label1 = ""] = output.nodeIds;
    expect(getChildren(w.doc, board)).toEqual([card, card1, row, row1, row2]);
    // `label` is under `row`: its own copy goes after it, and the copies of `row` hold the original.
    expect(getChildren(w.doc, row)).toEqual([label, label1]);
    expect(html(w, row1)).toBe(html(w, row2));
    expect(getChildren(w.doc, row1)).toHaveLength(1);
  });

  test("with `parent`, puts the copies side by side at `index`, in `nodeIds` order", () => {
    const { w, row, label, otherBoard, card } = setup();
    const { output } = w.ok<{ nodeIds: string[] }>("duplicateNodes", {
      nodeIds: [label, row],
      parent: otherBoard,
    });
    expect(getChildren(w.doc, otherBoard)).toEqual(output.nodeIds);
    const { output: second } = w.ok<{ nodeIds: string[] }>("duplicateNodes", {
      nodeIds: [card],
      parent: otherBoard,
      index: 1,
    });
    const [first = "", last = ""] = output.nodeIds;
    expect(getChildren(w.doc, otherBoard)).toEqual([first, second.nodeIds[0] as string, last]);
  });

  test("copies into a node that is itself copied, and copies an artboard onto a page", () => {
    const { w, main, board, row } = setup();
    const { output } = w.ok<{ nodeIds: string[] }>("duplicateNodes", {
      nodeIds: [row],
      parent: row,
    });
    expect(getChildren(w.doc, row).at(-1)).toBe(output.nodeIds[0] as string);
    const artboard = w.ok<{ nodeIds: string[] }>("duplicateNodes", { nodeIds: [board] });
    expect(getChildren(w.doc, main)).toEqual([board, artboard.output.nodeIds[0] as string]);
  });

  test.each(
    rows([
      ["an unknown ID", (s: Setup) => ({ nodeIds: [s.card, "zz-z"] }), "rejected", "not a node"],
      ["a page ID", (s: Setup) => ({ nodeIds: [s.main] }), "rejected", "not a node"],
      ["an empty list", () => ({ nodeIds: [] }), "invalid-input", "empty"],
      [
        "`index` without `parent`",
        (s: Setup) => ({ nodeIds: [s.card], index: 0 }),
        "invalid-input",
      ],
      ["a non-string parent", (s: Setup) => ({ nodeIds: [s.card], parent: 1 }), "invalid-input"],
      ["an unknown parent", (s: Setup) => ({ nodeIds: [s.card], parent: "zz-z" }), "rejected"],
      [
        "a copy that breaks the nesting rule (a section in a span)",
        (s: Setup) => ({ nodeIds: [s.card], parent: spanFrame(s) }),
        "rejected",
        "cannot be inside",
      ],
      [
        "a copy under a Text node",
        (s: Setup) => ({ nodeIds: [s.row], parent: s.label }),
        "rejected",
        "not a Frame",
      ],
    ]),
  )("rejects %s, the document unchanged", (_, input, reason, message) => {
    const s = setup();
    s.w.rejected("duplicateNodes", input(s), reason, message || undefined);
  });
});

type Setup = ReturnType<typeof setup>;

/** A `span` Frame inside a `p`, made for the nesting case. */
function spanFrame(s: Setup): NodeId {
  const p = s.w.frame(s.row, "p");
  return s.w.frame(p, "span");
}

function descendants(w: Workspace, id: NodeId): NodeId[] {
  const out: NodeId[] = [];
  const stack = [...getChildren(w.doc, id)];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    out.push(next);
    stack.push(...getChildren(w.doc, next));
  }
  return out;
}

describe("renamePage", () => {
  test("renames a page; the same name emits no patch", () => {
    const { w, main } = setup();
    const { patches } = w.ok("renamePage", { pageId: main, name: "Home · mobile" });
    expect(patches).toEqual([
      { op: "update", path: ["pages", main, "name"], value: "Home · mobile" },
    ]);
    expect(w.ok("renamePage", { pageId: main, name: "Home · mobile" }).patches).toEqual([]);
  });

  test.each(
    rows([
      ["an unknown page", () => ({ pageId: "zz-z", name: "X" }), "rejected", "not a page"],
      ["a node ID", (s: Setup) => ({ pageId: s.board, name: "X" }), "rejected", "not a page"],
      ["an empty name", (s: Setup) => ({ pageId: s.main, name: "" }), "invalid-input"],
      [
        "a name with a line feed",
        (s: Setup) => ({ pageId: s.main, name: "a\nb" }),
        "invalid-input",
      ],
      ["an extra key", (s: Setup) => ({ pageId: s.main, name: "X", index: 0 }), "invalid-input"],
    ]),
  )("rejects %s, the document unchanged", (_, input, reason, message) => {
    const s = setup();
    s.w.rejected("renamePage", input(s), reason, message || undefined);
  });
});

describe("deletePage", () => {
  test("removes the page and every node on it, and nothing else", () => {
    const { w, main, other, board, otherBoard } = setup();
    const onMain = [board, ...descendants(w, board)];
    const { output, patches } = w.ok<{ deletedCount: number }>("deletePage", { pageId: main });
    // A count, not the IDs: the answer's size does not grow with the page (#118).
    expect(output).toEqual({ deletedCount: onMain.length });
    expect(patches).toHaveLength(2 * onMain.length + 1);
    expect(patches.at(-1)).toEqual({ op: "remove", path: ["pages", main] });
    expect(getPages(w.doc)).toEqual([other]);
    expect(Object.keys(w.doc.nodes)).toEqual([otherBoard]);
  });

  test("undo restores the page and all its nodes with the same IDs and sort keys (acceptance)", () => {
    const { w } = setup();
    const session = createSession({ document: w.doc, sessionSuffix: "u" });
    const main = getPages(session.document)[0] as string;
    const before = serializeDocument(session.document);
    const human = { author: { kind: "human" as const }, time: 0 };
    expect(session.execute("deletePage", { pageId: main }, human).ok).toBe(true);
    expect(serializeDocument(session.document)).not.toBe(before);
    expect(session.undo().ok).toBe(true);
    expect(serializeDocument(session.document)).toBe(before);
    expect(session.canUndo).toBe(false);
  });

  test("deletes the last page: a document with no page is valid", () => {
    const w = workspace(createDocument());
    const only = w.page("Only");
    w.frame(only);
    w.ok("deletePage", { pageId: only });
    expect(serializeDocument(w.doc)).toBe(serializeDocument(createDocument()));
  });

  test.each(
    rows([
      ["an unknown page", () => ({ pageId: "zz-z" }), "rejected", "not a page"],
      ["a node ID", (s: Setup) => ({ pageId: s.board }), "rejected", "not a page"],
      ["a non-string ID", () => ({ pageId: 3 }), "invalid-input"],
      ["a missing ID", () => ({}), "invalid-input"],
    ]),
  )("rejects %s, the document unchanged", (_, input, reason, message) => {
    const s = setup();
    s.w.rejected("deletePage", input(s), reason, message || undefined);
  });
});

describe("movePage", () => {
  test("moves a page to an index counted without it; no patch when it is already there", () => {
    const { w, main, other } = setup();
    const third = w.page("Third");
    const { patches } = w.ok("movePage", { pageId: third, index: 0 });
    expect(patches).toEqual([
      { op: "update", path: ["pages", third, "sortKey"], value: expect.any(String) },
    ] satisfies Patch[]);
    expect(getPages(w.doc)).toEqual([third, main, other]);
    w.ok("movePage", { pageId: third, index: 2 });
    expect(getPages(w.doc)).toEqual([main, other, third]);
    w.ok("movePage", { pageId: main, index: 1 });
    expect(getPages(w.doc)).toEqual([other, main, third]);
    expect(w.ok("movePage", { pageId: main, index: 1 }).patches).toEqual([]);
  });

  test.each(
    rows([
      ["an unknown page", () => ({ pageId: "zz-z", index: 0 }), "rejected", "not a page"],
      ["a node ID", (s: Setup) => ({ pageId: s.board, index: 0 }), "rejected", "not a page"],
      ["a missing index", (s: Setup) => ({ pageId: s.main }), "invalid-input"],
      ["an undefined index", (s: Setup) => ({ pageId: s.main, index: undefined }), "invalid-input"],
      ["a negative index", (s: Setup) => ({ pageId: s.main, index: -1 }), "invalid-input"],
      ["a fractional index", (s: Setup) => ({ pageId: s.main, index: 0.5 }), "invalid-input"],
    ]),
  )("rejects %s, the document unchanged", (_, input, reason, message) => {
    const s = setup();
    s.w.rejected("movePage", input(s), reason, message || undefined);
  });
});

describe("insertHtml: replace mode", () => {
  test("puts the imported nodes in the node's place, in one command, the siblings untouched", () => {
    const { w, board, card, row } = setup();
    const removed = [card, ...descendants(w, card)];
    const keys = { row: w.doc.relations[row]?.sortKey };
    const { output, patches } = w.ok<InsertOutput>("insertHtml", {
      replace: card,
      html: `<h1>New</h1><p>Two</p>`,
    });
    expect(output.diagnostics).toEqual([]);
    expect(output.nodeIds).toHaveLength(2);
    // The replaced node and a count, not every ID removed: the size does not grow (#118).
    expect(output.deleted).toEqual([card]);
    expect(output.deletedCount).toBe(removed.length);
    expect(getChildren(w.doc, board)).toEqual([...output.nodeIds, row]);
    expect(w.doc.relations[row]?.sortKey).toBe(keys.row as string);
    for (const id of removed) expect(Object.hasOwn(w.doc.nodes, id)).toBe(false);
    const removes = patches.filter((patch) => patch.op === "remove");
    expect(removes).toHaveLength(2 * removed.length);
    // `w.ok` checks that the inverse brings the node back, with its IDs and sort keys.
  });

  test("replaces an artboard on its page, and the middle child of a flex parent", () => {
    const { w, main, board, card } = setup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      replace: board,
      html: `<div data-od-name="New board" style="width: 100px"></div>`,
    });
    expect(getPages(w.doc)[0]).toBe(main);
    expect(getChildren(w.doc, main)).toEqual(output.nodeIds);
    expect(Object.hasOwn(w.doc.nodes, card)).toBe(false);
  });

  test("the replacement may wrap a copy of the node it replaces", () => {
    const { w, board, row, card } = setup();
    const before = html(w, row);
    const { output } = w.ok<InsertOutput>("insertHtml", {
      replace: row,
      html: `<div data-od-name="Wrapper"><od-clone node="${row}"></od-clone></div>`,
    });
    const [wrapper = ""] = output.nodeIds;
    expect(getChildren(w.doc, board)).toEqual([card, wrapper]);
    expect(html(w, wrapper)).toBe(
      `<div data-od-type="Frame" data-od-name="Wrapper">${before}</div>`,
    );
  });

  test("an import that yields nothing is rejected: the node is not deleted, the reason given", () => {
    const { w, card } = setup();
    w.rejected(
      "insertHtml",
      { replace: card, html: `<script>x</script><input>` },
      "rejected",
      "nothing was replaced",
    );
    w.rejected("insertHtml", { replace: card, html: "" }, "rejected", "yields no node");
    w.rejected(
      "insertHtml",
      { replace: card, html: "<br>" },
      "rejected",
      "`<br>` is not supported",
    );
  });

  test.each(
    rows([
      [
        "an unknown target",
        () => ({ replace: "zz-z", html: "<p>x</p>" }),
        "rejected",
        "not a node",
      ],
      ["a page", (s: Setup) => ({ replace: s.main, html: "<p>x</p>" }), "rejected", "not a node"],
      [
        "both `replace` and `parent`",
        (s: Setup) => ({ replace: s.card, parent: s.board, html: "<p>x</p>" }),
        "invalid-input",
        "either",
      ],
      [
        "`replace` with `index`",
        (s: Setup) => ({ replace: s.card, index: 0, html: "<p>x</p>" }),
        "invalid-input",
      ],
      ["neither `replace` nor `parent`", () => ({ html: "<p>x</p>" }), "invalid-input", "Give"],
      ["a non-string target", () => ({ replace: 1, html: "<p>x</p>" }), "invalid-input"],
      [
        "a replacement that breaks the nesting rule (a div in a p)",
        (s: Setup) => ({ replace: spanInP(s), html: "<div>x</div>" }),
        "rejected",
        "cannot be inside",
      ],
    ]),
  )("rejects %s, the document unchanged", (_, input, reason, message) => {
    const s = setup();
    s.w.rejected("insertHtml", input(s), reason, message || undefined);
  });
});

/** A `span` Text inside a `p`, made for the nesting case. */
function spanInP(s: Setup): NodeId {
  const p = s.w.frame(s.row, "p");
  return s.w.text(p, "in p", "span");
}

describe("insertHtml: the clone tag", () => {
  test("`<od-clone node>` is a copy of that subtree: new IDs, the same HTML", () => {
    const { w, card, otherBoard } = setup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<od-clone node="${card}"></od-clone><p>After</p>`,
    });
    expect(output.diagnostics).toEqual([]);
    const [copy = "", after = ""] = output.nodeIds;
    expect(copy).not.toBe(card);
    expect(html(w, copy)).toBe(html(w, card));
    expect(w.doc.nodes[after]).toMatchObject({ type: "Text", text: "After" });
  });

  test("`/>` closes it: what follows is a sibling, not its content", () => {
    const { w, row, label, otherBoard } = setup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<od-clone node="${row}"/><od-clone node="${label}" /><p>After</p>`,
    });
    expect(output.diagnostics).toEqual([]);
    expect(output.nodeIds).toHaveLength(3);
    expect(html(w, output.nodeIds[1] as string)).toBe(html(w, label));
  });

  test("a clone inside new HTML, twice: each copy is its own, and keeps the spaces around it", () => {
    const { w, label, otherBoard } = setup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<p>Pay <od-clone node="${label}"></od-clone> and <od-clone node="${label}"/> now</p>`,
    });
    expect(output.diagnostics).toEqual([]);
    const [p = ""] = output.nodeIds;
    const texts = getChildren(w.doc, p).map((id) => {
      const node = w.doc.nodes[id];
      return node?.type === "Text" ? node.text : "";
    });
    expect(texts).toEqual(["Pay ", "A", " and ", "A", " now"]);
    const [, first, , second] = getChildren(w.doc, p);
    expect(first).not.toBe(second);
  });

  test("an unknown ID, or none, is a diagnostic, not a failure; the rest is inserted", () => {
    const { w, otherBoard } = setup();
    const { output, patches } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<od-clone node="zz-z"></od-clone><od-clone></od-clone><p>Kept</p>`,
    });
    expect(output.nodeIds).toHaveLength(1);
    expect(patches).toHaveLength(2);
    expect(output.diagnostics).toEqual([
      expect.objectContaining({ reason: "unknown-clone", tag: "od-clone", attribute: "node" }),
      expect.objectContaining({ reason: "unknown-clone", tag: "od-clone" }),
    ]);
    expect(output.diagnostics[0]?.message).toContain("zz-z");
  });

  test("a page ID is unknown: only nodes are copied", () => {
    const { w, main, otherBoard } = setup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<od-clone node="${main}"></od-clone>`,
    });
    expect(output.nodeIds).toEqual([]);
    expect(output.diagnostics).toEqual([expect.objectContaining({ reason: "unknown-clone" })]);
  });

  test("an import that yields only clones it cannot copy inserts nothing, and says why", () => {
    const { w, otherBoard } = setup();
    const { output, patches } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<od-clone node="zz-a"></od-clone> <od-clone node="zz-b"/>`,
    });
    expect(patches).toEqual([]);
    expect(output.diagnostics.map((d) => d.reason)).toEqual(["unknown-clone", "unknown-clone"]);
  });

  test("a copy that cannot sit where the clone is dropped, with an `invalid-nesting` diagnostic", () => {
    const { w, card, otherBoard } = setup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<p>x <od-clone node="${card}"></od-clone></p>`,
    });
    expect(output.diagnostics).toEqual([
      expect.objectContaining({ reason: "invalid-nesting", tag: "od-clone", attribute: "node" }),
    ]);
    const [p = ""] = output.nodeIds;
    const [x = ""] = getChildren(w.doc, p);
    expect(getChildren(w.doc, p)).toHaveLength(1);
    expect(w.doc.nodes[x]).toMatchObject({ type: "Text", text: "x" });
  });

  test("at the top level, a copy that cannot sit under the parent rejects the command", () => {
    const s = setup();
    const p = s.w.frame(s.row, "p");
    s.w.rejected(
      "insertHtml",
      { parent: p, html: `<od-clone node="${s.card}"></od-clone>` },
      "rejected",
      "cannot be inside",
    );
  });

  test("content and other attributes of `<od-clone>` are dropped, each with a diagnostic", () => {
    const { w, label, otherBoard } = setup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      parent: otherBoard,
      html: `<od-clone node="${label}" class="x"><p>inside</p><table><td>t</td></table></od-clone>`,
    });
    expect(output.nodeIds).toHaveLength(1);
    expect(html(w, output.nodeIds[0] as string)).toBe(html(w, label));
    expect(output.diagnostics.map((d) => [d.reason, d.tag, d.attribute])).toEqual([
      ["unsupported-attribute", "od-clone", "class"],
      ["unsupported-element", "od-clone", undefined],
    ]);
  });
});

type Case = readonly [
  description: string,
  input: (s: Setup) => unknown,
  reason: "invalid-input" | "rejected",
  /** A part of the expected message, so the case fails for the reason it names. */
  message?: string,
];

/** Every row with a message: Bun passes a callback in place of a missing last argument. */
function rows(cases: readonly Case[]) {
  return cases.map(([description, input, reason, message]) => {
    return [description, input, reason, message ?? ""] as const;
  });
}

/** A page with a board holding `a`, `b`, `c`, and a second page (#129). */
function clampSetup() {
  const w = workspace();
  const main = w.page("Main");
  const other = w.page("Other");
  const board = w.frame(main);
  const [a, b, c] = [w.frame(board), w.frame(board), w.frame(board)];
  return { w, main, other, board, a, b, c };
}
/** The diagnostic of an `index` past the end, read as `used`. */
const clamped = (index: number, used: number) => [
  {
    reason: "index-clamped",
    index,
    used,
    message: expect.stringContaining(`\`index\` ${index} is past the end`),
  },
];

describe("an index past the end is the end, with an `index-clamped` diagnostic (#129)", () => {
  test("createNode", () => {
    const { w, board } = clampSetup();
    const { output } = w.ok<{ nodeId: string; diagnostics: unknown }>("createNode", {
      parent: board,
      index: 9,
      type: "Frame",
      tag: "div",
      name: "New",
    });
    expect(getChildren(w.doc, board).at(-1)).toBe(output.nodeId);
    expect(output.diagnostics).toEqual(clamped(9, 3));
  });

  test("insertHtml: the clamp comes first among the diagnostics", () => {
    const { w, board } = clampSetup();
    const { output } = w.ok<InsertOutput>("insertHtml", {
      parent: board,
      index: 4,
      html: `<p onclick="x()">x</p>`,
    });
    expect(getChildren(w.doc, board).at(-1)).toBe(output.nodeIds[0] as string);
    expect(output.diagnostics.map((d) => d.reason)).toEqual([
      "index-clamped",
      "unsupported-attribute",
    ]);
    expect<unknown>(output.diagnostics.slice(0, 1)).toEqual(clamped(4, 3));
  });

  test("duplicateNodes", () => {
    const { w, board, a } = clampSetup();
    const { output } = w.ok<{ nodeIds: string[]; diagnostics: unknown }>("duplicateNodes", {
      nodeIds: [a],
      parent: board,
      index: 100,
    });
    expect(getChildren(w.doc, board).at(-1)).toBe(output.nodeIds[0] as string);
    expect(output.diagnostics).toEqual(clamped(100, 3));
  });

  test("moveNodes counts without the moved nodes, and says so when they are already there", () => {
    const { w, board, a, b, c } = clampSetup();
    const moved = [{ id: a, parent: board, index: 2 }];
    expect(w.ok("moveNodes", { nodeIds: [a], parent: board, index: 3 }).output).toEqual({
      moved,
      affectedParents: [{ id: board, childCount: 3, children: [b, c, a] }],
      diagnostics: clamped(3, 2),
    });
    expect(getChildren(w.doc, board)).toEqual([b, c, a]);
    const again = w.ok("moveNodes", { nodeIds: [a], parent: board, index: 7 });
    expect(again.patches).toEqual([]);
    expect(again.output).toEqual({
      moved,
      affectedParents: [],
      diagnostics: clamped(7, 2),
    });
  });

  test("movePage", () => {
    const { w, main, other } = clampSetup();
    expect(w.ok("movePage", { pageId: main, index: 5 }).output).toEqual({
      diagnostics: clamped(5, 1),
    });
    expect(getPages(w.doc)).toEqual([other, main]);
  });

  test("an index in range, or none, says nothing", () => {
    const { w, board, a } = clampSetup();
    expect(w.ok("moveNodes", { nodeIds: [a], parent: board, index: 2 }).output).not.toHaveProperty(
      "diagnostics",
    );
    expect(w.ok("duplicateNodes", { nodeIds: [a], parent: board }).output).not.toHaveProperty(
      "diagnostics",
    );
  });
});
