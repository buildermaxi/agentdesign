import { describe, expect, test } from "bun:test";
import {
  type Author,
  createDocument,
  createSession,
  diffDocuments,
  type Document,
  isEmptyDiff,
  type Session,
} from "../src/index.ts";

const human: Author = { kind: "human" };

function run<O>(s: Session, name: string, input: unknown): O {
  const result = s.execute(name, input, { author: human, time: 0 });
  if (!result.ok) throw new Error(`${name}: ${result.message}`);
  return result.output as O;
}

/** Page "P" > artboard "A" > [Box (div), Title (h1, Text)], token `--brand`. */
function fixture() {
  const s = createSession({ document: createDocument(), sessionSuffix: "d" });
  const { pageId } = run<{ pageId: string }>(s, "createPage", { name: "P" });
  const { nodeId: board } = run<{ nodeId: string }>(s, "createArtboard", {
    pageId,
    name: "A",
    width: 100,
    height: 100,
  });
  run(s, "setToken", { name: "--brand", type: "color", value: "#000000" });
  run(s, "insertHtml", {
    parent: board,
    html: `<div data-od-name="Box"></div><h1 data-od-name="Title">Hi</h1>`,
  });
  const named = (name: string) =>
    Object.keys(s.document.nodes).find((id) => s.document.nodes[id]?.name === name) as string;
  return { s, pageId, board, box: named("Box"), title: named("Title") };
}

const copy = (doc: Document): Document => structuredClone(doc);

describe("diffDocuments", () => {
  test("the same document gives an empty diff", () => {
    const { s } = fixture();
    const diff = diffDocuments(s.document, copy(s.document));
    expect(isEmptyDiff(diff)).toBe(true);
    expect(diff.modes).toBe(null);
  });

  test("lists nodes added and removed, moved with their places, and changed properties", () => {
    const { s, board, box, title } = fixture();
    const before = copy(s.document);
    const { nodeIds } = run<{ nodeIds: string[] }>(s, "insertHtml", {
      parent: board,
      html: `<p data-od-name="New">x</p>`,
    });
    run(s, "moveNodes", { nodeIds: [title], parent: board, index: 0 });
    run(s, "deleteNodes", { nodeIds: [box] });
    run(s, "setStyles", {
      nodeIds: [title],
      declarations: [{ property: "color", value: "red" }],
    });
    run(s, "setText", { nodeId: title, text: "Bye" });
    run(s, "setArtboardPositions", { positions: [{ nodeId: board, x: 40, y: 50 }] });
    const diff = diffDocuments(before, s.document);
    const added = nodeIds[0] as string;
    expect(diff.nodes.added).toEqual([added]);
    expect(diff.nodes.removed).toEqual([box]);
    expect(diff.nodes.moved).toEqual([
      { id: title, from: { parent: board, index: 1 }, to: { parent: board, index: 0 } },
    ]);
    expect(diff.nodes.changed).toEqual(
      [
        {
          id: board,
          properties: [{ property: "position", before: { x: 0, y: 0 }, after: { x: 40, y: 50 } }],
        },
        {
          id: title,
          properties: [
            { property: "styles.color", before: null, after: "red" },
            { property: "text", before: "Hi", after: "Bye" },
          ],
        },
      ].toSorted((a, b) => (a.id < b.id ? -1 : 1)),
    );
    expect(isEmptyDiff(diff)).toBe(false);
  });

  test("lists pages, tokens with their values per mode, the modes and comments", () => {
    const { s, pageId, title } = fixture();
    const before = copy(s.document);
    run(s, "renamePage", { pageId, name: "Q" });
    const { pageId: second } = run<{ pageId: string }>(s, "createPage", { name: "Second" });
    run(s, "addMode", { name: "dark" });
    run(s, "setToken", { name: "--brand", type: "color", value: "#ffffff", mode: "dark" });
    run(s, "setToken", { name: "--gap", type: "dimension", value: "4px" });
    const { commentId } = run<{ commentId: string }>(s, "addComment", {
      nodeId: title,
      text: "Look",
    });
    const diff = diffDocuments(before, s.document);
    expect(diff.pages).toEqual({
      added: [second],
      removed: [],
      changed: [{ id: pageId, properties: [{ property: "name", before: "P", after: "Q" }] }],
    });
    expect(diff.modes).toEqual({ before: ["default"], after: ["default", "dark"] });
    expect(diff.tokens.added).toEqual(["--gap"]);
    expect(diff.tokens.changed).toEqual([
      {
        id: "--brand",
        properties: [{ property: "values.dark", before: null, after: "#ffffff" }],
      },
    ]);
    expect(diff.comments).toEqual({ added: [commentId], removed: [], changed: [] });

    const later = copy(s.document);
    run(s, "resolveComment", { commentId });
    expect(diffDocuments(later, s.document).comments.changed).toEqual([
      { id: commentId, properties: [{ property: "resolved", before: false, after: true }] },
    ]);
  });

  test("gives the project notes before and after, `null` where there are none", () => {
    const { s } = fixture();
    const none = copy(s.document);
    run(s, "setNotes", { text: "Calm." });
    const calm = copy(s.document);
    expect(diffDocuments(none, calm).notes).toEqual({ before: null, after: "Calm." });
    expect(isEmptyDiff(diffDocuments(none, calm))).toBe(false);
    expect(diffDocuments(calm, none).notes).toEqual({ before: "Calm.", after: null });
    expect(diffDocuments(calm, calm).notes).toBeNull();
  });

  test("reads both documents and modifies neither", () => {
    const { s, title } = fixture();
    const before = copy(s.document);
    run(s, "setText", { nodeId: title, text: "Changed" });
    const a = JSON.stringify(before);
    const b = JSON.stringify(s.document);
    diffDocuments(before, s.document);
    expect(JSON.stringify(before)).toBe(a);
    expect(JSON.stringify(s.document)).toBe(b);
  });
});

describe("diffDocuments (review of #155)", () => {
  test("a mode or a key named like an Object method is read as its own value", () => {
    const { s } = fixture();
    const before = copy(s.document);
    run(s, "addMode", { name: "toString" });
    const diff = diffDocuments(before, s.document);
    expect(diff.tokens.changed).toEqual([
      {
        id: "--brand",
        properties: [{ property: "values.toString", before: null, after: "#000000" }],
      },
    ]);
  });

  test("an artboard's properties stay in name order, its position among them", () => {
    const { s, board } = fixture();
    const before = copy(s.document);
    run(s, "setArtboardPositions", { positions: [{ nodeId: board, x: 40, y: 50 }] });
    run(s, "setNodeProps", { nodeIds: [board], name: "Renamed" });
    run(s, "setStyles", { nodeIds: [board], declarations: [{ property: "color", value: "red" }] });
    const [item] = diffDocuments(before, s.document).nodes.changed;
    expect(item?.properties.map((change) => change.property)).toEqual([
      "name",
      "position",
      "styles.color",
    ]);
  });
});
