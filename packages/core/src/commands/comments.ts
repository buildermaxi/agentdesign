import {
  type Comment,
  type CommentId,
  commentTime,
  readCommentText,
  type Reply,
  type ReplyId,
} from "../comments.ts";
import type { NodeId } from "../document.ts";
import type { Patch } from "../patch.ts";
import type { Author } from "../session.ts";
import { missingNodes } from "../unknown-ids.ts";
import {
  type Command,
  type CommandContext,
  hasPage,
  type InputResult,
  invalid,
  readObject,
} from "./contract.ts";

/** Who writes and when, from the session: a comment records both. */
function signature(
  context: CommandContext,
): { ok: true; author: Author; time: string } | { ok: false; message: string } {
  const { author } = context;
  const time = context.time === undefined ? undefined : commentTime(context.time);
  if (author === undefined || time === undefined) {
    return invalid("A comment records who wrote it and when: run it through a session.");
  }
  const copy: Author =
    author.kind === "human" ? { kind: "human" } : { kind: "agent", id: author.id };
  return { ok: true, author: copy, time };
}

function readCommentId(value: unknown, field = "commentId"): InputResult<string> {
  return typeof value === "string" ? { ok: true, value } : invalid(`\`${field}\` must be an ID.`);
}

function notAComment(id: string): { ok: false; message: string } {
  return invalid(`\`${id}\` is not a comment.`);
}

export type AddCommentInput = { nodeId: NodeId; text: string };
export type AddCommentOutput = { commentId: CommentId };

/**
 * Pins a new comment to a node, unresolved, with no reply. Its author and time are the session's
 * (`CommandContext`). Refused on a page or an unknown node.
 */
export const addComment: Command<AddCommentInput, AddCommentOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["nodeId", "text"], []);
    if (!fields.ok) return fields;
    const nodeId = readCommentId(fields.value.nodeId, "nodeId");
    if (!nodeId.ok) return nodeId;
    const text = readCommentText(fields.value.text);
    if (!text.ok) return text;
    return { ok: true, value: { nodeId: nodeId.value, text: text.text } };
  },
  compute(doc, { nodeId, text }, context) {
    if (hasPage(doc, nodeId)) {
      return invalid(`\`${nodeId}\` is a page: a comment is pinned to a node.`);
    }
    const missing = missingNodes(doc, [{ id: nodeId }]);
    if (missing !== undefined) return missing;
    const signed = signature(context);
    if (!signed.ok) return signed;
    const commentId = context.ids.next(doc);
    const comment: Comment = {
      node: nodeId,
      text,
      author: signed.author,
      time: signed.time,
      resolved: false,
      replies: {},
    };
    const patches: Patch[] = [{ op: "add", path: ["comments", commentId], value: comment }];
    return { ok: true, patches, output: { commentId } };
  },
};

export type ReplyToCommentInput = { commentId: CommentId; text: string };
export type ReplyToCommentOutput = { replyId: ReplyId };

/** Adds a reply at the end of a comment's thread, resolved or not, attached or detached. */
export const replyToComment: Command<ReplyToCommentInput, ReplyToCommentOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["commentId", "text"], []);
    if (!fields.ok) return fields;
    const commentId = readCommentId(fields.value.commentId);
    if (!commentId.ok) return commentId;
    const text = readCommentText(fields.value.text);
    if (!text.ok) return text;
    return { ok: true, value: { commentId: commentId.value, text: text.text } };
  },
  compute(doc, { commentId, text }, context) {
    if (!Object.hasOwn(doc.comments, commentId)) return notAComment(commentId);
    const signed = signature(context);
    if (!signed.ok) return signed;
    const replyId = context.ids.next(doc);
    const reply: Reply = { text, author: signed.author, time: signed.time };
    const patches: Patch[] = [
      { op: "add", path: ["comments", commentId, "replies", replyId], value: reply },
    ];
    return { ok: true, patches, output: { replyId } };
  },
};

export type ResolveCommentInput = { commentId: CommentId; resolved: boolean };
export type ResolveCommentOutput = Record<string, never>;

/**
 * Marks a comment resolved, or unresolved again with `resolved: false` (default `true`). A comment
 * already so changes nothing.
 */
export const resolveComment: Command<ResolveCommentInput, ResolveCommentOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["commentId"], ["resolved"]);
    if (!fields.ok) return fields;
    const commentId = readCommentId(fields.value.commentId);
    if (!commentId.ok) return commentId;
    const { resolved = true } = fields.value;
    if (typeof resolved !== "boolean") return invalid("`resolved` must be a boolean.");
    return { ok: true, value: { commentId: commentId.value, resolved } };
  },
  compute(doc, { commentId, resolved }) {
    if (!Object.hasOwn(doc.comments, commentId)) return notAComment(commentId);
    const patches: Patch[] =
      doc.comments[commentId]?.resolved === resolved
        ? []
        : [{ op: "update", path: ["comments", commentId, "resolved"], value: resolved }];
    return { ok: true, patches, output: {} };
  },
};

export type DeleteCommentInput = { commentId: CommentId };
export type DeleteCommentOutput = Record<string, never>;

/** Deletes a comment with its whole thread: one `remove`, which undo puts back as it was. */
export const deleteComment: Command<DeleteCommentInput, DeleteCommentOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["commentId"], []);
    if (!fields.ok) return fields;
    const commentId = readCommentId(fields.value.commentId);
    if (!commentId.ok) return commentId;
    return { ok: true, value: { commentId: commentId.value } };
  },
  compute(doc, { commentId }) {
    if (!Object.hasOwn(doc.comments, commentId)) return notAComment(commentId);
    const patches: Patch[] = [{ op: "remove", path: ["comments", commentId] }];
    return { ok: true, patches, output: {} };
  },
};
