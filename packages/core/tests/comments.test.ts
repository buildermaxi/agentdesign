import { describe, expect, test } from "bun:test";
import {
  commentsInOrder,
  commentTime,
  createDocument,
  createIdGenerator,
  createSession,
  executeCommand,
  isCommentText,
  isDetached,
  MAX_COMMENT_LENGTH,
  readCommentText,
  repliesInOrder,
  serializeDocument,
  validateDocument,
} from "../src/index.ts";
import { growthRatio, workspace } from "./helpers.ts";

/** A page, an artboard with a text, and a comment on the text. */
function withComment() {
  const w = workspace();
  const pageId = w.page();
  const board = w.frame(pageId);
  const title = w.text(board, "Hello");
  const { commentId } = w.ok<{ commentId: string }>("addComment", {
    nodeId: title,
    text: "Bigger?",
  }).output;
  return { w, pageId, board, title, commentId };
}

/** A comment by the human on node 1-a, written at `time`. */
function commentAt(time: string) {
  return {
    node: "1-a",
    text: "x",
    author: { kind: "human" } as const,
    time,
    resolved: false,
    replies: {},
  };
}

/** One with `length` tabs inside. */
const readSpaced = (length: number) =>
  expect(readCommentText(`a${"\t".repeat(length)}b`).ok).toBe(false);

describe("comment text", () => {
  test("is stored with `\\n` line breaks and nothing blank at either end", () => {
    expect(readCommentText("  one\r\ntwo\rthree\n\t")).toEqual({
      ok: true,
      text: "one\ntwo\nthree",
    });
    expect(readCommentText("tab\tinside")).toEqual({ ok: true, text: "tab\tinside" });
    expect(isCommentText("one\ntwo")).toBe(true);
    expect(isCommentText(" one")).toBe(false);
    expect(isCommentText("one\r\ntwo")).toBe(false);
    // Any other space is part of what was written.
    expect(readCommentText("\u00a0one\u00a0 ")).toEqual({ ok: true, text: "\u00a0one\u00a0" });
    expect(readCommentText(" \r\n\t").ok).toBe(false);
  });

  test("is read in linear time, one that is refused for its length too", () => {
    expect(growthRatio(readSpaced, 6000, 48_000)).toBeLessThan(24);
  }, 60_000);

  test("a detached comment's node ID is never handed out again: the comment stays detached", () => {
    const { w, title, commentId } = withComment();
    w.ok("deleteNodes", { nodeIds: [title] });
    expect(isDetached(w.doc, w.doc.comments[commentId]!)).toBe(true);
    // A file opened again starts a session whose generator counts from 1 with the same suffix.
    const fresh = createIdGenerator("t");
    const handed = Array.from({ length: 20 }, () => fresh.next(w.doc));
    expect(handed).not.toContain(title);
  });

  test.each([
    ["empty", ""],
    ["blank", " \n\t "],
    ["a control character", "a\u0001b"],
    ["DEL", "a\u007fb"],
    ["too long", "x".repeat(MAX_COMMENT_LENGTH + 1)],
    ["not a string", 3],
  ] as const)("refuses %s", (_, text) => {
    expect(readCommentText(text).ok).toBe(false);
  });

  test("takes up to MAX_COMMENT_LENGTH characters", () => {
    expect(readCommentText("x".repeat(MAX_COMMENT_LENGTH)).ok).toBe(true);
  });

  test("times are ISO 8601 UTC with milliseconds; past what a date holds, none", () => {
    expect(commentTime(Date.UTC(2026, 0, 31, 9, 30))).toBe("2026-01-31T09:30:00.000Z");
    expect(commentTime(Number.NaN)).toBeUndefined();
    expect(commentTime(8.64e15 + 1)).toBeUndefined();
    // A year past 9999 is written with six digits: not the stored form.
    expect(commentTime(Date.UTC(10_000, 0, 1))).toBeUndefined();
  });
});

describe("addComment", () => {
  test("pins an unresolved comment with no reply to a node, signed by the session", () => {
    const { w, title, commentId } = withComment();
    expect(w.doc.comments[commentId]).toEqual({
      node: title,
      text: "Bigger?",
      author: { kind: "human" },
      time: "2026-01-31T09:30:00.000Z",
      resolved: false,
      replies: {},
    });
  });

  test("records an agent as the author when an agent runs it", () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "s" });
    const agent = { kind: "agent", id: "claude" } as const;
    const human = { kind: "human" } as const;
    const page = session.execute("createPage", { name: "P" }, { author: human, time: 0 });
    if (!page.ok) throw new Error(page.message);
    const board = session.execute(
      "createArtboard",
      { pageId: page.output.pageId, name: "A", width: 10, height: 10 },
      { author: human, time: 0 },
    );
    if (!board.ok) throw new Error(board.message);
    const added = session.execute(
      "addComment",
      { nodeId: board.output.nodeId, text: "From an agent" },
      { author: agent, time: 86_400_000 },
    );
    if (!added.ok) throw new Error(added.message);
    expect(session.document.comments[added.output.commentId]).toMatchObject({
      author: agent,
      time: "1970-01-02T00:00:00.000Z",
    });
    // One history entry, undone like any other.
    session.undo();
    expect(session.document.comments).toEqual({});
  });

  test("gets an ID no page, node, comment or reply holds", () => {
    const { w, commentId } = withComment();
    const ids = new Set([
      ...Object.keys(w.doc.pages),
      ...Object.keys(w.doc.nodes),
      ...Object.keys(w.doc.comments),
    ]);
    expect(ids.size).toBe(
      Object.keys(w.doc.pages).length +
        Object.keys(w.doc.nodes).length +
        Object.keys(w.doc.comments).length,
    );
    // A fresh generator with the same suffix skips the comment's and the reply's IDs.
    const reply = w.ok<{ replyId: string }>("replyToComment", { commentId, text: "ok" }).output;
    const fresh = createIdGenerator("t");
    const handed = Array.from({ length: 10 }, () => fresh.next(w.doc));
    expect(handed).not.toContain(commentId);
    expect(handed).not.toContain(reply.replyId);
  });

  test.each([
    ["an unknown node", { nodeId: "zz-unknown", text: "x" }, "rejected", "not a node"],
    ["a page", "page", "rejected", "is a page"],
    ["an empty text", { text: "  " }, "invalid-input", "empty"],
    ["a text that is not a string", { text: 1 }, "invalid-input", "string"],
    ["a node ID that is not a string", { nodeId: 1, text: "x" }, "invalid-input", "nodeId"],
    ["an extra key", { extra: true }, "invalid-input", "extra"],
    ["a missing text", { text: undefined }, "invalid-input", "text"],
  ] as const)("refuses %s", (_, change, reason, message) => {
    const { w, pageId, title } = withComment();
    const base: Record<string, unknown> = { nodeId: title, text: "x" };
    const input: Record<string, unknown> =
      change === "page" ? { ...base, nodeId: pageId } : { ...base, ...(change as object) };
    for (const key of Object.keys(input)) if (input[key] === undefined) delete input[key];
    w.rejected("addComment", input, reason, message);
  });

  test("refuses to run without an author and a time: only a session signs it", () => {
    const { w, title } = withComment();
    const before = serializeDocument(w.doc);
    const result = executeCommand(
      w.doc,
      "addComment",
      { nodeId: title, text: "x" },
      { ids: createIdGenerator("u") },
    );
    expect(result).toMatchObject({ ok: false, reason: "rejected" });
    if (!result.ok) expect(result.message).toContain("session");
    expect(serializeDocument(w.doc)).toBe(before);
  });
});

describe("replyToComment", () => {
  test("adds replies in order, to a resolved or a detached comment too", () => {
    const { w, title, commentId } = withComment();
    const first = w.ok<{ replyId: string }>("replyToComment", { commentId, text: "  Sure\r\n " });
    w.ok("resolveComment", { commentId });
    const second = w.ok<{ replyId: string }>("replyToComment", { commentId, text: "Again" });
    w.ok("deleteNodes", { nodeIds: [title] });
    const third = w.ok<{ replyId: string }>("replyToComment", { commentId, text: "Gone?" });
    const comment = w.doc.comments[commentId];
    if (comment === undefined) throw new Error("no comment");
    expect(repliesInOrder(comment).map(([id, reply]) => [id, reply.text])).toEqual([
      [first.output.replyId, "Sure"],
      [second.output.replyId, "Again"],
      [third.output.replyId, "Gone?"],
    ]);
    // Replying does not reopen it.
    expect(comment.resolved).toBe(true);
    expect(first.patches).toEqual([
      {
        op: "add",
        path: ["comments", commentId, "replies", first.output.replyId],
        value: { text: "Sure", author: { kind: "human" }, time: "2026-01-31T09:30:00.000Z" },
      },
    ]);
  });

  test.each([
    ["an unknown comment", { commentId: "zz-unknown" }, "rejected", "not a comment"],
    ["a node ID", "node", "rejected", "not a comment"],
    ["an empty text", { text: "" }, "invalid-input", "empty"],
    ["a control character", { text: "a\u0000" }, "invalid-input", "control"],
    ["an extra key", { replyId: "x" }, "invalid-input", "replyId"],
  ] as const)("refuses %s", (_, change, reason, message) => {
    const { w, title, commentId } = withComment();
    const base = { commentId, text: "ok" };
    const input = change === "node" ? { ...base, commentId: title } : { ...base, ...change };
    w.rejected("replyToComment", input, reason, message);
  });
});

describe("resolveComment", () => {
  test("resolves, reopens, and changes nothing when already so", () => {
    const { w, commentId } = withComment();
    expect(w.ok("resolveComment", { commentId }).patches).toEqual([
      { op: "update", path: ["comments", commentId, "resolved"], value: true },
    ]);
    expect(w.ok("resolveComment", { commentId, resolved: true }).patches).toEqual([]);
    expect(w.ok("resolveComment", { commentId, resolved: false }).patches).toEqual([
      { op: "update", path: ["comments", commentId, "resolved"], value: false },
    ]);
    expect(w.doc.comments[commentId]?.resolved).toBe(false);
  });

  test.each([
    ["an unknown comment", { commentId: "zz-unknown" }, "rejected", "not a comment"],
    ["a resolved that is not a boolean", { resolved: "yes" }, "invalid-input", "boolean"],
    ["an ID that is not a string", { commentId: 4 }, "invalid-input", "commentId"],
  ] as const)("refuses %s", (_, change, reason, message) => {
    const { w, commentId } = withComment();
    w.rejected("resolveComment", { commentId, ...change }, reason, message);
  });
});

describe("deleteComment", () => {
  test("removes the whole thread in one patch, which the inverse restores", () => {
    const { w, commentId } = withComment();
    w.ok("replyToComment", { commentId, text: "One" });
    w.ok("replyToComment", { commentId, text: "Two" });
    expect(w.ok("deleteComment", { commentId }).patches).toEqual([
      { op: "remove", path: ["comments", commentId] },
    ]);
    expect(w.doc.comments).toEqual({});
  });

  test.each([
    ["an unknown comment", { commentId: "zz-unknown" }, "rejected", "not a comment"],
    ["a missing ID", {}, "invalid-input", "commentId"],
  ] as const)("refuses %s", (_, input, reason, message) => {
    const { w } = withComment();
    w.rejected("deleteComment", input, reason, message);
  });
});

describe("comments and nodes", () => {
  test("deleting a node keeps its comment, detached; undo attaches it again", () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "d" });
    const meta = { author: { kind: "human" } as const, time: 0 };
    const page = session.execute("createPage", { name: "P" }, meta);
    if (!page.ok) throw new Error(page.message);
    const board = session.execute(
      "createArtboard",
      { pageId: page.output.pageId, name: "A", width: 10, height: 10 },
      { ...meta, time: 1000 },
    );
    if (!board.ok) throw new Error(board.message);
    const added = session.execute(
      "addComment",
      { nodeId: board.output.nodeId, text: "Hi" },
      { ...meta, time: 2000 },
    );
    if (!added.ok) throw new Error(added.message);
    session.execute("deleteNodes", { nodeIds: [board.output.nodeId] }, { ...meta, time: 3000 });
    const comment = session.document.comments[added.output.commentId];
    if (comment === undefined) throw new Error("the comment went with its node");
    expect(isDetached(session.document, comment)).toBe(true);
    expect(validateDocument(session.document).ok).toBe(true);
    session.undo();
    expect(isDetached(session.document, comment)).toBe(false);
  });

  test("comments come oldest first, the same time ordered by ID", () => {
    const doc = createDocument();
    doc.comments["b-a"] = commentAt("2026-01-01T00:00:00.000Z");
    doc.comments["c-a"] = commentAt("2025-01-01T00:00:00.000Z");
    doc.comments["a-a"] = commentAt("2026-01-01T00:00:00.000Z");
    expect(commentsInOrder(doc).map(([id]) => id)).toEqual(["c-a", "a-a", "b-a"]);
  });
});
