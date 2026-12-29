import {
  artboardsOf,
  type Author,
  claimSummary,
  type CommandName,
  computeCommand,
  createCommentClaims,
  createIdGenerator,
  createSession,
  createWorkingMarks,
  type Document,
  documentIds,
  isEmptySummary,
  listAssetReferences,
  type NodeId,
  type Patch,
  patchesOverlap,
  runEdit,
  summarizeChanges,
  type SyncOperation,
  type SyncOutcome,
  type SyncOutcomeFailure,
  type SyncOutcomeReason,
  type SyncState,
  type Timers,
  WORKING_MARK_TTL_MS,
} from "@opendesign/core";
import {
  CLOSED_WHILE_WAITING,
  createChangeFeed,
  createSessionHost,
  type DocumentHost,
  type HostExecuteOptions,
  type HostExecuteResult,
  type HostFailure,
  type HostWitness,
  hostFailure,
  type HostFailureReason,
  isHostFailureReason,
  type LastSave,
  type OpenDocument,
  UNREF_TIMERS,
} from "@opendesign/mcp";
import { randomBytes } from "node:crypto";
import type { WriteResult } from "./atomic-write.ts";
import { createDocumentWork, type DocumentWorkLog, type WorkTask } from "./document-work.ts";
import type { ReadResult } from "./files.ts";
import { createReservation, HELD } from "./reservation.ts";

const HUMAN: Author = { kind: "human" };

/**
 * One accepted change, as a view applies it to its copy. Not what `wait_for_changes` gives: that is
 * a summary for agents, with claims, which are no change of the document, and in its own sequence.
 */
export type DocumentChange = {
  /** The change's number in this opening, from 1, none left out. */
  revision: number;
  author: Author;
  patches: readonly Patch[];
  /** The view's operation it is the result of. */
  by?: ChangeOrigin;
};

/** Operation `n` of `view`. */
export type ChangeOrigin = { view: string; n: number; kind: SyncOperation["kind"] };

/** An operation of a view on this opening. `base`: the last change it held when it was made. */
export type ViewOperation = {
  view: string;
  n: number;
  base: number;
  operation: SyncOperation;
  /** Why the view may no longer ask for it, if anything: asked when its turn comes. */
  refusal?(): SyncOutcomeFailure | null;
  /** Whether what a step was asked over (`over`) was made, asked when its turn comes. */
  stands?(): Promise<boolean>;
};

/** The most changes kept for a view that comes back, and the most characters of them. */
export const MAX_KEPT_CHANGES = 500;
export const MAX_KEPT_LENGTH = 16 * 1024 * 1024;

export type DocumentFollower = {
  /** After each accepted change, in order. The patches are the follower's own. It must not throw. */
  changed(change: DocumentChange): void;
  /** What `ServedDocument.state` gives may differ. It must not throw. */
  stateChanged?(): void;
  /** The document was closed, or opened again from its file: nothing comes after. */
  ended(): void;
};

/**
 * A follower's start: the text at `revision`. The first change it is told of is the next one.
 * `missed`: those after the change it already had, or `null` when they are not all kept.
 */
export type DocumentSnapshot = {
  revision: number;
  text: string;
  missed: readonly DocumentChange[] | null;
  stop(): void;
};

export type HistoryOutcome =
  | { ok: true }
  | { ok: false; reason: "nothing-to-undo" | "nothing-to-redo"; message: string }
  | HostFailure;

/** What a person does to a document, in turn with the agents' calls. */
export type HumanHand = {
  execute<N extends CommandName>(
    name: N,
    input: unknown,
    options?: HostExecuteOptions,
  ): Promise<HostExecuteResult<N>>;
  /** Undoes the last step, whoever made it. */
  undo(): Promise<HistoryOutcome>;
  redo(): Promise<HistoryOutcome>;
};

/** Which document this is, and which opening of it: none of them follows from its path. */
export type DocumentIdentity = {
  /** The service that has it. */
  environmentId: string;
  /** The same as long as the service has it: opened again, renamed, or with no view left. */
  documentId: string;
  /** Rises each time the document is read from its file again: its session is then a new one. */
  generation: number;
};

/** One opening of a document: its session, its queue, and its file. */
export type ServedDocument = OpenDocument &
  DocumentIdentity & {
    /** Its file, symbolic links resolved. */
    readonly path: string;
    readonly formerPaths: readonly string[];
    /** `path`, for an agent: see `ServedDocumentOptions.formerPaths`. */
    tellPath(): string;
    /** The last change accepted. */
    readonly revision: number;
    /** `DocumentHost.current`'s token: another at each opening. */
    readonly token: string;
    readonly human: HumanHand;
    /** Whether `path` is its file, or will be once the move running ends. */
    isAt(path: string): boolean;
    /** Whether it has nothing to lose: no call running or waiting, and no change not on disk. */
    readonly settled: boolean;
    /**
     * Tells `follower` of every change from now on. `after`: the last change of this opening it
     * holds already. `null` when the document is closed.
     */
    follow(follower: DocumentFollower, after?: number): Promise<DocumentSnapshot | null>;
    /** The images it uses (`asset://<hash>`), as of a change. `null` when the document is closed. */
    assets(): Promise<{ revision: number; references: readonly string[] } | null>;
    /** What there is to know of it beside its text, as of the last change. */
    state(): SyncState;
    /** What agents changed in it, by request, for who reviews it. */
    readonly work: DocumentWorkLog;
    /** Which change is the last, among all it ever had: another once anything is changed. */
    readonly change: number;
    /** The agents with working marks in it. */
    readonly workingAgents: readonly string[];
    /** The text, and the last change it holds. `null` when the document is closed. */
    snapshot(): Promise<{ revision: number; text: string } | null>;
    /**
     * Runs what a view asks, by the person, unless someone else changed the same thing after its
     * `base`: the person had not seen it. For an undo or a redo, any change of someone else counts.
     * It ends the gesture of that number. It does not know an operation it already ran: the caller's
     * to see to (`sync-hub.ts`).
     */
    operate(operation: ViewOperation): Promise<SyncOutcome>;
    /** Gesture `n` of `view` goes on: agents' writes wait for it (`Reservation`). */
    reserve(view: string, n: number): void;
    /** It was cancelled, or with no `n`, any gesture of `view` is over. */
    release(view: string, n?: number): void;
    /** Writes the changes not on disk yet: nothing, for a file that was only read. */
    save(): Promise<WriteResult>;
    /**
     * Its file goes to `to` by `move`, between two calls: the writes before are saved where it was,
     * those after where it is. Not run when the document cannot be saved first.
     */
    move(to: string, move: () => Promise<WriteResult>): Promise<WriteResult>;
    /**
     * The file's text when another program changed it since it was last read or written here: no
     * save works then, until the file is opened again. `null` when it did not change, is gone or
     * cannot be read, and while changes made here are not on disk: opened again, they would be lost.
     */
    changedOnDisk(): Promise<string | null>;
    /**
     * Holds it as it is, once the calls asked before have ended and its changes are on disk, or could
     * not be saved: what is asked meanwhile waits until `resume`. `null` when it is closed.
     */
    pause(): Promise<PausedDocument | null>;
    /**
     * Ends it, once the calls asked before have ended: every later one fails. What is not on disk
     * then is written first (`save`), lost (`discard`), or a reason to go on (`keep`). False when it
     * goes on, for that or because the save failed. `closed` runs at the very end of it, before
     * those who follow or wait are told, and only if it was not closed yet.
     */
    close(unsaved: "save" | "discard" | "keep", closed?: () => void): Promise<boolean>;
  };

/** A document held (`ServedDocument.pause`): one of the two is to be called, once. */
export type PausedDocument = {
  saved: WriteResult;
  /** What it holds, whether on disk or not. */
  text(): string;
  resume(): void;
  /** Closes it, what is not on disk lost: every call that waits fails. */
  end(): void;
};

/**
 * How a save went. `warning`: on disk, but an image it uses is not in the library. `unknown`: it
 * failed so late that the file may hold the text all the same (#263).
 */
export type SaveOutcome =
  | { ok: true; warning?: string }
  | { ok: false; message: string; unknown?: boolean };

export type ServedDocumentOptions = {
  identity: DocumentIdentity;
  path: string;
  formerPaths?: readonly string[];
  document: Document;
  /** The file's text as it was read. */
  text: string;
  /** Reads the file at `path` as it is now. Never throws. */
  read(path: string): Promise<ReadResult>;
  /**
   * Replaces the text of the file at `path`, unless it no longer holds `known`. Never throws. A
   * failure's `message` is what the agent is told.
   */
  save(path: string, known: string, text: string): Promise<SaveOutcome>;
  /** The versions of the file at `path` that could not be saved, for a host that keeps them. */
  drafts?(path: string): Promise<readonly string[]>;
  /**
   * True: a write is on disk before it is answered; one that cannot be saved is taken back and fails
   * with `save-failed`, so a transaction whose commit failed can be committed again, or with
   * `save-unknown` when the file may hold it. `file` then tells of this opening. False: it is
   * answered at once, and saved when the host asks (`save`); `lastSave` tells how that went.
   */
  savesFirst: boolean;
  /**
   * With `savesFirst` false: each change is saved right after it, the last of those made meanwhile
   * alone. A save that failed is tried again at the next change.
   */
  autosaves?: boolean | undefined;
  /**
   * The paths a call still reaches it by once it left them (`OpenDocument.formerPaths`): all of them,
   * or those `tellPath` gave, for a host whose people rename files no agent ever heard of. Defaults
   * to `all`.
   */
  keepsPaths?: "all" | "told" | undefined;
  /** Defaults to `Date.now`. */
  clock?: (() => number) | undefined;
  /** Of what waits for a gesture. Tests only. */
  timers?: Timers | undefined;
  /** Called when an agent's call runs on this document: not one looking for who holds an ID. */
  reached?: () => void;
  /** Called when no call is left, running or waiting. */
  rested?: () => void;
  /** What `work` tells may differ: a change was accepted, or a save ended. It must not throw. */
  worked?: () => void;
  /** What is selected in the view looked at last, or `null` when nobody has the document in one. */
  selection?: () => readonly NodeId[] | null;
};

const refused = (reason: SyncOutcomeReason, message: string): SyncOutcomeFailure => ({
  ok: false,
  reason,
  message,
});

const isStep = (kind: SyncOperation["kind"]) => kind !== "command" && kind !== "edit";

/** What a view is told of a host's failure. `save-unknown`: the file may hold the change. */
const OUTCOME_OF: Readonly<Record<HostFailureReason, SyncOutcomeReason>> = {
  "no-document-open": "expired-generation",
  "document-changed": "expired-generation",
  "transaction-ended": "expired-generation",
  "renderer-unavailable": "unavailable",
  busy: "busy",
  "save-failed": "save-failed",
  "save-unknown": "uncertain",
  "access-ended": "not-allowed",
};

/**
 * One document's only session, and the queue every call on it goes through, an agent's or a
 * person's: one at a time, in the order they were asked, a save included, so none reads a change
 * that may still be taken back. No file system here: `read` and `save` are the host's.
 */
export function serveDocument(options: ServedDocumentOptions): ServedDocument {
  const { savesFirst, reached = () => undefined, rested = () => undefined } = options;
  const { worked = () => undefined } = options;
  const { selection = () => null } = options;
  const { environmentId, documentId, generation } = options.identity;
  const token = `${environmentId}/${documentId}/${generation}`;
  const openedAt = new Date().toISOString();
  const session = createSession({
    document: options.document,
    sessionSuffix: randomBytes(5).readUIntBE(0, 5).toString(36),
    // Each write saved on its own is its own history entry.
    ...(savesFirst ? { mergeWindowMs: 0 } : {}),
  });
  let { path } = options;
  /** Those it had, and those of them, or its own, that an agent knows. */
  let formerPaths = options.formerPaths ?? [];
  const toldPaths = new Set(formerPaths);
  const isKept = (former: string) => options.keepsPaths !== "told" || toldPaths.has(former);
  let movingTo: string | null = null;
  let known = options.text;
  /** How many changes were accepted, and how many of them are on disk. */
  let changes = 0;
  let savedChanges = 0;
  const unsaved = () => changes !== savedChanges;
  /** The save running after a change (`autosaves`), and whether one is asked already. */
  let saving: Promise<void> | null = null;
  let saveAsked = false;
  let lastSave: LastSave = null;
  /** The comments the file held when it was opened. */
  const openedWith = new Set(Object.keys(session.document.comments));
  const time = options.clock ?? Date.now;
  let closed = false;
  let revision = 0;
  /** The last change the file holds. */
  let savedRevision = 0;
  /** The last change a save that failed was to write. */
  let failedRevision = 0;
  const workLog = createDocumentWork(session, {
    saveOf(changed) {
      if (savesFirst || changed <= savedRevision) return "saved";
      return changed <= failedRevision ? "failed" : "pending";
    },
    now: time,
  });
  const followers = new Set<DocumentFollower>();
  /** The last changes, the oldest first, and how long each is as text. */
  const kept: { change: DocumentChange; length: number }[] = [];
  let keptLength = 0;

  function keep(change: DocumentChange): void {
    const { length } = JSON.stringify(change.patches);
    kept.push({ change, length });
    keptLength += length;
    while (kept.length > MAX_KEPT_CHANGES || keptLength > MAX_KEPT_LENGTH) {
      keptLength -= kept.shift()?.length ?? 0;
    }
  }
  /** The changes after `base`, or `null` when they are not all here. */
  function changesAfter(base: number): readonly DocumentChange[] | null {
    const count = revision - base;
    if (count < 0 || count > kept.length) return null;
    return kept.slice(kept.length - count).map(({ change }) => change);
  }

  let running = 0;
  const isAtRest = () => running === 0 && reservation.waiting === 0 && saving === null;
  let queue: Promise<unknown> = Promise.resolve();
  /** Runs `body` after the calls asked before it, unless the document is not `asked` any more. */
  function inTurn<T>(asked: string | undefined, body: () => Promise<T>): Promise<T | HostFailure> {
    running++;
    const run = queue
      .then(async () =>
        closed || (asked !== undefined && asked !== token)
          ? hostFailure("document-changed")
          : body(),
      )
      .finally(() => {
        running--;
        if (isAtRest()) rested();
      });
    queue = run.catch(() => undefined);
    return run;
  }

  let lastTime = -Infinity;
  /** Never the same twice when each write is its own entry: two at one time would share it. */
  const clock = () => (savesFirst ? (lastTime = Math.max(time(), lastTime + 1)) : time());

  const reservation = createReservation(options.timers ?? UNREF_TIMERS);
  /** The last change made by a command of a view, not by a gesture: the next one may join it. */
  let lastCommand: { view: string; revision: number } | null = null;

  const feed = createChangeFeed();
  const claims = createCommentClaims({
    doc: session.document,
    ttlMs: WORKING_MARK_TTL_MS,
    timers: UNREF_TIMERS,
    onChange({ commentId, agent }, change) {
      feed.record({ kind: "agent", id: agent }, claimSummary(commentId, change), time());
      stateChanged();
    },
  });
  const marks = createWorkingMarks({
    ttlMs: WORKING_MARK_TTL_MS,
    timers: UNREF_TIMERS,
    onChange: stateChanged,
  });
  /** What the calls of `inner` do to the marks. The selection and `active` are asked elsewhere. */
  const canvas = {
    selection: [],
    active: { push: (agent: string) => marks.touch(agent) },
    working: {
      delete: (agent: string) => marks.set(agent, null),
      set: (agent: string, nodeIds: readonly NodeId[]) =>
        marks.set(agent, artboardsOf(session.document, nodeIds)),
    },
  };

  /** `told`: given the number of the change, once it is accepted. */
  type Made = Omit<DocumentChange, "revision"> & {
    told?: (revision: number) => void;
    /** Of an agent's change that is no undo: what it was made for. */
    task?: WorkTask;
  };
  /** What the write running did: told once it is accepted. */
  let made: Made | null = null;
  /** The IDs the document held before the write running, while that one may be taken back. */
  let heldBefore: { ids: readonly string[]; set?: ReadonlySet<string> } | null = null;
  const inner = createSessionHost(session, {
    clock,
    canvas,
    claims,
    changed: (author, patches) => (made = { author, patches }),
  });

  function stateChanged(): void {
    for (const follower of followers) follower.stateChanged?.();
  }

  function state(): SyncState {
    const comments = Object.keys(session.document.comments).flatMap((id) => {
      const beforeOpen = openedWith.has(id);
      const work = session.commentChanges(id);
      return beforeOpen && work.entries === 0 && !work.olderDropped
        ? []
        : [{ id, ...work, beforeOpen }];
    });
    return {
      path,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      unsaved: unsaved(),
      saveError: unsaved() && lastSave?.ok === false ? lastSave.message : null,
      working: marks.entries().map(([agent, nodeIds]) => ({ agent, nodeIds: [...nodeIds] })),
      claims: claims.entries(),
      comments,
    };
  }

  /** Writes the document as it is now. One at a time: the caller's to see to. */
  async function writeOut(): Promise<SaveOutcome> {
    const written = changes;
    const writtenRevision = revision;
    const text = session.serialize();
    if (text !== known) {
      const outcome = await options.save(path, known, text);
      if (!outcome.ok) {
        lastSave = { ok: false, message: outcome.message };
        failedRevision = writtenRevision;
        stateChanged();
        worked();
        return outcome;
      }
      lastSave = outcome;
      known = text;
    }
    savedChanges = written;
    savedRevision = writtenRevision;
    stateChanged();
    worked();
    return { ok: true };
  }

  /** Writes the changes not on disk yet, unless the file has them. In turn. */
  async function persist(): Promise<SaveOutcome> {
    for (let current = saving; current !== null; current = saving) {
      // oxlint-disable-next-line no-await-in-loop -- one that ended may have begun the next
      await current;
    }
    // Read from a file written another way, a document that did not change is not the file's text.
    return unsaved() ? writeOut() : { ok: true };
  }

  /**
   * Saves what changed, after the writes asked so far, and without holding those asked next: an
   * agent does not wait for the disk between two calls.
   */
  function autosave(): void {
    if (options.autosaves !== true || saveAsked) return;
    saveAsked = true;
    void inTurn(undefined, async () => {
      saveAsked = false;
      if (saving !== null || !unsaved()) return;
      const written = changes;
      saving = writeOut()
        .catch((error: unknown) => console.error("A save failed:", error))
        .then(() => {
          saving = null;
          if (changes !== written) autosave();
          else if (isAtRest()) rested();
        });
    });
  }

  /** Tells those who follow the document, then those who wait for changes, of an accepted write. */
  function tell({ author, patches, by, told, task }: Made): void {
    if (patches.length > 0) {
      revision++;
      workLog.changed({ revision, author, patches, task });
      const change = { revision, author, ...(by === undefined ? {} : { by }) };
      keep({ ...change, patches: structuredClone(patches) });
      for (const follower of followers) {
        follower.changed({ ...change, patches: structuredClone(patches) });
      }
      told?.(revision);
    }
    const summary = claims.settle(summarizeChanges(patches));
    if (!isEmptySummary(summary)) feed.record(author, summary, time());
    if (author.kind === "agent") {
      claims.touch(author.id);
      marks.touch(author.id);
    }
    stateChanged();
    if (patches.length > 0) {
      worked();
      autosave();
    }
  }

  /** Runs `body`, a write, in turn. Nobody is told of it before it is accepted. */
  function write<T extends { ok: boolean }>(
    asked: string | undefined,
    body: () => Promise<T>,
  ): Promise<T | HostFailure> {
    return inTurn(asked, async (): Promise<T | HostFailure> => {
      made = null;
      const mark = savesFirst ? session.mark() : null;
      if (mark !== null) heldBefore = { ids: documentIds(session.document) };
      let accepted = false;
      try {
        const result = await body();
        // Set by `changed` meanwhile, which the compiler cannot see.
        const change = made as Made | null;
        if (change !== null && change.patches.length > 0) {
          changes++;
          const saved = mark === null ? { ok: true as const } : await persist();
          if (!saved.ok) {
            return {
              ok: false,
              reason: saved.unknown === true ? "save-unknown" : "save-failed",
              message: saved.message,
            };
          }
        }
        accepted = true;
        if (change !== null) tell(change);
        return result;
      } finally {
        heldBefore = null;
        if (accepted) mark?.forget();
        else if (mark !== null) {
          mark.takeBack();
          savedChanges = changes;
        }
      }
    });
  }

  function history(kind: "undo" | "redo"): Promise<HistoryOutcome> {
    return write(undefined, async (): Promise<HistoryOutcome> => {
      const result = session[kind]();
      if (!result.ok) return result;
      made = { author: HUMAN, patches: result.patches };
      return { ok: true };
    });
  }

  /** What others changed since the view of an operation last saw, or why it cannot be made. */
  function unseenBy({ view, n, base, operation }: ViewOperation): Patch[] | SyncOutcomeFailure {
    const since = changesAfter(base);
    if (since === null) {
      return refused("stale", "Too much changed since this was asked: read the document again.");
    }
    // The view knew what its own work did, and learns what its undos did from their answers.
    const step = isStep(operation.kind);
    // One made after this and run before it is not what it was made over either.
    const theirs = since.filter(
      ({ by }) => by?.view !== view || by.n > n || (!step && isStep(by.kind)),
    );
    if (step && theirs.length > 0) {
      const message = `The ${operation.kind} was asked before a change of someone else was seen.`;
      return refused("stale", message);
    }
    return theirs.flatMap(({ patches }) => patches);
  }

  /** Why a command cannot be made over `theirs`, if anything. */
  function commandConflict(
    operation: Extract<SyncOperation, { kind: "command" }>,
    theirs: readonly Patch[],
  ): SyncOutcomeFailure | null {
    if (theirs.length === 0) return null;
    // Computed apart: whether it writes what they wrote is known before anything changes. The IDs
    // it would create are of no one else's paths, whichever they are.
    const context = { ids: createIdGenerator("0"), author: HUMAN, time: time() };
    const computed = computeCommand(session.document, operation.name, operation.input, context);
    if (!computed.ok) return null;
    return patchesOverlap(theirs, computed.patches)
      ? refused("conflict", "Someone else changed the same thing first.")
      : null;
  }

  /**
   * Runs an edit of a view as a gesture of the session: all of it, or nothing. The time is this
   * host's, and so is the author. `joins`: it may be one step with the last change.
   */
  function edit(
    operation: Extract<SyncOperation, { kind: "edit" }>,
    theirs: readonly Patch[],
    joins: boolean,
  ): { ok: true; patches: readonly Patch[] } | SyncOutcomeFailure {
    const meta = { author: HUMAN, time: clock() };
    session.beginGesture(meta);
    let whole = false;
    try {
      const ran = runEdit(operation, theirs, (name, input, ids) =>
        session.execute(name, input, { ...meta, ids }),
      );
      if (!ran.ok) return ran;
      whole = true;
    } finally {
      if (!whole) session.cancelGesture();
    }
    if (operation.entry === "gesture") {
      return { ok: true, patches: session.commitGesture().committed };
    }
    // The view says that it came right after its last one: it joins that one if it was made, and
    // nothing else came between them.
    const as = operation.entry === "merged" && joins ? "merged" : "command";
    return { ok: true, patches: session.commitGesture(as).committed };
  }

  async function operate(asked: ViewOperation): Promise<SyncOutcome> {
    const { view, n, operation } = asked;
    let number: number | null = null;
    const told = (accepted: number) => {
      number = accepted;
      if (operation.kind === "edit" && operation.entry !== "gesture") {
        lastCommand = { view, revision: accepted };
      }
    };
    const by = { view, n, kind: operation.kind };
    const writing = write(undefined, async () => {
      // Whatever becomes of this one, the next one comes right after it, not after the one before.
      const former = lastCommand;
      lastCommand = null;
      const refusal = asked.refusal?.() ?? null;
      if (refusal !== null) return refusal;
      if ((await asked.stands?.()) === false) {
        return refused("stale", "What was to be taken back was not made.");
      }
      const theirs = unseenBy(asked);
      if (!Array.isArray(theirs)) return theirs;
      if (operation.kind === "edit") {
        const joins = former?.view === view && former.revision === revision;
        const ran = edit(operation, theirs, joins);
        if (!ran.ok) return ran;
        made = { author: HUMAN, patches: ran.patches, by, told };
        return { ok: true as const, output: null };
      }
      if (operation.kind === "command") {
        const conflict = commandConflict(operation, theirs);
        if (conflict !== null) return conflict;
        // The registry refuses a name it does not have.
        const name = operation.name as CommandName;
        const ran = await inner.execute(name, operation.input, HUMAN);
        if (ran.ok && made !== null) made = { ...(made as Made), by, told };
        return ran;
      }
      if (operation.kind === "undo-comment") {
        const meta = { author: HUMAN, time: clock(), commentId: operation.commentId };
        const ran = session.undoComment(meta);
        if (!ran.ok) {
          const why = refused(ran.reason, ran.message);
          return ran.reason === "conflict" ? { ...why, conflicts: ran.conflicts } : why;
        }
        const { patches, ok: _, ...undone } = ran;
        made = { author: HUMAN, patches, by, told };
        return { ok: true as const, output: undone };
      }
      const ran = session[operation.kind]();
      if (!ran.ok) return ran;
      made = { author: HUMAN, patches: ran.patches, by, told };
      return { ok: true as const, output: null };
    });
    // It is in the queue: what waited for the gesture comes after it.
    reservation.end(view, n);
    const result = await writing;
    if (result.ok) return { ok: true, revision: number, output: result.output };
    if ("unknownIds" in result || !isHostFailureReason(result.reason)) {
      return result as SyncOutcomeFailure;
    }
    return refused(OUTCOME_OF[result.reason], result.message);
  }

  /** `body` in turn, for a call that is about this document. One refused does not count. */
  function forAgent<T>(asked: string | undefined, body: () => Promise<T>) {
    return inTurn(asked, () => {
      reached();
      return body();
    });
  }
  /** As `forAgent`, once no gesture of a person is going on. */
  async function writeOfAgent<T extends { ok: boolean }>(
    asked: string | undefined,
    body: () => Promise<T>,
  ): Promise<T | HostFailure> {
    const result = await reservation.whenFree(async (begin) => {
      let held = false;
      const ran = await write<T | HostFailure>(asked, () => {
        // One may have begun while this waited for the calls before it.
        held = !begin();
        if (held) return Promise.resolve(hostFailure("busy"));
        reached();
        return body();
      });
      return held ? HELD : ran;
    });
    if (isAtRest()) rested();
    return result ?? hostFailure("busy");
  }

  /**
   * The calls of an agent. `allowed`: whether it still may, asked when the turn of each comes.
   * `witness`: who is told what they read and change.
   */
  const hostFor = (allowed: () => boolean, witness?: HostWitness): DocumentHost => {
    const ifAllowed =
      <T>(body: () => Promise<T>) =>
      async (): Promise<T | HostFailure> =>
        allowed() ? body() : hostFailure("access-ended");
    const read = <T>(asked: string | undefined, body: () => Promise<T>) =>
      forAgent(asked, ifAllowed(body));
    const change = <T extends { ok: boolean }>(asked: string | undefined, body: () => Promise<T>) =>
      writeOfAgent<T | HostFailure>(asked, ifAllowed(body));
    /** What `body` changes is this call's, and made for `asked`; an undo's is `null`. */
    const changing =
      <T>(asked: HostExecuteOptions | null | undefined, body: () => Promise<T>) =>
      async (): Promise<T> => {
        const result = await body();
        if (made !== null) {
          const { forComment, transactionId } = asked ?? {};
          made = {
            ...(made as Made),
            told: (accepted) => witness?.changed(accepted),
            ...(asked === null ? {} : { task: { forComment, transactionId, call: witness } }),
          };
        }
        return result;
      };
    return {
      during: hostFor,
      // Known without waiting: a staged call asks it, and has nothing to do with the writes running.
      current: async () =>
        closed ? hostFailure("document-changed") : { ok: true, document: token },
      execute: (name, input, author, asked) =>
        change(
          asked?.document,
          changing(asked, () => inner.execute(name, input, author, asked)),
        ),
      // Only looked at, it is no write: it waits for no gesture, and nothing is saved for it.
      undoAuthor: (author, to, preview = false) =>
        preview
          ? read(undefined, () => inner.undoAuthor(author, to, true))
          : change(
              undefined,
              changing(null, () => inner.undoAuthor(author, to)),
            ),
      undoComment: (author, id) =>
        change(
          undefined,
          changing(null, () => inner.undoComment(author, id)),
        ),
      applyBlock: (author, base, patches, asked) =>
        change(
          asked?.document,
          changing(asked, () => inner.applyBlock(author, base, patches, asked)),
        ),
      read: (asked) =>
        read(asked?.document, () => {
          witness?.read({ revision });
          return inner.read();
        }),
      tree: (nodeId, depth) =>
        read(undefined, () => {
          witness?.read({ revision });
          return inner.tree(nodeId, depth);
        }),
      describe: (ids, compact) =>
        read(undefined, () => {
          witness?.read({ revision });
          return inner.describe(ids, compact);
        }),
      // Asked of every document, to find the one a call is for: a slow save of one would hold the
      // calls for the others, in turn. An ID the write running removed counts too: it may be taken
      // back.
      async holds(ids) {
        if (closed) return hostFailure("document-changed");
        const held = new Set(session.holds(ids));
        const before = heldBefore === null ? null : (heldBefore.set ??= new Set(heldBefore.ids));
        return { ok: true, ids: ids.filter((id) => held.has(id) || before?.has(id) === true) };
      },
      checkpoint: (author, name) => read(undefined, () => inner.checkpoint(author, name)),
      checkpoints: (author) => read(undefined, () => inner.checkpoints(author)),
      selection: () =>
        read(undefined, async () => {
          const nodeIds = selection();
          if (nodeIds === null) return { ok: true, nodeIds: [], viewed: false };
          return { ok: true, nodeIds: [...nodeIds] };
        }),
      // Marks are removed from every document at once.
      setWorking: (agent, nodeIds) =>
        nodeIds === null
          ? inTurn(undefined, () => inner.setWorking(agent, nodeIds))
          : read(undefined, () => inner.setWorking(agent, nodeIds)),
      claimComment: (agent, id) => read(undefined, () => inner.claimComment(agent, id)),
      releaseComment: (agent, id) => read(undefined, () => inner.releaseComment(agent, id)),
      claims: () => read(undefined, () => inner.claims()),
      agentActive(author) {
        if (closed) return;
        inner.agentActive(author);
      },
      // Never in turn: it would hold the calls asked after it.
      async waitForChanges(request) {
        if (closed) return hostFailure("no-document-open");
        reached();
        const outcome = await feed.wait(request);
        return outcome.ok ? outcome : CLOSED_WHILE_WAITING;
      },
    };
  };
  const host = hostFor(() => true);

  /** Tells everyone that it is closed. */
  function finish(): void {
    feed.end();
    claims.destroy();
    marks.destroy();
    for (const follower of followers) follower.ended();
    followers.clear();
    worked();
  }

  return {
    environmentId,
    documentId,
    generation,
    token,
    host,
    get path() {
      return path;
    },
    get formerPaths() {
      return formerPaths;
    },
    tellPath() {
      toldPaths.add(path);
      return path;
    },
    get revision() {
      return revision;
    },
    state,
    work: workLog,
    get change() {
      return changes;
    },
    get workingAgents() {
      return marks.entries().map(([agent]) => agent);
    },
    isAt: (asked) => asked === path || asked === movingTo,
    get settled() {
      return isAtRest() && !unsaved();
    },
    human: {
      execute: (name, input, asked) =>
        write(asked?.document, () => inner.execute(name, input, HUMAN, asked)),
      undo: () => history("undo"),
      redo: () => history("redo"),
    },
    async file() {
      const found = await inTurn(undefined, async () => ({
        path,
        document: token,
        lastSave,
        ...(savesFirst ? { session: { id: token, openedAt, canUndo: session.canUndo } } : {}),
        ...(options.drafts === undefined ? {} : { drafts: await options.drafts(path) }),
      }));
      return "path" in found ? found : null;
    },
    async follow(follower, after) {
      const started = await inTurn(undefined, async () => {
        followers.add(follower);
        const missed = after === undefined ? null : changesAfter(after);
        return {
          revision,
          text: session.serialize(),
          missed: missed === null ? null : structuredClone(missed),
          stop: () => void followers.delete(follower),
        };
      });
      return "revision" in started ? started : null;
    },
    async assets() {
      const read = await inTurn(undefined, async () => ({
        revision,
        references: listAssetReferences(session.document),
      }));
      return "revision" in read ? read : null;
    },
    async snapshot() {
      const read = await inTurn(undefined, async () => ({ revision, text: session.serialize() }));
      return "revision" in read ? read : null;
    },
    operate,
    reserve(view, n) {
      if (!closed) reservation.hold(view, n);
    },
    release: reservation.end,
    save: () => inTurn(undefined, persist),
    move: (to, move) =>
      inTurn(undefined, async (): Promise<WriteResult> => {
        const saved = await persist();
        if (!saved.ok) return saved;
        movingTo = to;
        try {
          const moved = await move();
          if (moved.ok && to !== path) {
            // One it is back at is its own again, and a former one once it leaves it again.
            formerPaths = [...formerPaths.filter((former) => former !== path), path]
              .filter((former) => former !== to)
              .filter(isKept);
            path = to;
            stateChanged();
          }
          return moved;
        } finally {
          movingTo = null;
        }
      }),
    async changedOnDisk() {
      const changed = await inTurn(undefined, async () => {
        if (saving !== null || unsaved()) return null;
        const read = await options.read(path);
        return read.ok && read.text !== known ? read.text : null;
      });
      return typeof changed === "string" ? changed : null;
    },
    async close(notSaved, whenClosed) {
      const ended = await inTurn(undefined, async () => {
        if (notSaved === "keep" && (saving !== null || unsaved())) return false;
        if (notSaved === "save" && !(await persist()).ok) return false;
        // Nothing is written once it is closed: its file may be another document's by then.
        if (saving !== null) await saving;
        closed = true;
        reservation.clear();
        whenClosed?.();
        return true;
      });
      if (ended === false) return false;
      finish();
      return true;
    },
    async pause() {
      const held = Promise.withResolvers<PausedDocument | null>();
      const over = Promise.withResolvers<void>();
      const pausing = inTurn(undefined, async () => {
        const saved = await persist();
        held.resolve({
          saved,
          text: () => session.serialize(),
          resume: over.resolve,
          end() {
            closed = true;
            reservation.clear();
            over.resolve();
          },
        });
        await over.promise;
        if (closed) finish();
      });
      // Closed before its turn came.
      void pausing.then(() => held.resolve(null));
      return held.promise;
    },
  };
}
