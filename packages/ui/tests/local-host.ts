import { signal } from "@preact/signals";
import {
  type Author,
  type ChangeSummary,
  type CommentId,
  createCommentClaims,
  createDocument,
  createSession,
  type Document,
  type HistoryResult,
  isEmptySummary,
  type NodeId,
  openDocument,
  type Patch,
  summarizeChanges,
  type Timers,
  WORKING_MARK_TTL_MS,
} from "@opendesign/core";
import type { HumanSession, Renderer } from "../src/app.ts";
import { createAway } from "../src/away-work.ts";
import { HUMAN } from "./helpers.ts";

/** The ID of the document shown, as its server would have it. */
export const LOCAL_DOCUMENT = "local";

/**
 * The person never leaves the design: `away-work.test.ts` has what they missed. One for each document: a
 * signal that they shared would keep every editor that listens to it.
 */
const noOverlap = () => ({
  shown: signal(null),
  keep: () => undefined,
  keepTheirs: () => undefined,
});

const nobodyAway = () =>
  createAway({
    client: () => {
      throw new Error("Nobody left.");
    },
    inFront: () => false,
    read: async () => null,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
  });

/** What is asked of the document: the person's Undo goes through the page, the rest beside it. */
export type Asked =
  | { kind: "execute"; name: string; input: unknown; author: Author; forComment?: string }
  | { kind: "undo" | "redo" | "read" | "selection" | "hold" }
  | { kind: "undo-author"; author: Author }
  | { kind: "working"; agent: string; nodeIds: NodeId[] | null }
  | { kind: "claim" | "unclaim"; agent: string; commentId: CommentId };

/**
 * A document in the test's own hands, shown by `renderer` as a page shows one of a server: whoever
 * changes it, the canvas follows. The person's changes and undos apply at once; an agent's wait for
 * the gesture going on, as a server makes them. `following.test.ts` has the real one.
 */
export function localHost(
  renderer: () => Renderer,
  {
    now,
    timers,
    suffix = "r",
    link,
  }: {
    now(): number;
    timers?: Timers;
    suffix?: string;
    link?: { away: boolean; readOnly?: boolean } | undefined;
  },
) {
  let session: ReturnType<typeof createSession> | null = null;
  let generation = 0;
  let openedWith: ReadonlySet<string> = new Set();
  /** Each change made to the document, by whom. */
  const changes: { author: Author; summary: ChangeSummary }[] = [];
  let made = 0;
  let last: Document | null = null;
  let working: { agent: string; nodeIds: readonly NodeId[] }[] = [];
  let claims: ReturnType<typeof createCommentClaims> | null = null;
  let stepped: HistoryResult | null = null;
  const queue: { id: number; run: () => unknown }[] = [];
  const answers = new Map<number, unknown>();
  let lastId = 0;

  function changed(
    author: Author,
    patches: readonly Patch[],
    // A document being replaced still gets what was typed in it.
    own = current(),
  ): void {
    if (patches.length === 0) return;
    made++;
    last = structuredClone(own.committedDocument());
    const summary = claims?.settle(summarizeChanges(patches)) ?? summarizeChanges(patches);
    if (!isEmptySummary(summary)) changes.push({ author, summary });
  }

  function current(): NonNullable<typeof session> {
    if (session === null) throw new Error("No document is open.");
    return session;
  }

  /** A change the page did not make: it follows it. */
  function follow(author: Author, patches: readonly Patch[]): void {
    changed(author, patches);
    if (patches.length > 0) renderer().followed(patches);
    renderer().stateChanged();
  }

  /** The document as the person's hand has it: each change they make is counted. */
  function handOf(own: NonNullable<typeof session>): HumanSession {
    const step = (kind: "undo" | "redo") => {
      const during = own.gesture !== null;
      const result = own[kind]();
      stepped = result;
      if (!during && result.ok) changed(HUMAN, result.patches, own);
      return result;
    };
    return {
      get document() {
        return own.document;
      },
      get gesture() {
        return own.gesture;
      },
      get canUndo() {
        return own.canUndo;
      },
      get canRedo() {
        return own.canRedo;
      },
      writable: link?.readOnly !== true,
      beginGesture: own.beginGesture,
      renewGesture: () => {},
      cancelGesture: own.cancelGesture,
      commitGesture() {
        const ended = own.commitGesture();
        changed(HUMAN, ended.committed, own);
        return ended;
      },
      undo: () => step("undo"),
      redo: () => step("redo"),
      execute(name, input, meta) {
        const during = own.gesture !== null;
        const result = own.execute(name, input, meta);
        if (!during && result.ok) changed(HUMAN, result.patches, own);
        return result;
      },
      working: () => working,
      claimedBy: (id) => claims?.claimedBy(id),
      commentWork: (id) => ({ ...own.commentChanges(id), beforeOpen: openedWith.has(id) }),
      async undoComment(commentId) {
        const result = own.undoComment({ author: HUMAN, commentId, time: now() });
        if (result.ok) follow(HUMAN, result.patches);
        return result.ok ? { ok: true, undone: result.patches.length > 0 } : result;
      },
      opening: () => ({
        document: LOCAL_DOCUMENT,
        generation: 1,
        revision: made,
        unanswered: own.gesture !== null || link?.away === true,
      }),
    };
  }

  /** Runs what waited for the gesture, once none is open. */
  function drain(): void {
    for (;;) {
      const next = session?.gesture === null ? queue.shift() : undefined;
      if (next === undefined) return;
      answers.set(next.id, next.run());
    }
  }

  function answer(asked: Asked): unknown {
    const own = current();
    switch (asked.kind) {
      case "read":
        return { ok: true, document: structuredClone(own.committedDocument()) };
      case "selection":
        return { ok: true, nodeIds: renderer().viewState()?.selection ?? [] };
      case "hold":
        return { ok: true, refused: renderer().hold() };
      case "undo":
      case "redo":
        // In a text field, it is the field's: the document hears nothing of it.
        stepped = { ok: true, patches: [] };
        renderer().history(asked.kind);
        return stepped;
      case "working":
        working = working.filter(({ agent }) => agent !== asked.agent);
        if (asked.nodeIds !== null) working.push({ agent: asked.agent, nodeIds: asked.nodeIds });
        renderer().stateChanged();
        return { ok: true };
      case "claim":
        return claims?.claim(asked.agent, asked.commentId);
      case "unclaim":
        return claims?.release(asked.agent, asked.commentId);
      case "undo-author": {
        const result = own.undoAuthor({ author: asked.author, time: now() });
        if (result.ok) follow(asked.author, result.patches);
        return result;
      }
      case "execute": {
        const { name, input, author, forComment } = asked;
        const result = own.execute(name, input, {
          author,
          time: now(),
          ...(forComment === undefined ? {} : { forComment }),
        });
        if (!result.ok) return result;
        follow(author, result.patches);
        return { ok: true, output: result.output };
      }
    }
  }

  const host = {
    changes,
    /** How many changes were made: each is one entry of the history, or a step back in it. */
    get made() {
      return made;
    },
    /** The document as the last change left it: what a server has of it. */
    get last(): Document {
      if (last === null) throw new Error("Nothing was changed.");
      return last;
    },
    /** Shows `text` as another document, in place of the one shown. */
    load(text?: string): void {
      const opened = text === undefined ? null : openDocument(text);
      if (opened?.ok === false) throw new Error(opened.message);
      const document = opened?.document ?? createDocument();
      claims?.destroy();
      session = createSession({ document, sessionSuffix: suffix });
      openedWith = new Set(Object.keys(document.comments));
      working = [];
      claims = createCommentClaims({
        doc: document,
        ttlMs: WORKING_MARK_TTL_MS,
        timers: timers ?? { setTimeout: () => 0, clearTimeout: () => {} },
        onChange: () => renderer().stateChanged(),
      });
      queue.length = 0;
      renderer().follow({
        generation: ++generation,
        session: handOf(session),
        away: nobodyAway(),
        overlap: noOverlap(),
      });
    },
    /** Asks, and gives what names the answer: an agent's change waits for the gesture going on. */
    request(asked: Asked): number {
      const id = ++lastId;
      drain();
      const waits =
        (asked.kind === "execute" || asked.kind === "undo-author") && current().gesture !== null;
      if (waits) queue.push({ id, run: () => answer(asked) });
      else answers.set(id, answer(asked));
      return id;
    },
    /** The answer, `null` while it waits. */
    replyTo(id: number): Record<string, unknown> | null {
      drain();
      return (answers.get(id) as Record<string, unknown> | undefined) ?? null;
    },
    ask(asked: Asked): Record<string, unknown> {
      const reply = host.replyTo(host.request(asked));
      if (reply === null) throw new Error("No reply.");
      return reply;
    },
  };
  return host;
}
