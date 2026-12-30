import type { Document, NodeId } from "./document.ts";
import type { Author } from "./session.ts";
import { trimOf } from "./trim.ts";

/** A comment's ID, from the same generator as pages and nodes. */
export type CommentId = string;
/** A reply's ID, from the same generator as pages and nodes. */
export type ReplyId = string;

/** A reply in a comment's thread. `time` is an ISO 8601 UTC time with milliseconds. */
export type Reply = { text: string; author: Author; time: string };

/**
 * A comment pinned to a node, with its replies. `node` may name a node that no longer exists: the
 * comment is then detached, and kept. `time` is when it was made, as an ISO 8601 UTC time with
 * milliseconds. Replies are a dictionary, ordered by time then ID (`repliesInOrder`).
 */
export type Comment = {
  node: NodeId;
  text: string;
  author: Author;
  time: string;
  resolved: boolean;
  replies: Record<ReplyId, Reply>;
};

/** The longest comment or reply, in UTF-16 code units. */
export const MAX_COMMENT_LENGTH = 5000;

/** What is taken off both ends of a comment, its line breaks being `\n`. */
const BLANK: ReadonlySet<string> = new Set([" ", "\t", "\n"]);

export type CommentTextResult = { ok: true; text: string } | { ok: false; message: string };

/**
 * The text of a comment or reply as it is stored: line breaks as `\n`, no space or line break at
 * either end. Refused: a non-string, an empty text, a control character other than a tab or a line
 * break, and a text longer than `MAX_COMMENT_LENGTH`.
 */
export function readCommentText(value: unknown): CommentTextResult {
  if (typeof value !== "string") return { ok: false, message: "`text` must be a string." };
  const text = trimOf(value.replaceAll(/\r\n?/g, "\n"), BLANK);
  if (text === "") return { ok: false, message: "`text` must not be empty." };
  if (text.length > MAX_COMMENT_LENGTH) {
    return { ok: false, message: `\`text\` must be at most ${MAX_COMMENT_LENGTH} characters.` };
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a) || code === 0x7f) {
      return {
        ok: false,
        message: "`text` must not hold a control character other than a tab or a line break.",
      };
    }
  }
  return { ok: true, text };
}

/** True for a text `readCommentText` stores unchanged. */
export function isCommentText(value: unknown): value is string {
  const read = readCommentText(value);
  return read.ok && read.text === value;
}

const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** `ms` since the epoch as a comment's time, or `undefined` past what a date can hold. */
export function commentTime(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  const text = date.toISOString();
  return TIME_PATTERN.test(text) ? text : undefined;
}

/** True for a time as `commentTime` writes it. */
export function isCommentTime(value: unknown): value is string {
  if (typeof value !== "string" || !TIME_PATTERN.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

/** Oldest first; the same time is ordered by ID, so every reader shows the same order. */
function byTime<T extends { time: string }>([idA, a]: [string, T], [idB, b]: [string, T]): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

/** A comment's replies, oldest first. */
export function repliesInOrder(comment: Comment): [ReplyId, Reply][] {
  return Object.entries(comment.replies).toSorted(byTime);
}

/** The document's comments, oldest first. */
export function commentsInOrder(doc: Document): [CommentId, Comment][] {
  return Object.entries(doc.comments).toSorted(byTime);
}

/** True when the node a comment is attached to is no longer in the document. */
export function isDetached(doc: Document, comment: Comment): boolean {
  return !Object.hasOwn(doc.nodes, comment.node);
}
