import {
  type Checkpoint,
  type CheckpointFailure,
  isCheckpointName,
  MAX_CHECKPOINTS,
} from "./checkpoints.ts";
import { type CommandOutput, executeCommand, type ExecuteResult } from "./commands/registry.ts";
import type { MeasuredWidths } from "./artboards.ts";
import type { CommentId } from "./comments.ts";
import type { Document, Relation } from "./document.ts";
import { createDocumentText } from "./document-text.ts";
import { createIdGenerator, type IdGenerator } from "./ids.ts";
import { applyPatches, type Patch, type PathSegment } from "./patch.ts";
import { heldIds } from "./read-tree.ts";
import {
  authorKey,
  dependencyPaths,
  pathsOf,
  targetKey,
  targetOf,
  topChanges,
  topConflicts,
  type UndoConflict,
  type UndoneChange,
  type UndoTarget,
  WrittenPaths,
} from "./undo-author.ts";
import { validateDocument } from "./validate-document.ts";

/** Who made a change: the human at the app, or an agent identified by `id`. */
export type Author = { kind: "human" } | { kind: "agent"; id: string };

/** The most history entries kept. Beyond it, the oldest entry is dropped. */
export const HISTORY_LIMIT = 250;
/** Two commands by the same author at most this many milliseconds apart share a history entry. */
export const MERGE_WINDOW_MS = 250;

export type HistoryResult =
  | { ok: true; patches: Patch[] }
  | { ok: false; reason: "nothing-to-undo" | "nothing-to-redo"; message: string };

/**
 * The outcome of `undoAuthor`. A success says how many of the author's entries it undid, what it
 * did to each target they touched, and `olderDropped`: some of the author's entries had already
 * left the history (past `HISTORY_LIMIT`), so they were not undone; never when going back to a
 * checkpoint, which then is `expired`. A conflict or a refused checkpoint changed nothing.
 */
export type UndoAuthorResult =
  | (UndoAuthorSuccess & {
      /** The patches applied, in order: none when the author had nothing left to undo. */
      patches: Patch[];
    })
  | UndoAuthorConflict
  | CheckpointFailure;

/** `undoAuthor`'s outcome without its patches: what the renderer tells the main process. */
export type UndoAuthorOutcome = UndoAuthorSuccess | UndoAuthorConflict | CheckpointFailure;
export type UndoAuthorSuccess = {
  ok: true;
  entries: number;
  /** What was done to each target, a node inside another with the same change left out. */
  changes: UndoneChange[];
  /** How many targets were changed, those left out of `changes` included. */
  changeCount: number;
  olderDropped: boolean;
};
export type UndoAuthorConflict = {
  ok: false;
  reason: "conflict";
  message: string;
  /**
   * The targets concerned, a node inside another one concerned left out: its authors are in the
   * `by` of that one.
   */
  conflicts: UndoConflict[];
  /** How many targets are concerned, those left out of `conflicts` included. */
  conflictCount: number;
};

/** The document has no comment with the ID given: nothing changed. */
export type UnknownComment = { ok: false; reason: "unknown-comment"; message: string };

/** The outcome of `undoComment`, as `undoAuthor`'s: `olderDropped` is about the comment's changes. */
export type UndoCommentResult =
  | (UndoAuthorSuccess & { patches: Patch[] })
  | UndoAuthorConflict
  | UnknownComment;
/** `undoComment`'s outcome without its patches: what the renderer tells the main process. */
export type UndoCommentOutcome = UndoAuthorSuccess | UndoAuthorConflict | UnknownComment;

/**
 * What the history holds of the changes made for a comment: how many entries `undoComment` by the
 * human would undo, and whether others had already left it (past `HISTORY_LIMIT`).
 */
export type CommentChanges = { entries: number; olderDropped: boolean };

/**
 * The outcome of `applyBlock`: the patches applied, or why the block could not be applied
 * (`invalid-block`: a patch does not apply, or the document would not be valid). A refusal changed
 * nothing.
 */
export type BlockResult =
  | { ok: true; patches: Patch[] }
  | { ok: false; reason: "invalid-block"; message: string }
  | UnknownComment;

/**
 * The end of a gesture: the patches applied to end it (none for a commit), in order, and for a
 * commit, `committed`: every change the gesture made, as one batch (empty for a cancel).
 */
export type GestureEnd = { patches: Patch[]; changed: boolean; committed: Patch[] };

export type SessionOptions = {
  /** Modified in place by the session from now on. */
  document: Document;
  /** See `createIdGenerator`. */
  sessionSuffix: string;
  /** Tests only. Defaults to `HISTORY_LIMIT`. */
  historyLimit?: number;
  /** Defaults to `MERGE_WINDOW_MS`. The server with no window sets 0: one entry per write. */
  mergeWindowMs?: number;
};

export type Session = {
  readonly document: Document;
  /**
   * Runs a command (see `executeCommand`). A success with at least one patch is recorded in the
   * history; anything else leaves the history as it was. `time` is in milliseconds, from the
   * caller: `core` does not read the clock. `stillWanted`, if given, is asked once the command is
   * computed, just before it changes the document: `false` throws `CommandExpired` and changes
   * nothing (a caller whose own caller gave up while a long command was computed).
   *
   * `forComment`, the comment the change is made for (#206), tags its history entry: `undoComment`
   * undoes the entries of one comment, and entries of different comments, or of none, never merge.
   * `invalid-input` when the document has no such comment. Not during a gesture, which has no tag:
   * that throws.
   *
   * `ids` gives the IDs it creates in place of the session's own: those of an operation that ran
   * somewhere else first (`runEdit`), which must be the same here. `widths`: see `CommandContext`.
   */
  execute<N extends string>(
    name: N,
    input: unknown,
    meta: {
      author: Author;
      time: number;
      forComment?: CommentId | undefined;
      stillWanted?: () => boolean;
      ids?: IdGenerator;
      widths?: MeasuredWidths | undefined;
    },
  ): ExecuteResult<CommandOutput<N>>;
  /**
   * Undoes the last entry, and returns the patches applied. During a gesture, cancels the gesture
   * instead (see `cancelGesture`) and does nothing else.
   */
  undo(): HistoryResult;
  /**
   * Redoes the last undone entry, and returns the patches applied. During a gesture, cancels the
   * gesture instead and does nothing else.
   */
  redo(): HistoryResult;
  /**
   * Undoes the entries of `author` still in the history, newest first, and leaves every other
   * author's alone: one new history entry, which never merges, so Undo takes it back. Entries it
   * undid, and the entry itself, are skipped by a later call while that entry is in the history.
   *
   * Never takes back a later change of someone else: if an entry to undo wrote a path that another
   * author wrote after it (the same path, inside it or around it), or if the document undone would
   * not be valid (a node someone else filled, a token someone else used), it is a conflict, and
   * nothing changes. An undo by `undoAuthor` or `undoComment` still in the history and the entries
   * it undid cancel out: whoever made them, they are neither undone nor a later change. Throws during a gesture: the caller waits for it to end. `stillWanted` is as
   * for `execute`: asked once the undo is computed, `false` throws `CommandExpired` and changes
   * nothing.
   *
   * With `to`, a checkpoint of `author`, only the entries after it, by the same rules.
   *
   * With `preview`, says what it would do, a conflict included, and changes nothing.
   */
  undoAuthor(meta: {
    author: Author;
    time: number;
    to?: string;
    preview?: boolean;
    stillWanted?: () => boolean;
  }): UndoAuthorResult;
  /**
   * Undoes the entries made for comment `commentId` (`forComment`) still in the history, as
   * `undoAuthor` does with an author's: all of them for the human, its own only for an agent. Any
   * later change not undone with them is a conflict, one of the same author for another comment
   * included. The new entry is `author`'s, and has no tag. `unknown-comment` when the document has
   * no such comment.
   */
  undoComment(meta: {
    author: Author;
    time: number;
    commentId: CommentId;
    stillWanted?: () => boolean;
  }): UndoCommentResult;
  /** What `undoComment` by the human would find for comment `commentId`. */
  commentChanges(commentId: CommentId): CommentChanges;
  /**
   * Sets a checkpoint named `name` (`isCheckpointName`) after the last entry of `author` in the
   * history, and returns its ID. That entry takes no more commands: a write just after the point
   * lands after it. The point stays after that entry whatever is undone or redone later. Kept with
   * the history, not in the document; past `MAX_CHECKPOINTS`, the oldest is dropped. Throws during
   * a gesture: the caller waits for it to end.
   */
  checkpoint(meta: { author: Author; time: number; name: string }): string;
  /** The checkpoints of `author`, oldest first. */
  checkpoints(author: Author): Checkpoint[];
  /**
   * Those of `ids` that name something here: in the committed document (`heldIds`), or a
   * checkpoint, whoever set it.
   */
  holds(ids: readonly string[]): string[];
  /**
   * Applies `patches`, built elsewhere on a copy of this document (a transaction's block), as
   * **one** history entry by `author`, which never merges with the entry before or after it. All or
   * nothing: a patch that does not apply, or a document that would not be valid, changes nothing
   * (`invalid-block`). An empty block adds no entry. Throws during a gesture: the caller waits for
   * it to end. `stillWanted` is as for `execute`: asked once the block is applied and checked,
   * `false` takes it back and throws `CommandExpired`. The patches are applied as given: the
   * caller passes values no one else holds. `forComment` is as for `execute`: `unknown-comment`
   * when the document, before the block, has no such comment.
   */
  applyBlock(
    patches: readonly Patch[],
    meta: {
      author: Author;
      time: number;
      forComment?: CommentId | undefined;
      stillWanted?: () => boolean;
    },
  ): BlockResult;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** The number of the last entry of the history, which has the change just made: `0` with none. */
  readonly lastEntry: number;
  /**
   * Whether what each entry changed stands: `false` for one undone, by Undo or by an undo of its
   * author's or its comment's work. An entry that left the history is not there: whether past its
   * limit or, undone, once something else was done, what was last said of it holds for good.
   */
  entriesStanding(): ReadonlyMap<number, boolean>;
  /**
   * Opens a gesture by `author` (a drag, a resize, a nudge): every command it runs is applied to
   * the document at once, and the history only learns of them when the gesture ends. Throws if a
   * gesture is already open.
   */
  beginGesture(meta: { author: Author; time: number }): void;
  /** The author of the open gesture, or `null` when none is open. */
  readonly gesture: Author | null;
  /**
   * Ends the open gesture and keeps its changes as **one** history entry, which never merges with
   * the entry before or after it. A gesture that changed nothing adds no entry. `changed` says
   * whether the document differs from before the gesture. Throws if no gesture is open.
   *
   * With `as`, what ran was no gesture but a command made elsewhere, run as one to be taken back
   * whole: `command` keeps it as `execute` would, `merged` in the entry before it when that one is
   * by the same author and may still take more, whatever the time between the two.
   */
  commitGesture(as?: "command" | "merged"): GestureEnd;
  /**
   * Ends the open gesture and undoes every change it made: the document and the history are
   * exactly as before it. Returns the patches applied to undo them. Throws if no gesture is open.
   */
  cancelGesture(): GestureEnd;
  /**
   * Remembers the document and its history as they are, until the mark is taken back or forgotten: a
   * host that saves before it answers takes back what it could not save. One mark at a time. Throws
   * during a gesture.
   */
  mark(): SessionMark;
  /**
   * The document as its history knows it: the live document, or during a gesture a copy of it
   * without the gesture's changes. What an agent reads while the human drags.
   */
  committedDocument(): Document;
  /**
   * The document's file text, `serializeDocument(document)`: only what changed since the last call
   * is serialized again (#66). The live document, a gesture's changes included.
   */
  serialize(): string;
};

/** See `Session.mark`. Either method ends it; the other then throws. */
export type SessionMark = {
  /**
   * Brings the document, the history (what could be redone too) and the checkpoints back to what
   * they were at the mark, as if nothing had been run since. Only the IDs given stay used. Throws
   * during a gesture.
   */
  takeBack(): void;
  /** Keeps what was run since. */
  forget(): void;
};

type Entry = {
  /**
   * Rises with each new entry. Undo and redo keep it, so the history is always sorted by it: what
   * comes after a checkpoint is what has a higher one.
   */
  seq: number;
  author: Author;
  /** The comment it was made for (`forComment`). */
  forComment?: CommentId | undefined;
  /** Time of the entry's last command, for the sliding merge window. */
  time: number;
  /** Patches that undo the entry, in order. */
  undo: Patch[];
  /** Patches that redo it, in order. */
  redo: Patch[];
  /**
   * A committed gesture, an undo entry (`undoAuthor`, `undoComment`), a block, or the entry a
   * checkpoint follows: no command merges into it.
   */
  sealed: boolean;
  /** For an undo entry, the entries it undid. */
  inverts?: ReadonlySet<Entry>;
  /**
   * For an undo entry, whose work (`workKeys`) the entries it undid that left the history were:
   * undoing this entry brings back changes no history entry holds any more.
   */
  outlived?: Set<string> | undefined;
  /** Those of `outlived` that undoing this entry added to `dropped`: redoing it takes them out. */
  broughtBack?: readonly string[] | undefined;
};

/** What `undoComment` by `author` undoes: one key per comment, and per comment and agent. */
function commentKey(commentId: CommentId, author: Author): string {
  return JSON.stringify(["comment", commentId, ...(author.kind === "human" ? [] : [author.id])]);
}

/** One key per undo that covers `entry`: its author's, and those of the comment it was made for. */
function workKeys({ author, forComment }: Entry): string[] {
  if (forComment === undefined) return [authorKey(author)];
  return [
    ...new Set([
      authorKey(author),
      commentKey(forComment, { kind: "human" }),
      commentKey(forComment, author),
    ]),
  ];
}

/** A checkpoint of `author`: after its entry `after`, or before all of them (see `checkpoint`). */
type Point = {
  id: string;
  name: string;
  author: Author;
  time: number;
  after: number;
  /** Expired once an entry of `author` with this `seq` or a higher one left the history. */
  expiresWith: number;
};

type Gesture = { author: Author; time: number; undo: Patch[]; redo: Patch[] };

/** Thrown by `execute` when `stillWanted` says no: the document and the history are untouched. */
export class CommandExpired extends Error {
  constructor(name: string) {
    super(`${name} was computed after its caller stopped waiting for it: it was not applied.`);
    this.name = "CommandExpired";
  }
}

/**
 * A document with its undo / redo history. Every change to `document` must go through the
 * session, or the history no longer fits it.
 */
export function createSession(options: SessionOptions): Session {
  const { document, historyLimit = HISTORY_LIMIT, mergeWindowMs = MERGE_WINDOW_MS } = options;
  if (!Number.isSafeInteger(historyLimit) || historyLimit < 1) {
    throw new RangeError(`createSession: historyLimit must be a positive integer.`);
  }
  if (!(mergeWindowMs >= 0)) {
    throw new RangeError(`createSession: mergeWindowMs must be a non-negative number.`);
  }
  const context = { ids: createIdGenerator(options.sessionSuffix) };
  /** Told of every patch applied to `document`, by every path below that changes it. */
  const text = createDocumentText();
  const undoStack: Entry[] = [];
  const redoStack: Entry[] = [];
  /** False right after an undo or a redo: the next command starts a new entry. */
  let canMerge = false;
  let gesture: Gesture | null = null;
  /**
   * Whose work (`workKeys`) in the document left the history past its limit: an entry, not an undo
   * one and not undone by one, or one brought back by undoing an undo entry.
   */
  const dropped = new Set<string>();
  let lastSeq = 0;
  /** The `seq` of each author's last entry that left the history past its limit. */
  const lastDropped = new Map<string, number>();
  /** Oldest first. */
  const points: Point[] = [];
  let lastPoint = 0;
  /** While a mark is set, the patches that undo each change made since, in the order of the changes. */
  let sinceMark: (readonly Patch[])[] | null = null;

  function push(entry: Omit<Entry, "seq">): void {
    undoStack.push({ ...entry, seq: ++lastSeq });
    if (undoStack.length <= historyLimit) return;
    const oldest = undoStack.shift() as Entry;
    lastDropped.set(authorKey(oldest.author), oldest.seq);
    if (oldest.inverts !== undefined) return;
    // Undone already: what it changed is no longer in the document, unless that undo is undone.
    const undoneBy = undoStack.find((later) => later.inverts?.has(oldest) === true);
    if (undoneBy === undefined) for (const key of workKeys(oldest)) dropped.add(key);
    else for (const key of workKeys(oldest)) (undoneBy.outlived ??= new Set()).add(key);
  }

  /**
   * The undo entries in the history and the entries they undid, whoever made them: together they
   * changed nothing, so an undo neither undoes them nor finds them in its way.
   */
  function settled(): Set<Entry> {
    const found = new Set<Entry>();
    for (const entry of undoStack) {
      if (entry.inverts === undefined) continue;
      found.add(entry);
      for (const inverted of entry.inverts) found.add(inverted);
    }
    return found;
  }

  /** The entries of `author` after entry `after` that `undoAuthor` undoes, newest first. */
  function undoable(author: Author, after: number): Entry[] {
    const skipped = settled();
    return undoStack
      .filter((entry) => entry.seq > after && sameAuthor(entry.author, author))
      .filter((entry) => !skipped.has(entry))
      .toReversed();
  }

  /** The entries made for comment `commentId` that `undoComment` by `author` undoes, newest first. */
  function undoableFor(commentId: CommentId, author: Author): Entry[] {
    const skipped = settled();
    return undoStack
      .filter((entry) => entry.forComment === commentId && !skipped.has(entry))
      .filter((entry) => author.kind === "human" || sameAuthor(entry.author, author))
      .toReversed();
  }

  /** Why nothing can be done for comment `id`, or `undefined` when the document has it. */
  function unknownComment(id: CommentId | undefined): UnknownComment | undefined {
    if (id === undefined || Object.hasOwn(document.comments, id)) return undefined;
    return {
      ok: false,
      reason: "unknown-comment",
      message: `\`${id}\` is not a comment of the document: nothing was changed.`,
    };
  }

  function hasExpired(point: Point): boolean {
    return (lastDropped.get(authorKey(point.author)) ?? 0) >= point.expiresWith;
  }

  /** The checkpoint `id` of `author`, or why it cannot be gone back to. */
  function findPoint(id: string, author: Author): { ok: true; point: Point } | CheckpointFailure {
    const point = points.find((known) => known.id === id);
    if (point === undefined) {
      return {
        ok: false,
        reason: "unknown-checkpoint",
        message:
          `Nothing was undone: \`${id}\` is no checkpoint of this document. Checkpoints are kept ` +
          `in memory while it is open, the last ${MAX_CHECKPOINTS} only.`,
      };
    }
    if (!sameAuthor(point.author, author)) {
      return {
        ok: false,
        reason: "foreign-checkpoint",
        message: `Nothing was undone: checkpoint \`${id}\` was set by someone else, not by you.`,
      };
    }
    if (hasExpired(point)) {
      return {
        ok: false,
        reason: "expired",
        message:
          `Nothing was undone: the history, which keeps the last ${historyLimit} entries, no longer ` +
          `goes back to checkpoint \`${id}\` ("${point.name}").`,
      };
    }
    return { ok: true, point };
  }

  /**
   * Undoes `undone`, entries of the history newest first, as one new entry by `author`; or, if a
   * later entry left in place is in the way, changes nothing and says which targets are concerned.
   */
  function undoEntries(
    undone: readonly Entry[],
    asked: {
      /** The session's method, for `CommandExpired`. */
      name: string;
      author: Author;
      time: number;
      stillWanted: (() => boolean) | undefined;
      preview?: boolean;
      olderDropped: boolean;
      conflict: ConflictText;
    },
  ): (UndoAuthorSuccess & { patches: Patch[] }) | UndoAuthorConflict {
    const { name, author, time, stillWanted, olderDropped, conflict } = asked;
    if (undone.length === 0) {
      return { ok: true, patches: [], entries: 0, changes: [], changeCount: 0, olderDropped };
    }
    const undoing = new Set(undone);
    const skipped = settled();
    const stays = (entry: Entry) => !undoing.has(entry) && !skipped.has(entry);
    // Newest first: each entry to undo is checked against what stays of those after it.
    const later = new WrittenPaths();
    const conflicts = new Conflicts();
    let oldest = undoStack.length;
    for (let i = undoStack.length - 1; i >= 0; i--) {
      const entry = undoStack[i] as Entry;
      if (stays(entry)) for (const patch of entry.redo) later.add(patch.path, entry.author);
      if (!undoing.has(entry)) continue;
      oldest = i;
      for (const patch of entry.undo) {
        const by = later.overlapping(patch.path);
        if (by.length > 0) conflicts.add(targetOf(patch.path), by);
      }
    }

    const patches = undone.flatMap((entry) => entry.undo);
    const targets = new Map<string, { target: UndoTarget; before: boolean }>();
    /** The parent of each node of `targets` before the undo. */
    const parentsBefore = new Map<string, string>();
    for (const patch of patches) {
      const target = targetOf(patch.path);
      const key = targetKey(target);
      if (targets.has(key)) continue;
      targets.set(key, { target, before: exists(document, target) });
      if (target.kind !== "node") continue;
      const parent = parentIn(document, target.id);
      if (parent !== undefined) parentsBefore.set(target.id, parent);
    }
    /** The refusal, each node in the way where it is, or where it was when it was deleted. */
    const refusal = () => {
      const deletedFrom = parentsWhenDeleted(undoStack.slice(oldest));
      return conflicts.result(conflict, (id) => parentIn(document, id) ?? deletedFrom.get(id));
    };
    // Applied even past a conflict on a path, to list what the paths cannot show too: a node
    // someone else filled or moved something into, a token someone else used, a mode someone
    // else gave a value. Taken back unless the undo stands.
    // What a take-back below changes again is on the same paths: told once, here.
    text.changed(patches);
    const applied = applyPatches(document, patches);
    if (!applied.ok) {
      // Patches overlapping no write that stays always apply: only after a path conflict.
      if (conflicts.size === 0) {
        conflicts.add(targetOf((patches[applied.index] as Patch).path), []);
      }
      return refusal();
    }
    const checked = validateDocument(document);
    if (!checked.ok) {
      // Only what stays of the changes after the oldest entry undone can have made it invalid.
      const since = new WrittenPaths();
      for (const entry of undoStack.slice(oldest + 1)) {
        if (!stays(entry)) continue;
        for (const patch of entry.redo) since.add(patch.path, entry.author);
      }
      for (const error of checked.errors) {
        const target = targetOf(error.path);
        const paths = [...pathsOf(target), ...dependencyPaths(document, error.path, error.reason)];
        conflicts.add(target, writersOf(since, paths));
      }
    }
    if (conflicts.size > 0) {
      apply(document, applied.inverse, "take back an undo that conflicts");
      return refusal();
    }
    if (stillWanted !== undefined && !stillWanted()) {
      apply(document, applied.inverse, "take back an undo no longer wanted");
      throw new CommandExpired(name);
    }

    const changes: UndoneChange[] = [];
    for (const { target, before } of targets.values()) {
      const after = exists(document, target);
      if (!before && !after) continue;
      changes.push({
        ...target,
        change: before === after ? "changed" : before ? "removed" : "restored",
      });
    }
    // A node removed was inside another before the undo; any other is where the undo left it.
    const outermost = topChanges(changes, (id, change) =>
      change === "removed" ? parentsBefore.get(id) : parentIn(document, id),
    );
    const outcome = { entries: undone.length, changes: outermost, changeCount: changes.length };
    if (asked.preview === true) {
      apply(document, applied.inverse, "take back an undo only looked at");
      return { ok: true, patches: [], ...outcome, olderDropped };
    }
    sinceMark?.push(applied.inverse);
    push({
      author: copyAuthor(author),
      time,
      undo: applied.inverse,
      redo: [...patches],
      sealed: true,
      inverts: undoing,
    });
    redoStack.length = 0;
    canMerge = false;
    return { ok: true, patches: [...patches], ...outcome, olderDropped };
  }

  /** See `Session.committedDocument`. */
  function committedDocument(): Document {
    if (gesture === null || gesture.undo.length === 0) return document;
    const copy = JSON.parse(JSON.stringify(document)) as Document;
    apply(copy, gesture.undo, "read the document before the gesture");
    return copy;
  }

  /** Ends the open gesture: its changes stay or are undone. */
  function endGesture(keep: boolean, as: "gesture" | "command" | "merged" = "gesture"): GestureEnd {
    if (gesture === null) throw new Error("There is no gesture to end.");
    const ended = gesture;
    if (!keep) {
      // Applied before the gesture closes: if it throws, the gesture stays open.
      text.changed(ended.undo);
      const inverse = apply(document, ended.undo, "cancel the gesture");
      sinceMark?.push(inverse);
      gesture = null;
      return { patches: [...ended.undo], changed: false, committed: [] };
    }
    gesture = null;
    if (ended.redo.length === 0) return { patches: [], changed: false, committed: [] };
    const last = undoStack.at(-1);
    if (
      as === "merged" &&
      canMerge &&
      last !== undefined &&
      !last.sealed &&
      last.forComment === undefined &&
      sameAuthor(last.author, ended.author)
    ) {
      last.time = ended.time;
      last.undo = ended.undo.concat(last.undo);
      last.redo = last.redo.concat(ended.redo);
    } else {
      push({
        author: copyAuthor(ended.author),
        time: ended.time,
        undo: ended.undo,
        redo: ended.redo,
        sealed: as === "gesture",
      });
    }
    redoStack.length = 0;
    canMerge = as !== "gesture";
    return { patches: [], changed: true, committed: [...ended.redo] };
  }

  /** See `Session.mark`. */
  function mark(): SessionMark {
    if (gesture !== null) throw new Error("mark: a gesture is open.");
    if (sinceMark !== null) throw new Error("mark: there is one already.");
    const changes: (readonly Patch[])[] = [];
    sinceMark = changes;
    // Entries are changed in place, and `inverts` names them: each gets its fields back.
    const entries = [...undoStack, ...redoStack].map((entry) => ({ entry, fields: copyOf(entry) }));
    const before = {
      undo: [...undoStack],
      redo: [...redoStack],
      points: [...points],
      dropped: [...dropped],
      lastDropped: [...lastDropped],
      lastSeq,
      canMerge,
    };
    function end(): void {
      if (sinceMark !== changes) throw new Error("This mark was taken back or forgotten already.");
      sinceMark = null;
    }
    return {
      takeBack() {
        if (gesture !== null) throw new Error("takeBack: a gesture is open.");
        end();
        const patches = changes.toReversed().flat();
        text.changed(patches);
        apply(document, patches, "go back to the mark");
        for (const { entry, fields } of entries) Object.assign(entry, fields);
        undoStack.splice(0, undoStack.length, ...before.undo);
        redoStack.splice(0, redoStack.length, ...before.redo);
        points.splice(0, points.length, ...before.points);
        dropped.clear();
        for (const key of before.dropped) dropped.add(key);
        lastDropped.clear();
        for (const [key, seq] of before.lastDropped) lastDropped.set(key, seq);
        ({ lastSeq, canMerge } = before);
      },
      forget: end,
    };
  }

  return {
    document,
    execute(name, input, { author, time, forComment, stillWanted, ids = context.ids, widths }) {
      // Checked before the command runs: a throw after it would leave a change outside the history.
      if (!isAuthor(author)) throw new TypeError("execute: `author` is not a valid Author.");
      if (!Number.isFinite(time)) throw new TypeError("execute: `time` must be a finite number.");
      if (gesture !== null && !sameAuthor(gesture.author, author)) {
        // The caller waits for the gesture to end: a change of another author inside it would be
        // undone with it.
        throw new Error("execute: a command by another author cannot run during a gesture.");
      }
      if (gesture !== null && forComment !== undefined) {
        throw new Error("execute: a command in a gesture cannot be for a comment.");
      }
      const refused = unknownComment(forComment);
      if (refused !== undefined) {
        return { ok: false, reason: "invalid-input", message: `forComment: ${refused.message}` };
      }
      // The command learns who runs it and when: a comment records both.
      const signed = { ids, author: copyAuthor(author), time, widths };
      const result = executeCommand(document, name, input, signed, () => {
        if (stillWanted !== undefined && !stillWanted()) throw new CommandExpired(name);
      });
      if (!result.ok || result.patches.length === 0) return result;
      text.changed(result.patches);
      // A copy: the caller keeps `result`, and may modify it.
      sinceMark?.push([...result.inverse]);

      if (gesture !== null) {
        gesture.time = Math.max(gesture.time, time);
        gesture.undo = result.inverse.concat(gesture.undo);
        gesture.redo = gesture.redo.concat(result.patches);
        return result;
      }
      const last = undoStack.at(-1);
      if (
        canMerge &&
        last !== undefined &&
        !last.sealed &&
        sameAuthor(last.author, author) &&
        last.forComment === forComment &&
        time >= last.time &&
        time - last.time <= mergeWindowMs
      ) {
        last.time = time;
        last.undo = result.inverse.concat(last.undo);
        last.redo = last.redo.concat(result.patches);
      } else {
        // Copies: the caller keeps `author` and `result`, and may modify them.
        push({
          author: copyAuthor(author),
          forComment,
          time,
          undo: [...result.inverse],
          redo: [...result.patches],
          sealed: false,
        });
      }
      redoStack.length = 0;
      canMerge = true;
      return result;
    },
    undo() {
      if (gesture !== null) return { ok: true, patches: endGesture(false).patches };
      const entry = undoStack.at(-1);
      if (entry === undefined) {
        return { ok: false, reason: "nothing-to-undo", message: "There is nothing to undo." };
      }
      const patches = entry.undo;
      // Applied before the entry moves: if it throws, the document and the history are unchanged.
      text.changed(patches);
      entry.redo = apply(document, patches, "undo");
      sinceMark?.push(entry.redo);
      entry.broughtBack = [...(entry.outlived ?? [])].filter((key) => !dropped.has(key));
      for (const key of entry.broughtBack) dropped.add(key);
      undoStack.pop();
      redoStack.push(entry);
      canMerge = false;
      return { ok: true, patches: [...patches] };
    },
    redo() {
      if (gesture !== null) return { ok: true, patches: endGesture(false).patches };
      const entry = redoStack.at(-1);
      if (entry === undefined) {
        return { ok: false, reason: "nothing-to-redo", message: "There is nothing to redo." };
      }
      const patches = entry.redo;
      // Applied before the entry moves: if it throws, the document and the history are unchanged.
      text.changed(patches);
      entry.undo = apply(document, patches, "redo");
      sinceMark?.push(entry.undo);
      // Nothing left the history since: a new entry would have emptied the redo stack.
      for (const key of entry.broughtBack ?? []) dropped.delete(key);
      redoStack.pop();
      undoStack.push(entry);
      canMerge = false;
      return { ok: true, patches: [...patches] };
    },
    undoAuthor({ author, time, to, stillWanted, preview = false }) {
      if (!isAuthor(author)) throw new TypeError("undoAuthor: `author` is not a valid Author.");
      if (!Number.isFinite(time)) {
        throw new TypeError("undoAuthor: `time` must be a finite number.");
      }
      if (gesture !== null) throw new Error("undoAuthor: a gesture is open.");

      const found = to === undefined ? undefined : findPoint(to, author);
      if (found?.ok === false) return found;
      const mine = undoable(author, found?.point.after ?? 0);
      return undoEntries(mine, {
        name: "undoAuthor",
        author,
        time,
        stillWanted,
        preview,
        // Nothing after a checkpoint left the history, or it would have expired.
        olderDropped: found === undefined && dropped.has(authorKey(author)),
        conflict: {
          what: "someone else changed what your changes touched since",
          cost: "their work",
        },
      });
    },
    undoComment({ author, time, commentId, stillWanted }) {
      if (!isAuthor(author)) throw new TypeError("undoComment: `author` is not a valid Author.");
      if (!Number.isFinite(time)) {
        throw new TypeError("undoComment: `time` must be a finite number.");
      }
      if (typeof commentId !== "string") {
        throw new TypeError("undoComment: `commentId` must be a string.");
      }
      if (gesture !== null) throw new Error("undoComment: a gesture is open.");
      const refused = unknownComment(commentId);
      if (refused !== undefined) return refused;
      return undoEntries(undoableFor(commentId, author), {
        name: "undoComment",
        author,
        time,
        stillWanted,
        olderDropped: dropped.has(commentKey(commentId, author)),
        conflict: {
          what: "what the changes made for this comment touched was changed again since",
          cost: "that later work",
        },
      });
    },
    commentChanges(commentId) {
      const human: Author = { kind: "human" };
      return {
        entries: undoableFor(commentId, human).length,
        olderDropped: dropped.has(commentKey(commentId, human)),
      };
    },
    checkpoint({ author, time, name }) {
      if (!isAuthor(author)) throw new TypeError("checkpoint: `author` is not a valid Author.");
      if (!Number.isFinite(time)) {
        throw new TypeError("checkpoint: `time` must be a finite number.");
      }
      if (!isCheckpointName(name)) throw new TypeError("checkpoint: `name` is not a valid name.");
      if (gesture !== null) throw new Error("checkpoint: a gesture is open.");
      const last = undoStack.findLast((entry) => sameAuthor(entry.author, author));
      if (last !== undefined) last.sealed = true;
      // With no entry to follow, after those that left the history: it expires with the next one.
      const left = lastDropped.get(authorKey(author)) ?? 0;
      // Never the ID of something in the document, nor of another session's checkpoint.
      const id = `checkpoint-${(++lastPoint).toString(36)}-${options.sessionSuffix}`;
      points.push({
        id,
        name,
        author: copyAuthor(author),
        time,
        after: last?.seq ?? left,
        expiresWith: last?.seq ?? left + 1,
      });
      if (points.length > MAX_CHECKPOINTS) points.shift();
      return id;
    },
    checkpoints(author) {
      if (!isAuthor(author)) throw new TypeError("checkpoints: `author` is not a valid Author.");
      return points
        .filter((point) => sameAuthor(point.author, author))
        .map((point) => {
          const { id, name, time } = point;
          const entries = undoable(author, point.after).length;
          return hasExpired(point)
            ? { id, name, time, entries, expired: true }
            : { id, name, time, entries };
        });
    },
    holds(ids) {
      const held = new Set(heldIds(committedDocument(), ids));
      return ids.filter((id) => held.has(id) || points.some((point) => point.id === id));
    },
    applyBlock(patches, { author, time, forComment, stillWanted }) {
      if (!isAuthor(author)) throw new TypeError("applyBlock: `author` is not a valid Author.");
      if (!Number.isFinite(time))
        throw new TypeError("applyBlock: `time` must be a finite number.");
      if (gesture !== null) throw new Error("applyBlock: a gesture is open.");
      const refused = unknownComment(forComment);
      if (refused !== undefined) return refused;
      if (patches.length === 0) return { ok: true, patches: [] };
      // What a take-back below changes again is on the same paths: told once, here.
      text.changed(patches);
      const applied = applyPatches(document, patches);
      if (!applied.ok) {
        return {
          ok: false,
          reason: "invalid-block",
          message: `Patch ${applied.index} of the block does not apply: ${applied.message}`,
        };
      }
      const checked = validateDocument(document);
      if (!checked.ok) {
        apply(document, applied.inverse, "take back a block that leaves the document invalid");
        const first = checked.errors[0];
        return {
          ok: false,
          reason: "invalid-block",
          message: `The block would leave the document invalid${first === undefined ? "" : `: ${first.message}`}.`,
        };
      }
      if (stillWanted !== undefined && !stillWanted()) {
        apply(document, applied.inverse, "take back a block no longer wanted");
        throw new CommandExpired("applyBlock");
      }
      sinceMark?.push(applied.inverse);
      push({
        author: copyAuthor(author),
        forComment,
        time,
        undo: applied.inverse,
        redo: [...patches],
        sealed: true,
      });
      redoStack.length = 0;
      canMerge = false;
      return { ok: true, patches: [...patches] };
    },
    get canUndo() {
      return undoStack.length > 0;
    },
    get canRedo() {
      return redoStack.length > 0;
    },
    get lastEntry() {
      return undoStack.at(-1)?.seq ?? 0;
    },
    entriesStanding() {
      const standing = new Map(undoStack.map(({ seq }) => [seq, true]));
      for (const { seq } of redoStack) standing.set(seq, false);
      // An undo may have pushed what it undid out of the history: it says so of it all the same.
      for (const { inverts } of redoStack) {
        for (const { seq } of inverts ?? []) if (!standing.has(seq)) standing.set(seq, true);
      }
      for (const { inverts } of undoStack) {
        for (const { seq } of inverts ?? []) standing.set(seq, false);
      }
      return standing;
    },
    beginGesture({ author, time }) {
      if (!isAuthor(author)) throw new TypeError("beginGesture: `author` is not a valid Author.");
      if (!Number.isFinite(time)) {
        throw new TypeError("beginGesture: `time` must be a finite number.");
      }
      if (gesture !== null) throw new Error("beginGesture: a gesture is already open.");
      gesture = { author: copyAuthor(author), time, undo: [], redo: [] };
    },
    get gesture() {
      return gesture === null ? null : copyAuthor(gesture.author);
    },
    commitGesture: (as) => endGesture(true, as),
    cancelGesture: () => endGesture(false),
    mark,
    committedDocument,
    serialize: () => text.text(document),
  };
}

/** The fields of `entry` as they are, those it has not set yet included. */
function copyOf(entry: Entry): Entry {
  const { outlived, broughtBack } = entry;
  // Its patches are replaced when they change, never modified.
  return {
    ...entry,
    outlived: outlived === undefined ? undefined : new Set(outlived),
    broughtBack,
  };
}

/** How a conflict's message says what is in the way, and what undoing would take back. */
type ConflictText = { what: string; cost: string };

/** The conflicts of one undo, one per target, with every author concerned. */
class Conflicts {
  readonly #byTarget = new Map<string, UndoConflict>();

  get size(): number {
    return this.#byTarget.size;
  }

  add(target: UndoTarget, by: readonly Author[]): this {
    const key = targetKey(target);
    const known = this.#byTarget.get(key);
    if (known === undefined) {
      this.#byTarget.set(key, { ...target, by: by.map(copyAuthor) });
      return this;
    }
    for (const author of by) {
      if (!known.by.some((other) => sameAuthor(other, author))) known.by.push(copyAuthor(author));
    }
    return this;
  }

  /** `parentOf` gives the parent of a node, deleted since or not. */
  result(
    { what, cost }: ConflictText,
    parentOf: (id: string) => string | undefined,
  ): UndoAuthorConflict {
    const conflicts = topConflicts([...this.#byTarget.values()], parentOf);
    const named = conflicts.slice(0, 5).map(describeTarget).join(", ");
    const more = conflicts.length > 5 ? ` and ${conflicts.length - 5} more` : "";
    return {
      ok: false,
      reason: "conflict",
      message: `Nothing was undone: ${what} (${named}${more}). Undoing them would take back ${cost}.`,
      conflicts,
      conflictCount: this.size,
    };
  }
}

function describeTarget(target: UndoTarget): string {
  switch (target.kind) {
    case "node":
      return `node \`${target.id}\``;
    case "page":
      return `page \`${target.id}\``;
    case "token":
      return `token \`${target.id}\``;
    case "comment":
      return `comment \`${target.id}\``;
    case "modes":
      return "the token modes";
    case "notes":
      return "the project notes";
    case "document":
      return "the document";
  }
}

/** Whether `target` is in `doc`; the modes and the document always are. */
function exists(doc: Document, target: UndoTarget): boolean {
  switch (target.kind) {
    case "node":
      return Object.hasOwn(doc.nodes, target.id);
    case "page":
      return Object.hasOwn(doc.pages, target.id);
    case "token":
      return Object.hasOwn(doc.tokens.items, target.id);
    case "comment":
      return Object.hasOwn(doc.comments, target.id);
    case "notes":
      return doc.meta.notes !== undefined;
    default:
      return true;
  }
}

/** The parent of node `id` in `doc`, if it is there: another node, or a page. */
function parentIn(doc: Document, id: string): string | undefined {
  return Object.hasOwn(doc.relations, id) ? doc.relations[id]?.parent : undefined;
}

/** The parent of each node `entries`, oldest first, deleted: the one it had then. */
function parentsWhenDeleted(entries: readonly Entry[]): Map<string, string> {
  const parents = new Map<string, string>();
  for (const { undo } of entries) {
    // Oldest first, as each entry's deletions: one deleted again later is where it was last.
    for (const patch of undo.toReversed()) {
      const [root, id] = patch.path;
      if (patch.op !== "add" || root !== "relations" || patch.path.length !== 2) continue;
      parents.set(String(id), (patch.value as Relation).parent);
    }
  }
  return parents;
}

/** Who wrote, in `written`, anything overlapping one of `paths`, once each. */
function writersOf(written: WrittenPaths, paths: readonly (readonly PathSegment[])[]): Author[] {
  const found = new Map<string, Author>();
  for (const path of paths) {
    for (const author of written.overlapping(path)) found.set(authorKey(author), author);
  }
  return [...found.values()];
}

function copyAuthor(author: Author): Author {
  return author.kind === "human" ? { kind: "human" } : { kind: "agent", id: author.id };
}

function isAuthor(value: unknown): value is Author {
  if (typeof value !== "object" || value === null) return false;
  const { kind, id } = value as { kind?: unknown; id?: unknown };
  return kind === "human" || (kind === "agent" && typeof id === "string");
}

function sameAuthor(a: Author, b: Author): boolean {
  if (a.kind === "human" || b.kind === "human") return a.kind === b.kind;
  return a.id === b.id;
}

/** Applies history patches and returns their inverse. They were built on this document, so they apply. */
function apply(document: Document, patches: readonly Patch[], what: string): Patch[] {
  const result = applyPatches(document, patches);
  if (!result.ok) {
    throw new Error(
      `Cannot ${what}: the document was changed outside the session (${result.reason}).`,
    );
  }
  return result.inverse;
}
