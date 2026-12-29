import { describe, expect, test } from "bun:test";
import {
  type ChangeSummary,
  createDocument,
  createSession,
  isEmptySummary,
  type Patch,
  summarizeChanges,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

const NONE: ChangeSummary = {
  nodes: [],
  pages: [],
  tokens: [],
  modes: false,
  comments: [],
  notes: false,
};

/** What a commit did to comments. */
function commentsOf(patches: readonly Patch[]) {
  return summarizeChanges(patches).comments;
}

function summary(partial: Partial<ChangeSummary>): ChangeSummary {
  return { ...NONE, ...partial };
}

describe("summarizeChanges", () => {
  test("a created node is created, whatever else the same change did to it", () => {
    const w = workspace();
    const pageId = w.page();
    const { patches } = w.ok("createArtboard", { pageId, name: "A", width: 10, height: 10 });
    const [created] = Object.keys(w.doc.nodes);
    expect(summarizeChanges(patches)).toEqual(
      summary({ nodes: [{ id: created as string, changes: ["created"] }] }),
    );
  });

  test("each node edit has its kind, in a fixed order", () => {
    const w = workspace();
    const pageId = w.page();
    const board = w.frame(pageId);
    const text = w.text(board, "Hi");
    const other = w.frame(board);
    const patches: Patch[] = [
      ...w.ok("setText", { nodeId: text, text: "Bye" }).patches,
      ...w.ok("setNodeProps", { nodeIds: [text], name: "Title", hidden: true }).patches,
      ...w.ok("setStyles", {
        nodeIds: [text],
        declarations: [{ property: "color", value: "red" }],
      }).patches,
      ...w.ok("moveNodes", { nodeIds: [text], parent: board, index: 1 }).patches,
      ...w.ok("setArtboardPositions", { positions: [{ nodeId: board, x: 5, y: 5 }] }).patches,
      ...w.ok("setTag", { nodeId: other, tag: "section" }).patches,
    ];
    expect(summarizeChanges(patches)).toEqual(
      summary({
        nodes: [
          { id: text, changes: ["moved", "restyled", "text-changed", "renamed", "updated"] },
          { id: board, changes: ["moved"] },
          { id: other, changes: ["updated"] },
        ],
      }),
    );
  });

  test("a deleted subtree lists each node deleted; its undo, each created", () => {
    const w = workspace();
    const pageId = w.page();
    const board = w.frame(pageId);
    const child = w.frame(board);
    const { patches } = w.ok("deleteNodes", { nodeIds: [board] });
    const deleted = summarizeChanges(patches).nodes;
    expect(deleted.map((node) => node.changes)).toEqual([["deleted"], ["deleted"]]);
    expect(deleted.map((node) => node.id).toSorted()).toEqual([board, child].toSorted());
  });

  test("a node made and removed in the same change is left out", () => {
    const patches: Patch[] = [
      { op: "add", path: ["nodes", "1-a"], value: {} },
      { op: "add", path: ["relations", "1-a"], value: {} },
      { op: "remove", path: ["nodes", "1-a"] },
      { op: "remove", path: ["relations", "1-a"] },
    ];
    expect(summarizeChanges(patches)).toEqual(NONE);
    expect(isEmptySummary(summarizeChanges(patches))).toBe(true);
  });

  test("a node removed then added again is updated", () => {
    const patches: Patch[] = [
      { op: "remove", path: ["nodes", "1-a"] },
      { op: "add", path: ["nodes", "1-a"], value: {} },
    ];
    expect(summarizeChanges(patches).nodes).toEqual([{ id: "1-a", changes: ["updated"] }]);
  });

  test("the project notes, whether set, changed or removed", () => {
    const w = workspace();
    for (const text of ["Calm.", "Bold.", ""]) {
      const { patches } = w.ok("setNotes", { text });
      expect(summarizeChanges(patches)).toEqual(summary({ notes: true }));
      expect(isEmptySummary(summarizeChanges(patches))).toBe(false);
    }
  });

  test("pages, tokens and modes", () => {
    const w = workspace();
    const first = w.page();
    const patches: Patch[] = [
      ...w.ok("createPage", { name: "Two" }).patches,
      ...w.ok("renamePage", { pageId: first, name: "One" }).patches,
      ...w.ok("setToken", { name: "--c", type: "color", value: "red" }).patches,
      ...w.ok("setToken", { name: "--d", type: "color", value: "red" }).patches,
      ...w.ok("setToken", { name: "--d", type: "color", value: "blue" }).patches,
      ...w.ok("addMode", { name: "dark" }).patches,
    ];
    const second = Object.keys(w.doc.pages).find((id) => id !== first) as string;
    expect(summarizeChanges(patches)).toEqual(
      summary({
        pages: [
          { id: second, change: "created" },
          { id: first, change: "updated" },
        ],
        tokens: [
          { name: "--c", change: "created" },
          { name: "--d", change: "created" },
        ],
        modes: true,
      }),
    );
    const deleted = w.ok("deleteToken", { name: "--c" }).patches;
    expect(summarizeChanges(deleted).tokens).toEqual([{ name: "--c", change: "deleted" }]);
  });

  test("comments: created, replied, resolved, reopened, deleted, and a reply undone", () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "c" });
    const meta = { author: { kind: "human" } as const, time: 0 };
    const run = (name: string, input: unknown, at: number) => {
      const result = session.execute(name, input, { ...meta, time: at });
      if (!result.ok) throw new Error(result.message);
      return result;
    };
    const page = run("createPage", { name: "P" }, 0).output as { pageId: string };
    const board = run(
      "createArtboard",
      { pageId: page.pageId, name: "A", width: 10, height: 10 },
      1000,
    ).output as { nodeId: string };
    const added = run("addComment", { nodeId: board.nodeId, text: "Hi" }, 2000);
    const { commentId } = added.output as { commentId: string };
    expect(commentsOf(added.patches)).toEqual([{ id: commentId, changes: ["created"] }]);
    const replied = run("replyToComment", { commentId, text: "Yes" }, 3000);
    expect(commentsOf(replied.patches)).toEqual([{ id: commentId, changes: ["replied"] }]);
    const undone = session.undo();
    if (!undone.ok) throw new Error(undone.message);
    expect(commentsOf(undone.patches)).toEqual([{ id: commentId, changes: ["updated"] }]);
    expect(commentsOf(run("resolveComment", { commentId }, 4000).patches)).toEqual([
      { id: commentId, changes: ["resolved"] },
    ]);
    expect(commentsOf(run("resolveComment", { commentId, resolved: false }, 5000).patches)).toEqual(
      [{ id: commentId, changes: ["reopened"] }],
    );
    expect(commentsOf(run("deleteComment", { commentId }, 6000).patches)).toEqual([
      { id: commentId, changes: ["deleted"] },
    ]);
  });
});
