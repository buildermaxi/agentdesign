import { describe, expect, test } from "bun:test";
import {
  type Author,
  createDocument,
  createSession,
  HISTORY_LIMIT,
  MERGE_WINDOW_MS,
  serializeDocument,
  type Patch,
  type Session,
} from "../src/index.ts";

const human: Author = { kind: "human" };
const agent = (id: string): Author => ({ kind: "agent", id });

function session(options: { historyLimit?: number; mergeWindowMs?: number } = {}) {
  return createSession({ document: createDocument(), sessionSuffix: "s", ...options });
}

function addPage(s: Session, time: number, author: Author = human): string {
  const result = s.execute("createPage", { name: `P${time}` }, { author, time });
  if (!result.ok) throw new Error(result.message);
  return result.output.pageId;
}

/** Number of history entries, found by undoing everything then redoing it. */
function countEntries(s: Session): number {
  let count = 0;
  while (s.undo().ok) count++;
  while (s.redo().ok);
  return count;
}

describe("session", () => {
  test("uses the default limits of the spec", () => {
    expect(HISTORY_LIMIT).toBe(250);
    expect(MERGE_WINDOW_MS).toBe(250);
  });

  test("N undos then N redos go back to the start, then to the end", () => {
    const s = session();
    const start = serializeDocument(s.document);
    const pageId = addPage(s, 0);
    s.execute(
      "createNode",
      { parent: pageId, type: "Frame", tag: "div", name: "F" },
      { author: human, time: 1000 },
    );
    s.execute("setNodeProps", { nodeIds: ["2-s"], hidden: true }, { author: human, time: 2000 });
    const end = serializeDocument(s.document);

    expect(s.canUndo).toBe(true);
    expect(s.canRedo).toBe(false);
    for (let i = 0; i < 3; i++) expect(s.undo().ok).toBe(true);
    expect(serializeDocument(s.document)).toBe(start);
    expect(s.canUndo).toBe(false);
    expect(s.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });

    for (let i = 0; i < 3; i++) expect(s.redo().ok).toBe(true);
    expect(serializeDocument(s.document)).toBe(end);
    expect(s.canRedo).toBe(false);
    expect(s.redo()).toMatchObject({ ok: false, reason: "nothing-to-redo" });
  });

  test("undo and redo return the patches they applied", () => {
    const s = session();
    const pageId = addPage(s, 0);
    expect(s.undo()).toEqual({ ok: true, patches: [{ op: "remove", path: ["pages", pageId] }] });
    expect(s.redo()).toEqual({
      ok: true,
      patches: [{ op: "add", path: ["pages", pageId], value: { name: "P0", sortKey: "a0" } }],
    });
  });

  describe("merging", () => {
    test.each([
      ["same author 250 ms apart", [human, human], [0, 250], 1],
      ["same author 251 ms apart", [human, human], [0, 251], 2],
      ["different authors 10 ms apart", [human, agent("a")], [0, 10], 2],
      ["two agents with different IDs", [agent("a"), agent("b")], [0, 10], 2],
      ["the same agent", [agent("a"), agent("a")], [0, 10], 1],
      [
        "a sliding window of 100 ms steps",
        [human, human, human, human, human],
        [0, 100, 200, 300, 400],
        1,
      ],
      ["time going backwards", [human, human], [100, 50], 2],
    ] as const)("%s", (_, authors, times, entries) => {
      const s = session();
      authors.forEach((author, i) => addPage(s, times[i] as number, author));
      expect(countEntries(s)).toBe(entries);
    });

    test("undoing a merged entry undoes all its commands at once", () => {
      const s = session();
      const start = serializeDocument(s.document);
      addPage(s, 0);
      addPage(s, 100);
      addPage(s, 200);
      expect(s.undo().ok).toBe(true);
      expect(serializeDocument(s.document)).toBe(start);
      expect(s.canUndo).toBe(false);
      expect(s.redo().ok).toBe(true);
      expect(Object.keys(s.document.pages)).toHaveLength(3);
    });

    test("never merges across an undo or a redo", () => {
      const s = session();
      addPage(s, 0);
      addPage(s, 1000);
      s.undo();
      addPage(s, 1010);
      expect(countEntries(s)).toBe(2);

      const t = session();
      addPage(t, 0);
      t.undo();
      t.redo();
      addPage(t, 10);
      expect(countEntries(t)).toBe(2);
    });

    test("uses the configured window", () => {
      const s = session({ mergeWindowMs: 10 });
      addPage(s, 0);
      addPage(s, 11);
      expect(countEntries(s)).toBe(2);
    });
  });

  describe("bound", () => {
    test("keeps the last 250 entries", () => {
      const s = session();
      for (let i = 0; i < 251; i++) addPage(s, i * 1000);
      for (let i = 0; i < 250; i++) expect(s.undo().ok).toBe(true);
      expect(s.undo()).toMatchObject({ ok: false, reason: "nothing-to-undo" });
      // The first page's entry was dropped: it stays.
      expect(Object.keys(s.document.pages)).toEqual(["1-s"]);
    });

    test("uses the configured limit", () => {
      const s = session({ historyLimit: 2 });
      for (let i = 0; i < 3; i++) addPage(s, i * 1000);
      expect(countEntries(s)).toBe(2);
    });
  });

  describe("redo stack", () => {
    test("a new entry after an undo clears redo", () => {
      const s = session();
      addPage(s, 0);
      s.undo();
      expect(s.canRedo).toBe(true);
      addPage(s, 1000);
      expect(s.canRedo).toBe(false);
    });

    test("a rejected or zero-patch command creates no entry and keeps redo", () => {
      const s = session();
      const pageId = addPage(s, 0);
      const created = s.execute(
        "createNode",
        { parent: pageId, type: "Text", tag: "p", name: "T", text: "x" },
        { author: human, time: 1000 },
      );
      if (!created.ok) throw new Error(created.message);
      s.execute(
        "setText",
        { nodeId: created.output.nodeId, text: "y" },
        { author: human, time: 2000 },
      );
      s.undo();
      expect(s.canRedo).toBe(true);

      const meta = { author: human, time: 2100 };
      expect(s.execute("createPage", { name: "" }, meta)).toMatchObject({
        reason: "invalid-input",
      });
      expect(s.execute("deleteNodes", { nodeIds: ["zz-z"] }, meta)).toMatchObject({
        reason: "rejected",
      });
      expect(s.execute("nope", {}, meta)).toMatchObject({ reason: "unknown-command" });
      const noop = s.execute("setText", { nodeId: created.output.nodeId, text: " x " }, meta);
      expect(noop).toMatchObject({ ok: true, patches: [] });

      expect(s.canRedo).toBe(true);
      expect(s.redo().ok).toBe(true);
      expect(s.document.nodes[created.output.nodeId]).toMatchObject({ text: "y" });
      expect(countEntries(s)).toBe(3);
    });
  });

  test("keeps its history when the caller modifies the returned patches", () => {
    const s = session();
    const created = s.execute("createPage", { name: "P" }, { author: human, time: 0 });
    if (!created.ok) throw new Error(created.message);
    created.inverse.length = 0;
    created.patches.length = 0;
    const undone = s.undo();
    expect(undone).toMatchObject({ ok: true, patches: [{ op: "remove" }] });
    if (undone.ok) undone.patches.length = 0;
    expect(s.document.pages).toEqual({});
    expect(s.redo()).toMatchObject({ ok: true, patches: [{ op: "add" }] });
    expect(Object.keys(s.document.pages)).toHaveLength(1);
  });

  test("is not affected by the caller reusing and modifying an author object", () => {
    const author: { kind: "agent"; id: string } = { kind: "agent", id: "a" };
    const s = session();
    addPage(s, 0, author);
    author.id = "b";
    addPage(s, 10, author);
    expect(countEntries(s)).toBe(2);
  });

  test.each([
    ["a null author", { author: null, time: 1 }],
    ["an agent without id", { author: { kind: "agent" }, time: 1 }],
    ["an unknown author kind", { author: { kind: "robot" }, time: 1 }],
    ["a non-finite time", { author: human, time: Number.NaN }],
  ])("refuses %s without touching the document or the history", (_, meta) => {
    const s = session();
    addPage(s, 0);
    const before = serializeDocument(s.document);
    expect(() => s.execute("createPage", { name: "Q" }, meta as never)).toThrow(TypeError);
    expect(serializeDocument(s.document)).toBe(before);
    expect(countEntries(s)).toBe(1);
  });

  test("refuses invalid options", () => {
    expect(() => session({ historyLimit: 0 })).toThrow(RangeError);
    expect(() => session({ mergeWindowMs: -1 })).toThrow(RangeError);
    expect(() => createSession({ document: createDocument(), sessionSuffix: "A-B" })).toThrow(
      TypeError,
    );
  });
});

/** A block built on a copy of `s`'s document, as a transaction stages it. */
function stage(s: Session, build: (copy: Session) => void): Patch[] {
  const copy = createSession({
    document: structuredClone(s.document),
    sessionSuffix: "t",
  });
  const patches: Patch[] = [];
  const execute = copy.execute.bind(copy);
  copy.execute = (name, input, meta) => {
    const result = execute(name, input, meta);
    if (result.ok) patches.push(...result.patches);
    return result;
  };
  build(copy);
  return patches;
}

describe("applyBlock (#73)", () => {
  test("applies a block as one history entry by its author, undone in one step", () => {
    const s = session();
    addPage(s, 0);
    const before = serializeDocument(s.document);
    const block = stage(s, (copy) => {
      addPage(copy, 0, agent("a"));
      addPage(copy, 0, agent("a"));
      addPage(copy, 10_000, agent("a"));
    });
    expect(s.applyBlock(block, { author: agent("a"), time: 1 })).toEqual({
      ok: true,
      patches: block,
    });
    expect(Object.keys(s.document.pages)).toHaveLength(4);
    expect(countEntries(s)).toBe(2);
    expect(s.undo().ok).toBe(true);
    expect(serializeDocument(s.document)).toBe(before);
    expect(s.redo().ok).toBe(true);
    expect(Object.keys(s.document.pages)).toHaveLength(4);
  });

  test("never merges with a command of the same author right after or before it", () => {
    const s = session();
    addPage(s, 0, agent("a"));
    const block = stage(s, (copy) => addPage(copy, 0, agent("a")));
    s.applyBlock(block, { author: agent("a"), time: 1 });
    addPage(s, 2, agent("a"));
    expect(countEntries(s)).toBe(3);
  });

  test("is undone by undoAuthor like the author's other entries", () => {
    const s = session();
    const before = serializeDocument(s.document);
    const block = stage(s, (copy) => addPage(copy, 0, agent("a")));
    s.applyBlock(block, { author: agent("a"), time: 1 });
    const undone = s.undoAuthor({ author: agent("a"), time: 2 });
    expect(undone).toMatchObject({ ok: true, entries: 1 });
    expect(serializeDocument(s.document)).toBe(before);
  });

  test("a block that does not apply, or leaves the document invalid, changes nothing", () => {
    const s = session();
    const pageId = addPage(s, 0);
    const before = serializeDocument(s.document);
    const entries = countEntries(s);
    const missing: Patch[] = [{ op: "update", path: ["pages", "nope", "name"], value: "x" }];
    expect(s.applyBlock(missing, { author: agent("a"), time: 1 })).toMatchObject({
      ok: false,
      reason: "invalid-block",
    });
    const invalid: Patch[] = [{ op: "update", path: ["pages", pageId, "name"], value: "" }];
    expect(s.applyBlock(invalid, { author: agent("a"), time: 1 })).toMatchObject({
      ok: false,
      reason: "invalid-block",
    });
    expect(serializeDocument(s.document)).toBe(before);
    expect(s.serialize()).toBe(before);
    expect(countEntries(s)).toBe(entries);
  });

  test("an empty block adds no entry; a gesture open throws", () => {
    const s = session();
    expect(s.applyBlock([], { author: agent("a"), time: 1 })).toEqual({ ok: true, patches: [] });
    expect(s.canUndo).toBe(false);
    s.beginGesture({ author: human, time: 0 });
    expect(() => s.applyBlock([], { author: agent("a"), time: 1 })).toThrow();
  });
});
