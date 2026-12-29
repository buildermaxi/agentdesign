import {
  type Author,
  type Checkpoint,
  type ClaimResult,
  claimSummary,
  type CommandFailure,
  type CommandName,
  type CommandOutput,
  type CommentClaim,
  type CommentClaims,
  type CommentId,
  createCommentClaims,
  describeNodes,
  type Document,
  isEmptySummary,
  type MeasuredWidths,
  type NodeDetails,
  type NodeId,
  type Patch,
  type ReadFailure,
  type Session,
  summarizeChanges,
  summarizeTree,
  type Timers,
  type TreeEntry,
  type UndoAuthorOutcome,
  type UndoAuthorSuccess,
  type UndoCommentOutcome,
  unreadNodes,
  WORKING_MARK_TTL_MS,
} from "@opendesign/core";
import {
  type ChangeFeed,
  type ChangesFound,
  createChangeFeed,
  type WaitForChangesRequest,
} from "./changes.ts";

/**
 * Why the host could not reach a document. `document-changed`: the document was closed since the
 * call read which one was open (`current`), so nothing was done. `busy`: the user was moving or
 * resizing something on the canvas the whole time the call could wait, so nothing was done.
 * `save-failed`: the host saves before it answers, and could not: the change was taken back.
 * `save-unknown`: it was taken back too, but the file may hold it: the disk failed midway and cannot
 * be read. Making the change again could make it twice. `access-ended`: the caller's access was
 * revoked or expired while the call ran (a remote host).
 */
export type HostFailureReason =
  | "no-document-open"
  | "renderer-unavailable"
  | "document-changed"
  | "busy"
  | "save-failed"
  | "save-unknown"
  | "transaction-ended"
  | "access-ended";

export type HostFailure = { ok: false; reason: HostFailureReason; message: string };

export type HostExecuteResult<N extends CommandName> =
  | { ok: true; output: CommandOutput<N> }
  | CommandFailure
  | HostFailure;

export type HostReadResult = { ok: true; document: Document } | HostFailure;

/** `get_tree`'s read (`summarizeTree`), or why it failed. */
export type HostTreeResult =
  | { ok: true; pages: TreeEntry[] }
  | { ok: true; node: TreeEntry }
  | ReadFailure
  | HostFailure;

/** `get_node`'s read (`describeNodes`), or why it failed. */
export type HostDescribeResult = { ok: true; nodes: NodeDetails[] } | ReadFailure | HostFailure;

/** Those of the IDs asked for that name something in the document, or why it was not reached. */
export type HostHoldsResult = { ok: true; ids: string[] } | HostFailure;

/**
 * The nodes the user has selected on the canvas, in the order they were selected. `viewed: false`:
 * nobody has the document in a view, so nothing can be.
 */
export type HostSelectionResult = { ok: true; nodeIds: NodeId[]; viewed?: false } | HostFailure;

/** `unknown-node`: some of the IDs are not nodes of the document; no mark changed. */
export type HostWorkingResult = { ok: true } | ReadFailure | HostFailure;

/** A claim taken or given back, or why not: no claim changed then (`core`'s `claims.ts`). */
export type HostClaimResult = ClaimResult | HostFailure;

/** The comments agents took, in the order they were taken. */
export type HostClaimsResult = { ok: true; claims: CommentClaim[] } | HostFailure;

/** `undoAuthor`'s outcome: what was undone, or why nothing was (conflicts, checkpoint refused). */
export type HostUndoAuthorResult = UndoAuthorOutcome | HostFailure;

/** `undoComment`'s outcome (#206): as `undoAuthor`'s, or no such comment. */
export type HostUndoCommentResult = UndoCommentOutcome | HostFailure;

/** The checkpoint set (#201). */
export type HostCheckpointResult = { ok: true; checkpointId: string } | HostFailure;

/** The checkpoints of one author, oldest first. */
export type HostCheckpointsResult = { ok: true; checkpoints: Checkpoint[] } | HostFailure;

/**
 * `applyBlock`'s outcome. `changed`: the document is no longer the one the block was built on;
 * `invalid-block`: the block does not apply; `unknown-comment`: the document has no comment
 * `forComment`. Either way nothing changed.
 */
export type HostApplyBlockResult =
  | { ok: true }
  | { ok: false; reason: "changed" | "invalid-block" | "unknown-comment"; message: string }
  | HostFailure;

/** What a wait for changes found, or why the document could not be reached. */
export type HostWaitResult = ChangesFound | HostFailure;

/** Which document is open: a token that changes whenever another one is opened. */
export type HostCurrentResult = { ok: true; document: string } | HostFailure;

export type HostExecuteOptions = {
  /**
   * Runs only if this document (a `current` token) is still the open one; else `document-changed`.
   */
  document?: string;
  /** For a write, the comment it is made for (#206): its history entry is tagged with it. */
  forComment?: CommentId;
  /**
   * The rendered widths measured for a write that places artboards (`CommandContext.widths`), of
   * those that still hold in the document it is about to change: asked as the write runs.
   */
  widths?: (doc: Document) => MeasuredWidths;
  /** For a transaction's block, its ID: who reviews the change knows it as one. */
  transactionId?: string;
};

/** A transaction's copy of the document, after `writes` changes staged on it. */
export type StagedMoment = { transactionId: string; writes: number };

/**
 * Told what one call did to the document it reached, for who reviews the agents' work. It must not
 * throw.
 */
export type HostWitness = {
  /** It read the document as change `revision` left it, or a transaction's copy of it. */
  read(at: { revision: number } | StagedMoment): void;
  /** Change `revision` is its own, accepted. `staged`: it is that block, as it was then. */
  changed(revision: number, staged?: StagedMoment): void;
};

/**
 * What a tool receives to reach one document: the one the call was routed to (`documents.ts`). In
 * tests it wraps a `core` session; in the app it goes through IPC to the renderer that has the file
 * open. A tool's only way to change anything is
 * `execute`, so every change goes through a registered command and the session's history.
 */
export type DocumentHost = {
  /**
   * The same host for a caller whose access may end: each call asks `allowed` once its turn comes,
   * and fails with `access-ended` in place of doing anything. For a host whose calls wait.
   * `witness` is told what they read and changed.
   */
  during?(allowed: () => boolean, witness?: HostWitness): DocumentHost;
  /** Runs a registered command as `author`. The host stamps the time. */
  execute<N extends CommandName>(
    name: N,
    input: unknown,
    author: Author,
    options?: HostExecuteOptions,
  ): Promise<HostExecuteResult<N>>;
  /**
   * The open document, as a token: a call that waits between deciding and writing (an image
   * download) passes it to `execute`, so it never writes to a document opened meanwhile.
   */
  current(): Promise<HostCurrentResult>;
  /**
   * A snapshot of the current document: a copy, never the live object. With `options.document`,
   * only if that document is still the open one; else `document-changed`.
   */
  read(options?: Pick<HostExecuteOptions, "document">): Promise<HostReadResult>;
  /**
   * `summarizeTree` of the current document, computed where it lives: unlike `read`, only the
   * summary is copied (#66). `nodeId` `undefined`: every page.
   */
  tree(nodeId: string | undefined, depth: number): Promise<HostTreeResult>;
  /** `describeNodes` of the current document, computed where it lives, as `tree`. */
  describe(ids: readonly string[], compact?: boolean): Promise<HostDescribeResult>;
  /**
   * `Session.holds`: which of `ids` name a page, a node, a comment or a reply of the document
   * (#167), or one of its checkpoints (#201).
   */
  holds(ids: readonly string[]): Promise<HostHoldsResult>;
  /**
   * Undoes the changes of `author` still in the history and no one else's, as one history entry
   * (`Session.undoAuthor`); a conflict with a later change of someone else changes nothing. With
   * `to`, only those after that checkpoint of `author`. With `preview`, only says what it would do.
   */
  undoAuthor(author: Author, to?: string, preview?: boolean): Promise<HostUndoAuthorResult>;
  /**
   * Undoes the changes `author` made for comment `id` (`HostExecuteOptions.forComment`) still in the
   * history, by the same rules (`Session.undoComment`).
   */
  undoComment(author: Author, id: CommentId): Promise<HostUndoCommentResult>;
  /**
   * Sets a checkpoint of `author` after its last change in the history (`Session.checkpoint`):
   * `undoAuthor` goes back to it. In memory with the history: closing the document drops it.
   */
  checkpoint(author: Author, name: string): Promise<HostCheckpointResult>;
  /** The checkpoints of `author`, oldest first. */
  checkpoints(author: Author): Promise<HostCheckpointsResult>;
  /**
   * Applies a transaction's block (#73): `patches`, built on a copy of the document whose
   * canonical text was `base`, as one history entry by `author` (`Session.applyBlock`), only if
   * the document's text is still `base`; else `changed`. With `options.document`, only if that
   * document is still the open one.
   */
  applyBlock(
    author: Author,
    base: string,
    patches: Patch[],
    options?: HostExecuteOptions,
  ): Promise<HostApplyBlockResult>;
  /**
   * Agent `author` wrote in a transaction: its working marks and its claims last as after a write
   * (`WORKING_MARK_TTL_MS`). Nothing else; no answer.
   */
  agentActive(author: Author): void;
  /** What the user has selected on the canvas. Renderer state, not the document. */
  selection(): Promise<HostSelectionResult>;
  /**
   * Shows that agent `agent` (its self-reported name) works on the artboards holding `nodeIds`,
   * replacing its previous marks; `null` removes them. Renderer state, not the document: it is not
   * saved and not in the history. A mark ends on its own after `WORKING_MARK_TTL_MS` without a
   * write from that agent.
   */
  setWorking(agent: string, nodeIds: readonly NodeId[] | null): Promise<HostWorkingResult>;
  /**
   * Agent `agent` (its self-reported name) takes comment `id` (#202), refused while another has it.
   * Renderer state, as the working marks, with the same lifetime; it also ends once the comment is
   * resolved or deleted. A claim and its end are changes by that agent for `waitForChanges`.
   */
  claimComment(agent: string, id: CommentId): Promise<HostClaimResult>;
  /** Gives comment `id` back: fine when nobody has it, refused when another agent does. */
  releaseComment(agent: string, id: CommentId): Promise<HostClaimResult>;
  /** The comments agents took. */
  claims(): Promise<HostClaimsResult>;
  /**
   * Waits for a change to the open document that `request` counts (see `ChangeFeed.wait`), in the
   * host: no request to the window stays open meanwhile. A document closed while it waits fails it
   * with `no-document-open`.
   */
  waitForChanges(request: WaitForChangesRequest): Promise<HostWaitResult>;
};

/**
 * What the memory host shows of the canvas: the selection a test sets, and the working marks
 * tools set, by agent.
 */
export type MemoryCanvas = {
  selection: NodeId[];
  working: Map<string, NodeId[]>;
  /** The agents `agentActive` named, in order. */
  active: string[];
};

export function createMemoryCanvas(selection: NodeId[] = []): MemoryCanvas {
  return { selection, working: new Map(), active: [] };
}

/** What a session's host does to the canvas: `MemoryCanvas`, or what stands for it. */
export type SessionCanvas = {
  readonly selection: readonly NodeId[];
  readonly working: { delete(agent: string): unknown; set(agent: string, ids: NodeId[]): unknown };
  readonly active: { push(agent: string): unknown };
};

/** The memory host's document: a session, or no document for the reason given. */
export type MemoryHostState = Session | HostFailureReason;

const HOST_FAILURE_MESSAGES: Readonly<Record<HostFailureReason, string>> = {
  "no-document-open": "No document is open: open or create a file in the app first.",
  "renderer-unavailable": "The window that has the document open is not responding.",
  "document-changed":
    "The document was closed while this call ran: nothing was changed. Open it again with " +
    "open_file to write to it.",
  busy:
    "The user was moving or resizing something on the canvas the whole time this call waited: " +
    "nothing was changed. Call again in a moment.",
  "save-failed": "The change could not be saved to the file, so it was not made.",
  "save-unknown":
    "The change may or may not be in the file, which cannot be read now. Do not make it again: " +
    "open_file reads the file again.",
  "transaction-ended":
    "The transaction this call names ended while it ran: nothing was staged. Begin a new one.",
  "access-ended":
    "Your access to this project ended while this call ran, so its answer is withheld. What it " +
    "wrote before that stays.",
};

/** True for the reasons of `HostFailure`, as opposed to a command's failure reasons. */
export function isHostFailureReason(reason: string): reason is HostFailureReason {
  return Object.hasOwn(HOST_FAILURE_MESSAGES, reason);
}

export function hostFailure(reason: HostFailureReason): HostFailure {
  return { ok: false, reason, message: HOST_FAILURE_MESSAGES[reason] };
}

/** The failure of a wait whose document was closed while it waited. */
export const CLOSED_WHILE_WAITING: HostFailure = {
  ok: false,
  reason: "no-document-open",
  message: "The document was closed while this call waited: open or create a file first.",
};

/** How a claim's lifetime runs in a process: a claim left at its end never keeps it alive. */
export const UNREF_TIMERS: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export type SessionHostOptions = {
  clock: () => number;
  canvas: SessionCanvas;
  claims: CommentClaims;
  /** `author` changed the document by `patches`, in order: none for a write that changed nothing. */
  changed(author: Author, patches: readonly Patch[]): void;
};

/** What a session answers by itself: which document it is and the waits are its owner's. */
export type SessionHost = Omit<DocumentHost, "current" | "waitForChanges">;

/**
 * What a host does on a `core` session in its own process: the memory host's, and that of the
 * document service (`packages/server`). Each call runs at once, with the time from `clock`. What is
 * read is a copy, never the live document. Who calls it orders the calls and tells of the changes.
 */
export function createSessionHost(
  session: Session,
  { clock, canvas, claims, changed }: SessionHostOptions,
): SessionHost {
  /** An undo's outcome as a host gives it: without the patches. */
  function undone(
    author: Author,
    result: UndoAuthorSuccess & { patches: Patch[] },
    preview = false,
  ) {
    if (!preview) changed(author, result.patches);
    const { entries, changes, changeCount, olderDropped } = result;
    return { ok: true as const, entries, changes, changeCount, olderDropped };
  }
  return {
    async execute(name, input, author, options) {
      const forComment = options?.forComment;
      const widths = options?.widths?.(session.document);
      const result = session.execute(name, input, { author, time: clock(), forComment, widths });
      if (!result.ok) return result;
      changed(author, result.patches);
      return { ok: true, output: result.output };
    },
    async read() {
      return { ok: true, document: structuredClone(session.document) };
    },
    async tree(nodeId, depth) {
      return structuredClone(summarizeTree(session.document, nodeId, depth));
    },
    async describe(ids, compact) {
      return structuredClone(describeNodes(session.document, ids, compact));
    },
    async holds(ids) {
      return { ok: true, ids: session.holds(ids) };
    },
    async undoAuthor(author, to, preview = false) {
      const result = session.undoAuthor({
        author,
        time: clock(),
        preview,
        ...(to === undefined ? {} : { to }),
      });
      return result.ok ? undone(author, result, preview) : result;
    },
    async undoComment(author, id) {
      const result = session.undoComment({ author, time: clock(), commentId: id });
      return result.ok ? undone(author, result) : result;
    },
    async checkpoint(author, name) {
      return { ok: true, checkpointId: session.checkpoint({ author, time: clock(), name }) };
    },
    async checkpoints(author) {
      return { ok: true, checkpoints: session.checkpoints(author) };
    },
    async applyBlock(author, base, patches, options) {
      if (session.serialize() !== base) {
        return { ok: false, reason: "changed", message: "The document changed: nothing applied." };
      }
      const forComment = options?.forComment;
      const result = session.applyBlock(patches, { author, time: clock(), forComment });
      if (!result.ok) return result;
      changed(author, result.patches);
      return { ok: true };
    },
    agentActive(author) {
      if (author.kind !== "agent") return;
      canvas.active.push(author.id);
      claims.touch(author.id);
    },
    async selection() {
      return { ok: true, nodeIds: [...canvas.selection] };
    },
    async setWorking(agent, nodeIds) {
      if (nodeIds === null) {
        canvas.working.delete(agent);
        return { ok: true };
      }
      const missing = unreadNodes(
        session.document,
        nodeIds.map((id) => ({ id })),
      );
      if (missing !== undefined) return missing;
      canvas.working.set(agent, [...nodeIds]);
      return { ok: true };
    },
    claimComment: async (agent, id) => claims.claim(agent, id),
    releaseComment: async (agent, id) => claims.release(agent, id),
    claims: async () => ({ ok: true, claims: claims.entries() }),
  };
}

/** The host of a document that cannot be reached: every call fails for `reason`. */
function failingHost(reason: HostFailureReason): DocumentHost {
  const fail = async () => hostFailure(reason);
  return {
    current: fail,
    execute: fail,
    read: fail,
    tree: fail,
    describe: fail,
    holds: fail,
    undoAuthor: fail,
    undoComment: fail,
    checkpoint: fail,
    checkpoints: fail,
    applyBlock: fail,
    agentActive: () => undefined,
    selection: fail,
    setWorking: fail,
    claimComment: fail,
    releaseComment: fail,
    claims: fail,
    waitForChanges: fail,
  };
}

/**
 * The in-memory host used by tests: runs commands on `state`'s session with the time from `clock`.
 * `read` returns a copy, as IPC will. `canvas` stands for the renderer's state: the selection and
 * the working marks (with no expiry). Claims on comments are `core`'s, as in the app; `expiry` is
 * their lifetime and its timers. Every change the host makes is recorded in `feed`, with its
 * author, as the app's renderer reports them. Built with a failure reason instead of a session,
 * every call returns that failure.
 */
export function createMemoryHost(
  state: MemoryHostState,
  clock: () => number,
  canvas: MemoryCanvas = createMemoryCanvas(),
  feed: ChangeFeed = createChangeFeed({ id: "memory" }),
  expiry: { ttlMs?: number; timers?: Timers } = {},
): DocumentHost {
  if (typeof state === "string") return failingHost(state);
  const claims = createCommentClaims({
    doc: state.document,
    ttlMs: expiry.ttlMs ?? WORKING_MARK_TTL_MS,
    timers: expiry.timers ?? UNREF_TIMERS,
    onChange: ({ commentId, agent }, change) =>
      feed.record({ kind: "agent", id: agent }, claimSummary(commentId, change), clock()),
  });
  return {
    ...createSessionHost(state, {
      clock,
      canvas,
      claims,
      changed(author, patches) {
        const summary = claims.settle(summarizeChanges(patches));
        if (!isEmptySummary(summary)) feed.record(author, summary, clock());
        if (author.kind === "agent") claims.touch(author.id);
      },
    }),
    // One document for the host's whole life.
    current: async () => ({ ok: true, document: "memory" }),
    async waitForChanges(request) {
      const outcome = await feed.wait(request);
      return outcome.ok ? outcome : CLOSED_WHILE_WAITING;
    },
  };
}
