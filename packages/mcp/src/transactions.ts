import {
  type Author,
  type CommentId,
  createSession,
  describeNodes,
  diffDocuments,
  type Document,
  heldIds,
  listAssetReferences,
  type DocumentDiff,
  type Patch,
  serializeDocument,
  type Session,
  summarizeTree,
} from "@opendesign/core";
import { randomBytes, randomUUID } from "node:crypto";
import type { OpenDocument } from "./documents.ts";
import { type DocumentHost, type HostFailure, hostFailure, type HostWitness } from "./host.ts";

/** How long a transaction stays open without a call that names it (#73). */
export const TRANSACTION_IDLE_MS = 5 * 60_000;
/** How many ended transactions are remembered, so a call naming one says how it ended. */
export const ENDED_TRANSACTIONS_KEPT = 256;

/**
 * How a transaction ended. `rolled-back-by-name`: a `rollback_transaction` without an ID, from a
 * client with the same name, dropped it. `document-closed`: the document it was begun on closed.
 * `app-quitting`: the app is closing.
 */
export type TransactionEnding =
  | "committed"
  | "rolled-back"
  | "rolled-back-by-name"
  | "timed-out"
  | "document-closed"
  | "app-quitting";

/**
 * Why a transaction call failed. `transaction-open`: a transaction is open on the document under
 * the caller's name (a second `begin`, or a write without its ID). `unknown-transaction`: no transaction has this ID
 * for this caller. `transaction-ended`: it ended (`ended` says how). `no-transaction`: a rollback
 * without an ID found none open under the caller's name; `several-transactions`: it found one on
 * each of several documents (`files`). `changed-since-begin`: the document
 * changed since `begin`, so the block was not applied (`changes` says what changed); the
 * transaction stays open. `invalid-block`: the block no longer applies (a bug: nothing changed).
 * `unknown-comment`: the comment the commit is for (`forComment`) is not in the document; the
 * transaction stays open. `comment-on-commit`: a staged write named the comment it is for, which
 * only the commit does (#206).
 */
export type TransactionFailureReason =
  | "transaction-open"
  | "unknown-transaction"
  | "transaction-ended"
  | "no-transaction"
  | "several-transactions"
  | "changed-since-begin"
  | "invalid-block"
  | "unknown-comment"
  | "comment-on-commit";

export type TransactionFailure = {
  ok: false;
  kind: "transaction";
  reason: TransactionFailureReason;
  message: string;
  ended?: TransactionEnding;
  changes?: DocumentDiff;
  /** `several-transactions`: the files the transactions were begun on. */
  files?: string[];
};

/** A failure from the document host, passed on as it is. */
type HostCallFailure = HostFailure & { kind: "host" };

export type TransactionResult<T> = ({ ok: true } & T) | TransactionFailure | HostCallFailure;

/**
 * A transaction's staged view: a `DocumentHost` that reads and writes its copy, and the document
 * it was begun on.
 */
export type TransactionView = { host: DocumentHost; document: OpenDocument; done(): void };

export type Transactions = {
  /**
   * Opens a transaction for `author` on `document`: a copy of it that only calls naming the
   * returned ID read and change. It is bound to that document, whatever tab is shown. Refused
   * while one is open on it under the same name.
   */
  begin(
    author: Author,
    document: OpenDocument,
  ): Promise<TransactionResult<{ transactionId: string }>>;
  /**
   * The staged view of transaction `id` for one call by `author`, which counts as activity until
   * `done`. Fails when it is not `author`'s, or ended, or its document closed.
   */
  view(id: string, author: Author): Promise<TransactionResult<{ view: TransactionView }>>;
  /** What the block changes so far. */
  diff(id: string, author: Author): Promise<TransactionResult<{ diff: DocumentDiff }>>;
  /**
   * Applies the block to the document as one history entry by `author`, if the document did not
   * change since `begin`; else the transaction stays open and the failure says what changed. Asked
   * again after it committed (a lost reply), it answers `alreadyCommitted`. `forComment`: the
   * comment the block is made for, which tags its entry (#206). `allowed`: whether the caller still
   * may write, asked when its turn comes; `witness` is told of the change (`DocumentHost.during`).
   */
  commit(
    id: string,
    author: Author,
    forComment?: CommentId,
    allowed?: () => boolean,
    witness?: HostWitness,
  ): Promise<
    TransactionResult<{ alreadyCommitted: boolean; diff: DocumentDiff; path: string | null }>
  >;
  /** The document the open transaction `id` of `author` is bound to; `null` when there is none. */
  begunOn(id: string, author: Author): OpenDocument | null;
  /** The path of the document transaction `id` of `author` was committed to; `null` when it was not. */
  committedTo(id: string, author: Author): string | null;
  /**
   * Drops transaction `id`, or with `undefined` the one open under `author`'s name (its ID lost):
   * on `document` if given, else the only one. The document, the file and the history are
   * untouched. `on`: the document it was begun on, `null` when it was rolled back already.
   */
  rollback(
    id: string | undefined,
    author: Author,
    document?: OpenDocument,
  ): Promise<TransactionResult<{ transactionId: string; on: OpenDocument | null }>>;
  /** True while a transaction is open on the document of `host` under `author`'s name. */
  isOpenFor(author: Author, host: DocumentHost): boolean;
  /** Ends every transaction on document `token`: it was closed. */
  documentGone(token: string): void;
  /** Ends every open transaction (the app is quitting). */
  endAll(ending: TransactionEnding): void;
  /** How many transactions are open. */
  readonly openCount: number;
  /**
   * The `asset://` references of every open transaction's staged document: images a commit would
   * bring into the document, which a cleanup of the library must keep (#71).
   */
  assetReferences(): string[];
};

export type TransactionOptions = {
  /** Defaults to `Date.now`. */
  clock?: () => number;
  /** Defaults to the global timers. */
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  /** Defaults to `TRANSACTION_IDLE_MS`. */
  idleMs?: number;
  /** Defaults to random IDs. Tests only. */
  newId?: () => string;
  /**
   * What a call naming a transaction nobody knows is told besides: for a host that may have started
   * again since it began, its transactions forgotten.
   */
  unknownNote?: string;
};

type Open = {
  id: string;
  author: Author;
  /** The document it was begun on: the only one it ever reads or writes. */
  on: OpenDocument;
  /** That document's `DocumentHost.current` token. */
  document: string;
  /** The document at `begin`, and its text: the block applies only if the document is still it. */
  baseDocument: Document;
  base: string;
  session: Session;
  /** Every change the block made, in order. */
  patches: Patch[];
  ended: TransactionEnding | null;
  /** Calls running on it: it does not time out under them. */
  calls: number;
  timer: unknown;
  /** One commit at a time. */
  committing: boolean;
};

type Ended = {
  author: string;
  ending: TransactionEnding;
  diff: DocumentDiff | null;
  path: string | null;
};

/**
 * Transactions (#73): blocks of writes staged on a copy of the document, in the main process. The
 * document, the file, the canvas and the history only change on commit, as one entry. Shared by
 * every MCP request: a transaction is found by its ID, never by the client's name, so two clients
 * with the same name never write into each other's block (#64: a name is not an identity).
 */
export function createTransactions(options: TransactionOptions = {}): Transactions {
  const clock = options.clock ?? Date.now;
  const timers = options.timers ?? {
    // Never what keeps the process running.
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms).unref(),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const idleMs = options.idleMs ?? TRANSACTION_IDLE_MS;
  const { unknownNote = "" } = options;
  const newId = options.newId ?? (() => randomUUID());
  const open = new Map<string, Open>();
  const ended = new Map<string, Ended>();
  /** The documents (`current` tokens) that went: a `begin` that read one opens nothing. */
  const gone = new Set<string>();
  /** Set once every transaction ended for good (the app quitting): no `begin` after it. */
  let closedWith: TransactionEnding | null = null;

  /** The transactions open under `author`'s name, at most one per document. */
  function openBy(author: Author): Open[] {
    const name = nameOf(author);
    return [...open.values()].filter((transaction) => nameOf(transaction.author) === name);
  }

  function openOn(author: Author, host: DocumentHost): Open | undefined {
    return openBy(author).find((transaction) => transaction.on.host === host);
  }

  /**
   * Ends `transaction` as `ending`. A block that landed is `committed` whatever ended it meanwhile
   * (the app quitting, the document going): `force` says so.
   */
  function end(
    transaction: Open,
    ending: TransactionEnding,
    diff: DocumentDiff | null,
    force = false,
  ): void {
    if (transaction.ended !== null && !force) return;
    transaction.ended = ending;
    timers.clearTimeout(transaction.timer);
    open.delete(transaction.id);
    // Set again, not only added: a forced ending replaces the one recorded.
    ended.delete(transaction.id);
    ended.set(transaction.id, {
      author: nameOf(transaction.author),
      ending,
      diff,
      path: transaction.on.path,
    });
    if (ended.size > ENDED_TRANSACTIONS_KEPT) {
      const oldest = ended.keys().next().value;
      if (oldest !== undefined) ended.delete(oldest);
    }
  }

  /** Restarts the idle timer; while calls or a commit run on it, it never fires. */
  function touch(transaction: Open): void {
    timers.clearTimeout(transaction.timer);
    transaction.timer = timers.setTimeout(() => {
      if (transaction.calls > 0 || transaction.committing) touch(transaction);
      else end(transaction, "timed-out", null);
    }, idleMs);
  }

  /**
   * Transaction `id` of `author`, open, its document too. A transaction whose document closed ends
   * here, as the call finds out.
   */
  async function find(
    id: string,
    author: Author,
  ): Promise<{ ok: true; transaction: Open } | TransactionFailure | HostCallFailure> {
    // How it ended is known without the document: said even with none open.
    const missing = notOpen(id, author);
    if (missing !== undefined) return missing;
    // A document that cannot be reached now is said next: the transaction may still be fine.
    const current = await (open.get(id) as Open).on.host.current();
    if (!current.ok) return { ...current, kind: "host" };
    // Again: it may have ended, or never been this author's, while the document was asked.
    const refused = notOpen(id, author);
    if (refused !== undefined) return refused;
    const transaction = open.get(id) as Open;
    if (current.document !== transaction.document) {
      end(transaction, "document-closed", null);
      return endedFailure(id, "document-closed");
    }
    return { ok: true, transaction };
  }

  /** Why transaction `id` is not open for `author`, or `undefined` when it is. */
  function notOpen(id: string, author: Author): TransactionFailure | undefined {
    const transaction = open.get(id);
    if (transaction !== undefined && nameOf(transaction.author) === nameOf(author))
      return undefined;
    const known = ended.get(id);
    if (known !== undefined && known.author === nameOf(author)) {
      return endedFailure(id, known.ending);
    }
    return {
      ok: false,
      kind: "transaction",
      reason: "unknown-transaction",
      message: `No transaction \`${id}\` was begun by you: begin_transaction returns its ID.${unknownNote}`,
    };
  }

  /**
   * The refusal of a commit on a document that changed since `begin`, with what changed; how it
   * ended instead when it ended while the document was read.
   */
  async function changedSinceBegin(transaction: Open): Promise<TransactionFailure> {
    // `document-changed` here may be a close that then fails: the document really closed ends it
    // through `documentGone`.
    const live = await transaction.on.host.read({ document: transaction.document });
    if (transaction.ended !== null) return endedFailure(transaction.id, transaction.ended);
    const changes = live.ok ? diffDocuments(transaction.baseDocument, live.document) : undefined;
    return {
      ok: false,
      kind: "transaction",
      reason: "changed-since-begin",
      message:
        "The document changed since begin_transaction (see `changes`): nothing was committed. " +
        "The transaction stays open: read the document again, then roll this one back and stage " +
        "the writes again in a new one.",
      ...(changes === undefined ? {} : { changes }),
    };
  }

  function alreadyOpen(transaction: Open): TransactionFailure {
    const writes = transaction.patches.length;
    return {
      ok: false,
      kind: "transaction",
      reason: "transaction-open",
      message:
        `A transaction is already open on this document under your name (${writes} change` +
        `${writes === 1 ? "" : "s"} staged): commit or roll it back first. If it is yours and ` +
        "you lost its ID, rollback_transaction without an ID drops it. Another client with the " +
        "same name, or the same access, may own it.",
    };
  }

  function stagedHost(transaction: Open, witness?: HostWitness): DocumentHost {
    const { host } = transaction.on;
    const doc = () => transaction.session.document;
    const stale = (): HostFailure | null =>
      transaction.ended === null
        ? null
        : {
            ok: false,
            reason: "transaction-ended",
            message: endedFailure(transaction.id, transaction.ended).message,
          };
    return {
      // Nothing here waits for a turn: the access is asked again at the commit.
      during: (_, watching) => stagedHost(transaction, watching),
      async current() {
        return stale() ?? { ok: true, document: transaction.document };
      },
      async execute(name, input, _author, executeOptions) {
        const failure = stale();
        if (failure !== null) return failure;
        if (
          executeOptions?.document !== undefined &&
          executeOptions.document !== transaction.document
        ) {
          return { ok: false, reason: "document-changed", message: DOCUMENT_CHANGED };
        }
        const result = transaction.session.execute(name, input, {
          author: transaction.author,
          time: clock(),
          widths: executeOptions?.widths?.(transaction.session.document),
        });
        if (!result.ok) return result;
        for (const patch of result.patches) transaction.patches.push(patch);
        if (result.patches.length > 0) host.agentActive(transaction.author);
        return { ok: true, output: result.output };
      },
      async read(readOptions) {
        const failure = stale();
        if (failure !== null) return failure;
        if (readOptions?.document !== undefined && readOptions.document !== transaction.document) {
          return { ok: false, reason: "document-changed", message: DOCUMENT_CHANGED };
        }
        witness?.read({ transactionId: transaction.id, writes: transaction.patches.length });
        return { ok: true, document: structuredClone(doc()) };
      },
      async tree(nodeId, depth) {
        return stale() ?? structuredClone(summarizeTree(doc(), nodeId, depth));
      },
      async describe(ids, compact) {
        return stale() ?? structuredClone(describeNodes(doc(), ids, compact));
      },
      async holds(ids) {
        return stale() ?? { ok: true, ids: heldIds(doc(), ids) };
      },
      // Refused before they get here: no undo tool runs in a transaction, nor does `checkpoint`.
      undoAuthor: (author, to, preview) => host.undoAuthor(author, to, preview),
      undoComment: (author, id) => host.undoComment(author, id),
      checkpoint: (author, name) => host.checkpoint(author, name),
      checkpoints: (author) => host.checkpoints(author),
      selection: () => host.selection(),
      setWorking: (agent, nodeIds) => host.setWorking(agent, nodeIds),
      claimComment: (agent, id) => host.claimComment(agent, id),
      releaseComment: (agent, id) => host.releaseComment(agent, id),
      claims: () => host.claims(),
      waitForChanges: (request) => host.waitForChanges(request),
      applyBlock: (author, base, patches, applyOptions) =>
        host.applyBlock(author, base, patches, applyOptions),
      agentActive: (author) => host.agentActive(author),
    };
  }

  return {
    async begin(author, on) {
      const { host } = on;
      const already = openOn(author, host);
      if (already !== undefined) return alreadyOpen(already);
      const current = await host.current();
      if (!current.ok) return { ...current, kind: "host" };
      const read = await host.read({ document: current.document });
      if (!read.ok) return { ...read, kind: "host" };
      // The document went, or the app began quitting, while it was read: nothing to begin on.
      if (gone.has(current.document) || closedWith !== null) {
        return { ...hostFailure("document-changed"), kind: "host" };
      }
      // Checked again: another begin under this name may have run while this one read.
      const raced = openOn(author, host);
      if (raced !== undefined) return alreadyOpen(raced);
      const id = newId();
      const baseDocument = read.document;
      const transaction: Open = {
        id,
        author: author.kind === "agent" ? { kind: "agent", id: author.id } : { kind: "human" },
        on,
        document: current.document,
        baseDocument,
        base: serializeDocument(baseDocument),
        session: createSession({
          document: structuredClone(baseDocument),
          // Its own IDs: never one the window's session hands out while the block is staged.
          sessionSuffix: `t${randomBytes(5).toString("hex")}`,
        }),
        patches: [],
        ended: null,
        calls: 0,
        timer: null,
        committing: false,
      };
      open.set(id, transaction);
      touch(transaction);
      return { ok: true, transactionId: id };
    },
    async view(id, author) {
      const found = await find(id, author);
      if (!found.ok) return found;
      const { transaction } = found;
      // Ended between `find` and here: a rollback that ran meanwhile.
      if (transaction.ended !== null) return endedFailure(id, transaction.ended);
      // A write accepted now would not be in the block being applied.
      if (transaction.committing) return committingFailure();
      transaction.calls++;
      touch(transaction);
      let done = false;
      return {
        ok: true,
        view: {
          host: stagedHost(transaction),
          document: transaction.on,
          done() {
            if (done) return;
            done = true;
            transaction.calls--;
            if (transaction.ended === null) touch(transaction);
          },
        },
      };
    },
    async diff(id, author) {
      const found = await find(id, author);
      if (!found.ok) return found;
      touch(found.transaction);
      return {
        ok: true,
        diff: diffDocuments(found.transaction.baseDocument, found.transaction.session.document),
      };
    },
    async commit(id, author, forComment, allowed, witness) {
      const known = ended.get(id);
      if (known !== undefined && known.ending === "committed" && known.author === nameOf(author)) {
        const { diff, path } = known;
        return { ok: true, alreadyCommitted: true, diff: diff ?? EMPTY_DIFF, path };
      }
      const found = await find(id, author);
      if (!found.ok) return found;
      const { transaction } = found;
      // Ended between `find` and here: a rollback accepted meanwhile must not see its block land.
      if (transaction.ended !== null) return endedFailure(id, transaction.ended);
      if (transaction.committing || transaction.calls > 0) {
        return {
          ok: false,
          kind: "host",
          reason: "busy",
          message:
            "Another call on this transaction is still running: nothing was committed. Call " +
            "again once it answered.",
        };
      }
      transaction.committing = true;
      try {
        touch(transaction);
        const diff = diffDocuments(transaction.baseDocument, transaction.session.document);
        // An empty block too: it is refused if the document changed since `begin`.
        const { host } = transaction.on;
        const staged = { transactionId: id, writes: transaction.patches.length };
        const watched = witness && {
          read: witness.read,
          changed: (revision: number) => witness.changed(revision, staged),
        };
        const bound = host.during?.(allowed ?? (() => true), watched) ?? host;
        const applied = await bound.applyBlock(
          transaction.author,
          transaction.base,
          // Copies: the staged session keeps its own.
          structuredClone(transaction.patches),
          {
            document: transaction.document,
            transactionId: id,
            ...(forComment === undefined ? {} : { forComment }),
          },
        );
        if (applied.ok) {
          // It landed: committed, even if the app began quitting or the document went meanwhile.
          end(transaction, "committed", diff, true);
          return { ok: true, alreadyCommitted: false, diff, path: transaction.on.path };
        }
        if (transaction.ended !== null) return endedFailure(id, transaction.ended);
        switch (applied.reason) {
          case "document-changed":
            // A close may still fail: the transaction is ended only when the document really goes
            // (`documentGone`).
            return {
              ok: false,
              kind: "host",
              reason: "document-changed",
              message:
                "The document was being closed while the commit ran: nothing was committed. Call " +
                "again: the transaction stays open unless its document went.",
            };
          case "changed":
            return await changedSinceBegin(transaction);
          case "unknown-comment":
            return {
              ok: false,
              kind: "transaction",
              reason: "unknown-comment",
              message:
                `\`${forComment}\` is not a comment of the document: nothing was committed. The ` +
                "transaction stays open: commit again with the comment's ID, or without.",
            };
          case "invalid-block":
            return {
              ok: false,
              kind: "transaction",
              reason: "invalid-block",
              message: applied.message,
            };
          default:
            return { ok: false, kind: "host", reason: applied.reason, message: applied.message };
        }
      } finally {
        transaction.committing = false;
      }
    },
    begunOn(id, author) {
      const transaction = open.get(id);
      if (transaction === undefined || nameOf(transaction.author) !== nameOf(author)) return null;
      return transaction.on;
    },
    committedTo(id, author) {
      const known = ended.get(id);
      return known?.ending === "committed" && known.author === nameOf(author) ? known.path : null;
    },
    async rollback(id, author, on) {
      if (id === undefined) {
        const [mine, ...others] = openBy(author).filter(
          (transaction) => on === undefined || transaction.on.host === on.host,
        );
        if (mine !== undefined && others.length > 0) {
          const files = [mine, ...others].flatMap(({ on: { path } }) => path ?? []);
          return {
            ok: false,
            kind: "transaction",
            reason: "several-transactions",
            message:
              "Transactions are open under your name on several documents: nothing was " +
              `rolled back. Pass \`transactionId\`, or \`file\`, one of: ${files.join(", ")}.`,
            files,
          };
        }
        if (mine === undefined) {
          return {
            ok: false,
            kind: "transaction",
            reason: "no-transaction",
            message: "No transaction is open under your name: nothing to roll back.",
          };
        }
        if (mine.committing) return committingFailure();
        end(mine, "rolled-back-by-name", null);
        return { ok: true, transactionId: mine.id, on: mine.on };
      }
      const transaction = open.get(id);
      if (transaction === undefined || nameOf(transaction.author) !== nameOf(author)) {
        const known = ended.get(id);
        if (known !== undefined && known.author === nameOf(author)) {
          // Rolled back already (a lost reply): done. Any other ending is said.
          if (known.ending === "rolled-back") return { ok: true, transactionId: id, on: null };
          return endedFailure(id, known.ending);
        }
        return {
          ok: false,
          kind: "transaction",
          reason: "unknown-transaction",
          message: `No transaction \`${id}\` was begun by you.${unknownNote}`,
        };
      }
      // A block being applied may land: the commit's answer says whether it did.
      if (transaction.committing) return committingFailure();
      // Nothing to wait for: the document never had the block.
      end(transaction, "rolled-back", null);
      return { ok: true, transactionId: id, on: transaction.on };
    },
    isOpenFor: (author, host) => openOn(author, host) !== undefined,
    documentGone(token) {
      gone.add(token);
      for (const transaction of open.values()) {
        if (transaction.document === token) end(transaction, "document-closed", null);
      }
    },
    endAll(ending) {
      closedWith = ending;
      for (const transaction of open.values()) end(transaction, ending, null);
    },
    assetReferences() {
      const references = new Set<string>();
      for (const transaction of open.values()) {
        for (const src of listAssetReferences(transaction.session.document)) references.add(src);
      }
      return [...references].toSorted();
    },
    get openCount() {
      return open.size;
    },
  };
}

/** The refusal of a call on a transaction that is being committed. */
function committingFailure(): HostCallFailure {
  return {
    ok: false,
    kind: "host",
    reason: "busy",
    message:
      "This transaction is being committed: nothing was done. Call again once the commit " +
      "answered.",
  };
}

function nameOf(author: Author): string {
  return author.kind === "agent" ? author.id : "human";
}

function endedFailure(id: string, ending: TransactionEnding): TransactionFailure {
  return {
    ok: false,
    kind: "transaction",
    reason: "transaction-ended",
    message: `Transaction \`${id}\` ${ENDING_TEXT[ending]}. Begin a new one to stage more writes.`,
    ended: ending,
  };
}

const DOCUMENT_CHANGED = "The document was closed while this call ran: nothing was changed.";

const ENDING_TEXT: Readonly<Record<TransactionEnding, string>> = {
  committed: "was committed",
  "rolled-back": "was rolled back",
  "rolled-back-by-name": "was rolled back by a rollback_transaction without an ID, under your name",
  "timed-out": `ended after ${TRANSACTION_IDLE_MS / 60_000} minutes without a call naming it, and was rolled back`,
  "document-closed": "ended because its document was closed",
  "app-quitting": "ended because the app quit",
};

const EMPTY_DIFF: DocumentDiff = {
  nodes: { added: [], removed: [], moved: [], changed: [] },
  pages: { added: [], removed: [], changed: [] },
  modes: null,
  tokens: { added: [], removed: [], changed: [] },
  comments: { added: [], removed: [], changed: [] },
  notes: null,
};
