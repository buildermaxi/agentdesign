import { describe, expect, test } from "bun:test";
import { childrenIndex, getChildren, type Tokens, tokensInMode } from "@opendesign/core";
import {
  ancestorsOf,
  flattenRows,
  type FrameLayout,
  frameLayout,
  layerDrop,
  treeKey,
  visibleRange,
  zoneAt,
} from "../src/layers-model.ts";
import { editor } from "./helpers.ts";

/** A page with artboard A holding frame F (holding text T and frame G) and a `p` frame P. */
function fixture() {
  const { session, execute } = editor();
  const doc = session.document;
  const pageId = execute("createPage", { name: "Page" }).output.pageId!;
  const a = execute("createArtboard", { pageId, name: "A", width: 100, height: 100 }).output
    .nodeId!;
  const b = execute("createArtboard", { pageId, name: "B", width: 100, height: 100 }).output
    .nodeId!;
  const node = (parent: string, name: string, type = "Frame", tag = "div") =>
    execute("createNode", { parent, type, tag, name, ...(type === "Text" ? { text: "x" } : {}) })
      .output.nodeId!;
  const f = node(a, "F");
  const t = node(f, "T", "Text", "span");
  const g = node(f, "G");
  const p = node(a, "P", "Frame", "p");
  const childrenOf = (parent: string) => getChildren(doc, parent);
  return { doc, pageId, a, b, f, t, g, p, childrenOf };
}

test("frameLayout reads a frame's layout as core does: any case, tokens in the shown mode", () => {
  const tokens: Tokens = {
    modes: ["light", "dark"],
    // Any token may be named: core reads it through, whatever its type.
    items: { "--d": { type: "fontFamily", values: { light: "flex", dark: "grid" } } },
  };
  const cases: [Record<string, string>, FrameLayout][] = [
    [{}, "none"],
    [{ display: "block" }, "none"],
    // A direction lays nothing out by itself.
    [{ "flex-direction": "column" }, "none"],
    [{ display: "flex" }, "columns"],
    [{ display: "flex", "flex-direction": "row-reverse" }, "columns"],
    [{ display: "flex", "flex-direction": "column" }, "rows"],
    [{ display: "inline-flex", "flex-direction": "column-reverse" }, "rows"],
    [{ display: "grid", "flex-direction": "column" }, "grid"],
    [{ display: "inline-grid" }, "grid"],
    // As a file may have them: the commands write lower case.
    [{ display: "FLEX", "flex-direction": "Column" }, "rows"],
    [{ display: "Grid" }, "grid"],
    [{ display: "var(--d)", "flex-direction": "column" }, "rows"],
  ];
  for (const [styles, layout] of cases) {
    expect([styles, frameLayout(styles, tokens)]).toEqual([styles, layout]);
  }
  expect(frameLayout({ display: "var(--d)" }, tokensInMode(tokens, "dark"))).toBe("grid");
});

describe("flattenRows", () => {
  test("shows a node's children only while it is expanded, in document order", () => {
    const { pageId, a, b, f, t, g, p, childrenOf } = fixture();
    const ids = (expanded: string[]) =>
      flattenRows(pageId, childrenOf, new Set(expanded)).map((row) => `${row.id}@${row.depth}`);
    expect(ids([])).toEqual([`${a}@0`, `${b}@0`]);
    expect(ids([a])).toEqual([`${a}@0`, `${f}@1`, `${p}@1`, `${b}@0`]);
    expect(ids([a, f])).toEqual([`${a}@0`, `${f}@1`, `${t}@2`, `${g}@2`, `${p}@1`, `${b}@0`]);
    // An expanded node under a closed one stays hidden.
    expect(ids([f])).toEqual([`${a}@0`, `${b}@0`]);
    const rows = flattenRows(pageId, childrenOf, new Set([a]));
    expect(rows[0]).toEqual({ id: a, depth: 0, hasChildren: true, expanded: true });
    expect(rows.at(-1)).toEqual({ id: b, depth: 0, hasChildren: false, expanded: false });
  });
});

describe("layerDrop", () => {
  test("before, after and into a row land where moveNodes counts them", () => {
    const { doc, pageId, a, b, f, t, g, p, childrenOf } = fixture();
    const rows = flattenRows(pageId, childrenOf, new Set([a, f]));
    const at = (id: string) => rows.findIndex((row) => row.id === id);
    const drop = (row: number, zone: "before" | "into" | "after", moving: string[]) =>
      layerDrop(doc, pageId, rows, row, zone, moving, childrenOf);
    // G before T: index 0 among F's children without G.
    expect(drop(at(t), "before", [g])).toMatchObject({ ok: true, parent: f, index: 0, depth: 2 });
    // T after P: last in A.
    expect(drop(at(p), "after", [t])).toMatchObject({ ok: true, parent: a, index: 2 });
    // G into P: refused by the nesting rule (a `div` in a `p`), with the reason.
    const refused = drop(at(p), "into", [g]);
    expect(refused?.ok).toBe(false);
    expect(refused?.ok === false && refused.message).toContain("`p`");
    // T into P is fine: a `span` in a `p`, at the end.
    expect(drop(at(p), "into", [t])).toMatchObject({ ok: true, parent: p, index: 0, zone: "into" });
    // Below an open frame's row: its first child.
    expect(drop(at(f), "after", [p])).toMatchObject({ ok: true, parent: f, index: 0, depth: 2 });
    // Past the last row: the end of the page, as an artboard.
    expect(drop(rows.length, "after", [g])).toMatchObject({ ok: true, parent: pageId, index: 2 });
    expect(drop(at(b), "before", [g])).toMatchObject({ ok: true, parent: pageId, index: 1 });
  });

  test("a drop on a moved row is none; into a moved node or under it, refused", () => {
    const { doc, pageId, a, f, t, g, childrenOf } = fixture();
    const rows = flattenRows(pageId, childrenOf, new Set([a, f]));
    const at = (id: string) => rows.findIndex((row) => row.id === id);
    expect(layerDrop(doc, pageId, rows, at(f), "into", [f], childrenOf)).toBe(null);
    expect(layerDrop(doc, pageId, rows, at(g), "into", [f], childrenOf)).toEqual({
      ok: false,
      message: "A layer cannot go inside itself.",
    });
    expect(layerDrop(doc, pageId, rows, at(t), "before", [a], childrenOf)?.ok).toBe(false);
  });
});

describe("keys and geometry", () => {
  test("arrows move the cursor, open and close rows, and go to the parent", () => {
    const { pageId, a, f, childrenOf } = fixture();
    const closed = flattenRows(pageId, childrenOf, new Set());
    expect(treeKey(closed, -1, "ArrowDown")).toEqual({ kind: "cursor", row: 0 });
    expect(treeKey(closed, 0, "ArrowRight")).toEqual({ kind: "expand", id: a });
    expect(treeKey(closed, 1, "ArrowRight")).toBe(null);
    expect(treeKey(closed, 1, "ArrowDown")).toEqual({ kind: "cursor", row: 1 });
    const open = flattenRows(pageId, childrenOf, new Set([a, f]));
    expect(treeKey(open, 0, "ArrowRight")).toEqual({ kind: "cursor", row: 1 });
    expect(treeKey(open, 1, "ArrowLeft")).toEqual({ kind: "collapse", id: f });
    expect(treeKey(open, 2, "ArrowLeft")).toEqual({ kind: "cursor", row: 1 });
    expect(treeKey(open, 3, "Home")).toEqual({ kind: "cursor", row: 0 });
    expect(treeKey(open, 0, "End")).toEqual({ kind: "cursor", row: open.length - 1 });
    expect(treeKey(open, 0, "x")).toBe(null);
  });

  test("zones, ancestors and the visible range", () => {
    expect(zoneAt(2, 24, true)).toBe("before");
    expect(zoneAt(12, 24, true)).toBe("into");
    expect(zoneAt(22, 24, true)).toBe("after");
    expect(zoneAt(11, 24, false)).toBe("before");
    expect(zoneAt(13, 24, false)).toBe("after");
    const { doc, a, f, t } = fixture();
    expect(ancestorsOf(t, (id) => doc.relations[id]?.parent)).toEqual([f, a]);
    expect(ancestorsOf(a, (id) => doc.relations[id]?.parent)).toEqual([]);
    expect(visibleRange(5000, 24, 0, 240, 8)).toEqual({ start: 0, end: 18 });
    expect(visibleRange(5000, 24, 24_000, 240, 8)).toEqual({ start: 992, end: 1018 });
    expect(visibleRange(3, 24, 0, 240, 8)).toEqual({ start: 0, end: 3 });
  });
});

test("a drop reads a very deep subtree without overflowing the stack", () => {
  const { session, execute } = editor();
  const pageId = execute("createPage", { name: "Deep" }).output.pageId!;
  const board = execute("createArtboard", { pageId, name: "A", width: 10, height: 10 }).output
    .nodeId!;
  const other = execute("createArtboard", { pageId, name: "B", width: 10, height: 10 }).output
    .nodeId!;
  const top = execute("createNode", { parent: board, type: "Frame", tag: "div", name: "0" }).output
    .nodeId!;
  // A chain 50,000 frames deep under `top`, written straight into a copy of the document: the
  // commands would take minutes to build it.
  const base = session.document;
  const doc = { ...base, nodes: { ...base.nodes }, relations: { ...base.relations } };
  let parent = top;
  for (let i = 1; i < 50_000; i++) {
    const id = `deep-${i}`;
    doc.nodes[id] = { ...base.nodes[top]!, name: `${i}` };
    doc.relations[id] = { parent, sortKey: base.relations[top]!.sortKey };
    parent = id;
  }
  const index = childrenIndex(doc);
  const childrenOf = (id: string) => index.get(id) ?? [];
  const rows = flattenRows(pageId, childrenOf, new Set());
  const drop = layerDrop(doc, pageId, rows, 1, "into", [top], childrenOf);
  expect(drop).toMatchObject({ ok: true, parent: other });
});
