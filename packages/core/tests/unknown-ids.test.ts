import { describe, expect, test } from "bun:test";
import { describeNodes, executeCommand, MAX_LISTED_IDS, missingNodes } from "../src/index.ts";
import { workspace } from "./helpers.ts";

/** Page "Main" with a board and a card in it. */
function setup() {
  const w = workspace();
  const page = w.page("Main");
  const board = w.frame(page);
  const card = w.frame(board);
  /** Runs a command that must be refused for IDs: its whole failure, the document unchanged. */
  const refused = (name: string, input: unknown) => {
    w.rejected(name, input, "rejected");
    const result = executeCommand(w.doc, name, input, {
      ids: { next: () => "unused" },
    } as unknown as Parameters<typeof executeCommand>[3]);
    if (result.ok) throw new Error("not refused");
    return { message: result.message, unknownIds: result.unknownIds };
  };
  return { w, page, board, card, refused };
}

describe("unknown IDs (#198)", () => {
  const several = { message: "`a`, `b` are not nodes.", unknownIds: ["a", "b"] };

  test("every command that takes several nodes names them all, in one shape", () => {
    const { card, board, refused } = setup();
    const nodeIds = ["a", card, "b", "a"];
    expect(refused("setStyles", { nodeIds, style: "gap: 1px" })).toEqual(several);
    expect(refused("setNodeProps", { nodeIds, name: "X" })).toEqual(several);
    expect(refused("deleteNodes", { nodeIds })).toEqual(several);
    expect(refused("duplicateNodes", { nodeIds })).toEqual(several);
    expect(refused("moveNodes", { nodeIds: ["a", card, "b"], parent: board })).toEqual(several);
    const positions = ["a", "b"].map((nodeId) => ({ nodeId, x: 0, y: 0 }));
    expect(refused("setArtboardPositions", { positions })).toEqual(several);
  });

  test("a command that takes one node says it the same way", () => {
    const { refused } = setup();
    const one = { message: "`a` is not a node.", unknownIds: ["a"] };
    const nodeId = "a";
    expect(refused("setText", { nodeId, text: "x" })).toEqual(one);
    expect(refused("setTextStyles", { nodeId, start: 0, end: 1, style: "color: red" })).toEqual(
      one,
    );
    expect(refused("setSvg", { nodeId, markup: "<svg></svg>" })).toEqual(one);
    expect(refused("setImageSource", { nodeId, src: `asset://${"a".repeat(64)}` })).toEqual(one);
    expect(refused("setTag", { nodeId, tag: "p" })).toEqual(one);
    expect(refused("insertHtml", { replace: "a", html: "<p>x</p>" })).toEqual(one);
    expect(refused("createVariants", { artboardId: "a", count: 1 })).toEqual(one);
  });

  test("a parent may be a page, and is named with the nodes", () => {
    const { card, refused } = setup();
    const parent = { message: "`p` is not a page or a node.", unknownIds: ["p"] };
    expect(refused("insertHtml", { parent: "p", html: "<p>x</p>" })).toEqual(parent);
    expect(refused("createNode", { parent: "p", type: "Frame", tag: "div" })).toEqual(parent);
    expect(refused("moveNodes", { nodeIds: [card], parent: "p" })).toEqual(parent);
    const both = { message: "`a`, `p` are not pages or nodes.", unknownIds: ["a", "p"] };
    expect(refused("moveNodes", { nodeIds: ["a"], parent: "p" })).toEqual(both);
    expect(refused("duplicateNodes", { nodeIds: ["a"], parent: "p" })).toEqual(both);
  });

  test("a page where a node goes, and a node where a page goes, are not unknown", () => {
    const { page, board, refused } = setup();
    expect(refused("deleteNodes", { nodeIds: [page] })).toEqual({
      message: `\`${page}\` is a page, not a node.`,
      unknownIds: undefined,
    });
    expect(refused("deleteNodes", { nodeIds: [page, "a"] })).toEqual({
      message: `\`a\` is not a node. \`${page}\` is a page, not a node.`,
      unknownIds: ["a"],
    });
    expect(refused("renamePage", { pageId: board, name: "X" }).message).toBe(
      `\`${board}\` is a node, not a page.`,
    );
    expect(refused("deletePage", { pageId: "a" })).toEqual({
      message: "`a` is not a page.",
      unknownIds: ["a"],
    });
  });

  test("a batch names each unknown node once, with all its entries", () => {
    const { card, refused } = setup();
    const updates = [card, "a", "b", "a"].map((nodeId) => ({ nodeId, name: "X" }));
    expect(refused("setNodeProps", { updates })).toEqual({
      message: "`a` (`updates[1]`, `updates[3]`), `b` (`updates[2]`) are not nodes.",
      unknownIds: ["a", "b"],
    });
  });

  test("a long list is cut with a count, the IDs and the entries of one; `unknownIds` has all", () => {
    const { refused, w } = setup();
    const nodeIds = Array.from({ length: MAX_LISTED_IDS + 3 }, (_, i) => `n${i}`);
    const { message, unknownIds } = refused("deleteNodes", { nodeIds });
    expect(message).toEndWith(`\`n${MAX_LISTED_IDS - 1}\` and 3 more are not nodes.`);
    expect(message).not.toContain(`\`n${MAX_LISTED_IDS}\``);
    expect(unknownIds).toEqual(nodeIds);
    const refs = Array.from({ length: MAX_LISTED_IDS + 1 }, (_, i) => ({
      id: "a",
      entry: `updates[${i}]`,
    }));
    expect(missingNodes(w.doc, refs)?.message).toEndWith(" and 1 more) is not a node.");
    expect(missingNodes(w.doc, refs.slice(1))?.message).not.toContain("more");
  });

  test("a read of several nodes names them all", () => {
    const { w, page, board } = setup();
    expect(describeNodes(w.doc, [page, "a", board, "b"])).toEqual({
      ok: false,
      reason: "unknown-node",
      message: "`a`, `b` are not pages or nodes.",
      unknownIds: ["a", "b"],
    });
  });

  test("a property of every object is no ID", () => {
    const { refused } = setup();
    expect(refused("deleteNodes", { nodeIds: ["__proto__", "constructor"] }).unknownIds).toEqual([
      "__proto__",
      "constructor",
    ]);
  });
});
