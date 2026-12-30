import type { Timers } from "./claims.ts";
import type { CommentId } from "./comments.ts";
import type { Document, NodeId } from "./document.ts";
import type { Edit } from "./edit.ts";
import { openDocument } from "./file.ts";
import { applyPatches } from "./patch.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import {
  isOutputOf,
  MAX_SELECTED,
  MAX_SYNC_MESSAGE_LENGTH,
  parseSyncServerMessage,
  parseSyncSnapshot,
  snapshotPath,
  SYNC_BEAT_MS,
  SYNC_PROTOCOLS,
  type SyncChange,
  type SyncClientMessage,
  type SyncEditor,
  type SyncFeature,
  type SyncFocus,
  type SyncOperation,
  type SyncOutcome,
  type SyncOutcomeFailure,
  type SyncRefusalReason,
  type SyncScope,
  type SyncServerMessage,
  type SyncState,
  type SyncViewer,
} from "./sync-protocol.ts";

/**
 * A view's side of `sync-protocol.ts`: it keeps a copy of a document that lives on a host, change
 * by change, through cut links and restarts of the host. The same one in Electron, in a browser and
 * in tests: the network comes from outside (`SyncTransport`).
 */

/** The first wait before the link is made again, doubled at each failure up to the longest. */
const RETRY_MS = 250;
const MAX_RETRY_MS = 10_000;
/** With nothing heard for so long, the link is dead whatever the socket says. */
const SILENCE_MS = SYNC_BEAT_MS * 2.5;
/** How long a change that is missing may still come before it is asked for again. */
const GAP_MS = 2_000;
const SNAPSHOT_TIMEOUT_MS = 60_000;
/** The beats of the host an operation may stay without an answer: past them, it is asked again. */
const UNANSWERED_BEATS = 2;

export type SyncSocket = {
  send(text: string): void;
  close(): void;
  /** The bytes given to `send` that have not left yet, for a socket that knows (`bufferedAmount`). */
  unsent?(): number;
};
/** What a socket tells. Nothing before `open` returned. */
export type SyncSocketEvents = {
  opened(): void;
  received(text: string): void;
  /** The link is gone, or never was. */
  closed(): void;
};

/** The network, given by who runs the client. The addresses are those of `sync-protocol.ts`. */
export type SyncTransport = {
  /** Opens a socket at `SYNC_SOCKET_PATH`. */
  open(events: SyncSocketEvents): SyncSocket;
  /** The answer to a GET of `path`. Rejects when there is none. */
  get(path: string): Promise<{ status: number; body: string }>;
};

/**
 * `connecting`: with no link, or reading the document: what is shown is the last known. `stuck`: where
 * the last try stopped, once one did: no link to the host, or one, and no text through it. `linked`: the
 * host answers on this try, and the document as it is now is on its way. `reread`: the
 * link holds, and the file was only read again on the host. `live`: every
 * change comes as it is made. `closed`: the document was closed on the host, or the client was.
 * `failed`: the host refused for good, or what it says makes no sense: trying again is useless.
 */
export type SyncStatus =
  | { state: "connecting"; stuck?: "link" | "text"; linked?: true; reread?: true }
  | { state: "live" }
  | { state: "closed" }
  | { state: "failed"; reason: SyncRefusalReason; message: string };

/** An operation that holds what the person made: not a step in the history. */
export type SyncWork = Exclude<SyncOperation, { kind: SyncStep }>;
export type SyncStep = "undo" | "redo" | "undo-comment";

/**
 * A command or an edit the document did not take, kept until who made it decides. Never sent again
 * by itself. With the reason `uncertain`, the document may have it all the same.
 */
export type SyncDraft = { n: number; operation: SyncWork; refusal: SyncOutcomeFailure };

export type SyncClient = {
  readonly status: SyncStatus;
  /**
   * The last confirmed document: `null` before the first. Changed in place by each change, and
   * another object after `reset`. Only read it.
   */
  readonly document: Document | null;
  /** The last change it holds. */
  readonly revision: number;
  /**
   * It is live, and `document` holds every change the host is known to have made: just after a cut,
   * those missed are still to come.
   */
  readonly current: boolean;
  /** What a resource is asked for with (`imagePath`); `null` before the first connection. */
  readonly scope: SyncScope | null;
  /** The features the host granted last. */
  readonly features: readonly SyncFeature[];
  /** How many operations have no answer yet. */
  readonly pending: number;
  readonly drafts: readonly SyncDraft[];
  /** Who edits the document, as the host said last: `nobody` before it did. */
  readonly editor: SyncEditor;
  /** What the host knows of it beside its text: `null` before it said, or with no `state`. */
  readonly state: SyncState | null;
  /**
   * Asks the host for a command, once whatever happens to the link: made while there is none, over
   * the document shown, it is sent at the next. The answer comes once `document` holds the change.
   */
  execute(name: string, input: unknown): Promise<SyncOutcome>;
  /** The number of an edit that begins (`edit`): nothing asked later has it. */
  begin(): number;
  /** Asks the host for edit `n`, which the view shows already, once as well. */
  edit(n: number, edit: Edit): Promise<SyncOutcome>;
  /** `n`: from `begin`, for who has to know it before the answer. */
  undo(n?: number): Promise<SyncOutcome>;
  redo(n?: number): Promise<SyncOutcome>;
  /** Undoes what agents changed for a comment, with `state`. */
  undoComment(commentId: CommentId, n?: number): Promise<SyncOutcome>;
  /** The gesture of edit `n` goes on, or was cancelled. Lost when there is no link. */
  reserve(n: number): void;
  release(n: number): void;
  /** Makes this view the document's editor: at the next link, when there is none. */
  takeOver(): void;
  /**
   * Makes the link again now, whatever the one there is seems to be: the machine slept, or has a
   * network again. What was sent is asked again, and made once. Ends a `pause`.
   */
  retry(): void;
  /** Leaves the link until `retry`: the host lets nobody in for now, and asking again is no use. */
  pause(): void;
  /** Keeps `operation`, which was not asked and will not be, as a draft. */
  setAside(n: number, operation: SyncWork, refusal: SyncOutcomeFailure): void;
  /** Forgets a draft. */
  discard(n: number): void;
  /** The person selected these nodes in this view. */
  select(nodeIds: readonly NodeId[]): void;
  /** What the page shows, including when the page itself is hidden. */
  focus(focused: SyncFocus): void;
  /** Leaves. The operations with no answer end: `uncertain` for those that were sent. */
  close(): void;
};

export type SyncClientOptions = {
  transport: SyncTransport;
  timers: Timers;
  /** The document to view: its ID on this host, or its file. */
  document: { id: string } | { path: string };
  /** Those to ask for: none to only follow the document. */
  features?: readonly SyncFeature[];
  /** Whether the person looks at the view from the start. Defaults to true. */
  focused?: boolean;
  /** Whether to edit the document if no other view does, with `write`. Defaults to true. */
  editing?: boolean;
  onStatus?(status: SyncStatus): void;
  /** `document` is another object: on the first connection, and when the changes missed are gone. */
  onReset?(document: Document): void;
  /** `document` holds `change`. */
  onChange?(change: SyncChange): void;
  onPresence?(views: readonly SyncViewer[]): void;
  onDraft?(draft: SyncDraft): void;
  onEditor?(who: SyncEditor): void;
  onState?(state: SyncState): void;
  /**
   * Operation `n` has its answer, as the promise it was asked with is about to give: before anything
   * else is told. One accepted is told by `onChange` first, when it changed something.
   */
  onAnswer?(n: number, outcome: SyncOutcome): void;
};

type Pending = {
  n: number;
  operation: SyncOperation;
  /** The opening it was made on. */
  scope: SyncScope;
  /** The message, the same each time it is sent. */
  text: string;
  sent: boolean;
  /** The beats that came since it was sent on this link. */
  beats: number;
  /** The answer, while the change it names has not come. */
  answer: SyncOutcome | null;
  resolve(outcome: SyncOutcome): void;
};

export function createSyncClient(options: SyncClientOptions): SyncClient {
  const { transport, timers } = options;
  const wanted = {
    id: "id" in options.document ? options.document.id : null,
    path: "path" in options.document ? options.document.path : null,
  };
  let status: SyncStatus = { state: "connecting" };
  let document: Document | null = null;
  /** The last change `document` holds. */
  let seen = 0;
  let scope: SyncScope | null = null;
  /** The opening `document` is of. `scope` is ahead of it while the text of another is read. */
  let shown: SyncScope | null = null;
  /** The changes the host sends follow on `document`: false while its text has to be read. */
  let whole = false;
  let features: readonly SyncFeature[] = [];
  let selected: readonly NodeId[] = [];
  let focused: SyncFocus = options.focused ?? true;
  /** The greeting stays boolean until the host grants `visibility`. */
  let helloFocused = focused;

  /** The link of now. `welcomed`: the host answered, and messages may be sent. */
  let link: { socket: SyncSocket | null; welcomed: boolean } | null = null;
  let failures = 0;
  let paused = false;
  let retry: unknown = null;
  let silence: unknown = null;
  let gap: unknown = null;
  /** The changes that came before one they follow, or before the text. */
  const early = new Map<number, SyncChange>();
  /** The last change the host is known to have made. */
  let latest = 0;

  let lastOperation = 0;
  /** In the order they were made. */
  let pending: Pending[] = [];
  let drafts: SyncDraft[] = [];
  /** `null` until the host said. */
  let editor: SyncEditor | null = null;
  let state: SyncState | null = null;
  /** The person asked for this view to edit, and the host has not said that it does. */
  let taking = false;

  const over = () => status.state === "closed" || status.state === "failed";

  function become(next: SyncStatus): void {
    const isSame =
      isConnecting(status) && isConnecting(next)
        ? status.stuck === next.stuck && status.linked === next.linked
        : status.state === next.state;
    if (isSame) return;
    status = next;
    options.onStatus?.(next);
  }

  function stopTimer(timer: unknown): null {
    if (timer !== null) timers.clearTimeout(timer);
    return null;
  }

  // The link.

  function connect(): void {
    retry = null;
    const own: NonNullable<typeof link> = { socket: null, welcomed: false };
    link = own;
    const current = () => link === own;
    own.socket = transport.open({
      opened() {
        if (current()) send(own, hello());
      },
      received(text) {
        if (current()) receive(own, text);
      },
      closed() {
        if (current()) relink();
      },
    });
    heard();
  }

  function hello(): SyncClientMessage {
    helloFocused = focused === true;
    return {
      type: "hello",
      protocols: SYNC_PROTOCOLS,
      schema: SCHEMA_VERSION,
      features: options.features ?? [],
      environment: scope?.environment ?? null,
      document: { id: scope?.document ?? wanted.id, path: wanted.path },
      resume:
        scope === null
          ? null
          : {
              view: scope.view,
              generation: scope.generation,
              revision: follows() ? seen : null,
            },
      focused: helloFocused,
      editing: editor === null ? (options.editing ?? true) : editor === "self",
    };
  }

  function send(own: typeof link, message: SyncClientMessage): void {
    own?.socket?.send(JSON.stringify(message));
  }

  /** Something came: the link is alive. */
  function heard(): void {
    silence = stopTimer(silence);
    silence = timers.setTimeout(() => relink(), SILENCE_MS);
  }

  function unlink(): void {
    const left = link;
    link = null;
    silence = stopTimer(silence);
    gap = stopTimer(gap);
    retry = stopTimer(retry);
    early.clear();
    left?.socket?.close();
  }

  /** Ends the link and makes another, later at each failure in a row. `stuck`: what failed. */
  function relink(stuck: "link" | "text" = "link"): void {
    unlink();
    if (over()) return;
    become({ state: "connecting", stuck });
    // Who was told may have left, or asked for one now.
    if (over() || paused || link !== null || retry !== null) return;
    retry = timers.setTimeout(connect, Math.min(RETRY_MS * 2 ** failures, MAX_RETRY_MS));
    failures = Math.min(failures + 1, 10);
  }

  function end(last: Extract<SyncStatus, { state: "closed" | "failed" }>): void {
    if (over()) return;
    status = last;
    unlink();
    const message = "The document was left before this was sent.";
    for (const each of pending) giveUp(each, { reason: "unavailable", message });
    options.onStatus?.(last);
  }

  // The document.

  function receive(own: NonNullable<typeof link>, text: string): void {
    heard();
    const message = parseSyncServerMessage(readJson(text));
    if (!message.ok) {
      end({ state: "failed", reason: "invalid-message", message: message.message });
      return;
    }
    handle(own, message.value);
  }

  function handle(own: NonNullable<typeof link>, message: SyncServerMessage): void {
    // Nothing else is about this view before its host said which one it is.
    if (!own.welcomed && message.type !== "welcome" && message.type !== "refused") return;
    switch (message.type) {
      case "welcome":
        if (!own.welcomed) welcome(own, message);
        return;
      case "refused":
        // It was reached: only the document is not to be had, for now.
        if (message.reason === "unavailable") relink("text");
        else end({ state: "failed", reason: message.reason, message: message.message });
        return;
      case "closed":
        end({ state: "closed" });
        return;
      case "reopened":
        // Told twice, or late.
        if (scope === null || message.generation <= scope.generation) return;
        scope = { ...scope, generation: message.generation };
        load(own, message.revision);
        return;
      case "change":
        if (missedReopening(message.generation)) return relink();
        if (message.generation !== scope?.generation) return;
        latest = Math.max(latest, message.change.revision);
        if (message.change.revision > seen || !follows()) {
          early.set(message.change.revision, message.change);
        }
        advance();
        return;
      case "beat": {
        // Asked first: the answer to this very `beat` waits there too, for an instant.
        const unsent = own.socket?.unsent?.() ?? 0;
        send(own, { type: "beat" });
        // Lost, or slow: a new link asks again, and the host answers without doing it twice.
        // One still on its way out is neither: a long one takes minutes on a slow network.
        if (unsent === 0) {
          for (const each of pending) if (each.answer === null && each.sent) each.beats++;
        }
        if (pending.some(({ answer, beats }) => answer === null && beats > UNANSWERED_BEATS)) {
          return relink();
        }
        if (missedReopening(message.generation)) return relink();
        if (message.generation !== scope?.generation) return;
        latest = Math.max(latest, message.revision);
        advance();
        return;
      }
      case "presence":
        // Told of a new opening by another view that follows it already, before this one is.
        if (message.generation === scope?.generation) options.onPresence?.(message.views);
        return;
      case "editor":
        editor = message.who;
        if (editor === "self") taking = false;
        options.onEditor?.(editor);
        return;
      case "state":
        // Not while `document` lags behind an opening it does not name.
        if (message.generation !== scope?.generation) return;
        ({ state } = message);
        // Renamed: a host that started again since knows it by its path of now alone.
        if (wanted.path !== null) wanted.path = state.path;
        options.onState?.(state);
        return;
      case "result":
        answered(message.n, message.outcome);
        return;
    }
  }

  /** The host follows a later opening, and what said so is lost: `reopened` comes before the rest. */
  const missedReopening = (generation: number) => scope !== null && generation > scope.generation;

  const follows = () => whole && shown !== null && scope !== null && sameOpening(shown, scope);

  function welcome(
    own: NonNullable<typeof link>,
    message: Extract<SyncServerMessage, { type: "welcome" }>,
  ): void {
    const { environment, document: id, generation, view, revision, resumed } = message;
    const before = scope;
    scope = { environment, document: id, generation, view };
    wanted.path = message.path;
    features = message.features;
    // Readers receive no editor updates. Forget the previous grant on a resumed view.
    if (!features.includes("write")) {
      taking = false;
      const previous = editor;
      editor = null;
      if (previous !== null && previous !== "nobody") options.onEditor?.("nobody");
    }
    if (!features.includes("state")) state = null;
    latest = 0;
    resend(own, before);
    if (link !== own) return;
    if (focused !== helloFocused) tellFocus();
    if (taking) send(own, { type: "take-over" });
    if (resumed && follows()) {
      latest = revision;
      live(own);
      advance();
    } else load(own, revision);
  }

  /** Reads the whole document, at `revision` or later: the changes after it come meanwhile. */
  function load(own: NonNullable<typeof link>, revision: number): void {
    if (scope === null) return;
    const asked = scope;
    whole = false;
    early.clear();
    gap = stopTimer(gap);
    latest = revision;
    // Still where the last try stopped, until the text is there.
    if (status.state !== "connecting") become({ state: "connecting", reread: true });
    else if (status.stuck !== "text") become({ state: "connecting", linked: true });
    const timer = timers.setTimeout(() => {
      if (link === own && scope === asked) relink("text");
    }, SNAPSHOT_TIMEOUT_MS);
    const read = async () => {
      const answer = await transport.get(snapshotPath(asked)).catch(() => null);
      timers.clearTimeout(timer);
      // Another link, or another opening, reads its own.
      if (link !== own || scope !== asked) return;
      const snapshot = answer?.status === 200 ? parseSyncSnapshot(readJson(answer.body)) : null;
      // Refused as the document moved on, or no answer: asked again from the start.
      if (snapshot === null) return relink("text");
      if (!snapshot.ok || !sameOpening({ ...snapshot.value, view: asked.view }, asked)) {
        return relink("text");
      }
      const opened = openDocument(snapshot.value.text);
      if (!opened.ok) {
        const reason = "invalid-message";
        return end({ state: "failed", reason, message: `The host's document: ${opened.message}` });
      }
      ({ document } = opened);
      shown = asked;
      whole = true;
      seen = snapshot.value.revision;
      latest = Math.max(latest, seen);
      options.onReset?.(document);
      if (link !== own) return;
      live(own);
      advance();
    };
    void read();
  }

  /** The document of now is shown: the view says what the person has in it. */
  function live(own: NonNullable<typeof link>): void {
    failures = 0;
    become({ state: "live" });
    if (link !== own) return;
    tellSelection();
  }

  /** Applies what has come and follows; asks again for what is missing, when it does not come. */
  function advance(): void {
    if (!follows() || document === null) return;
    const own = link;
    for (const revision of early.keys()) if (revision <= seen) early.delete(revision);
    for (;;) {
      const change = early.get(seen + 1);
      if (change === undefined) break;
      early.delete(change.revision);
      if (!applyPatches(document, change.patches).ok) {
        // The copy is not what the host has: only a new one will do.
        whole = false;
        relink();
        return;
      }
      seen = change.revision;
      options.onChange?.(change);
      if (link !== own || !follows()) return;
    }
    settleAnswered();
    if (seen >= latest) gap = stopTimer(gap);
    else gap ??= timers.setTimeout(() => relink(), GAP_MS);
  }

  // The operations.

  function ask(operation: SyncOperation, n = ++lastOperation): Promise<SyncOutcome> {
    return new Promise((resolve) => {
      /** Later, as any other answer: who asks has not finished what it asks for. */
      const refuse = (refusal: Omit<SyncOutcomeFailure, "ok">) =>
        void Promise.resolve().then(() =>
          settle({ n, operation, resolve }, { ok: false, ...refusal }),
        );
      if (over() || shown === null || scope === null) {
        const message = "The document is not there: nothing was asked.";
        return refuse({ reason: "unavailable", message });
      }
      if (!features.includes("write")) {
        const message = "This view only follows the document.";
        return refuse({ reason: "not-allowed", message });
      }
      if (operation.kind === "undo-comment" && !features.includes("state")) {
        const message = "This host does not say what was done for a comment.";
        return refuse({ reason: "not-allowed", message });
      }
      if (!sameOpening(shown, scope)) {
        // The text of another opening is being read: what this goes over there was not seen.
        return refuse(READ_AGAIN);
      }
      const text = JSON.stringify({
        type: "operation",
        generation: shown.generation,
        n,
        base: seen,
        operation,
      } satisfies SyncClientMessage);
      if (text.length > MAX_SYNC_MESSAGE_LENGTH) {
        const message = `A change is at most ${MAX_SYNC_MESSAGE_LENGTH} characters.`;
        return refuse({ reason: "too-large", message });
      }
      const asked = {
        n,
        operation,
        scope: shown,
        text,
        sent: false,
        beats: 0,
        answer: null,
        resolve,
      };
      pending.push(asked);
      if (link?.welcomed === true) sendPending(link, asked);
    });
  }

  function sendPending(own: NonNullable<typeof link>, asked: Pending): void {
    asked.sent = true;
    asked.beats = 0;
    own.socket?.send(asked.text);
  }

  /**
   * The host answered `hello`: what has no answer is sent again, unless it cannot be. In the order
   * it was made, and before anything new: a callback may ask more as soon as one is given up.
   */
  function resend(own: NonNullable<typeof link>, before: SyncScope | null): void {
    // The operations of a view it knows are safe to repeat: it tells which it made.
    const known = before !== null && before.view === scope?.view;
    const lost: Pending[] = [];
    for (const each of pending) {
      if (each.answer !== null) continue;
      if (each.sent ? known : scope !== null && sameOpening(each.scope, scope)) {
        sendPending(own, each);
      } else lost.push(each);
    }
    own.welcomed = true;
    for (const each of lost) giveUp(each, READ_AGAIN);
    // The change an answer named is in the text read next, or is gone with the former opening.
    if (scope !== null) settleAnswered();
  }

  /** Ends an operation nobody will answer: only one never sent is known not to be made. */
  function giveUp(each: Pending, unsent: Omit<SyncOutcomeFailure, "ok">): void {
    // A callback may have left the document meanwhile, which gives up everything.
    if (!pending.includes(each)) return;
    if (each.answer !== null) return settle(each, each.answer);
    if (!each.sent) return settle(each, { ok: false, ...unsent });
    settle(each, {
      ok: false,
      reason: "uncertain",
      message:
        "The link was lost before the answer, and the host no longer knows: the change may have " +
        "been made. Look at the document before you make it again.",
    });
  }

  function answered(n: number, outcome: SyncOutcome): void {
    const asked = pending.find((each) => each.n === n);
    // An operation sent twice is answered twice.
    if (asked === undefined || asked.answer !== null) return;
    if (outcome.ok && !isOutputOf(asked.operation, outcome.output)) {
      end({
        state: "failed",
        reason: "invalid-message",
        message: "The output is of another kind.",
      });
      return;
    }
    asked.answer = outcome;
    settleAnswered();
  }

  /** Asks for a step over all the person saw, what has no answer yet included. */
  function step(
    kind: { kind: "undo" | "redo" } | { kind: "undo-comment"; commentId: CommentId },
    n?: number,
  ): Promise<SyncOutcome> {
    return ask({ ...kind, over: pending.findLast(({ answer }) => answer === null)?.n ?? null }, n);
  }

  /** Says something of gesture `n`, to a host that may hear it now. */
  function tellGesture(type: "reserve" | "release", n: number): void {
    if (link?.welcomed !== true || !follows() || shown === null) return;
    if (features.includes("write")) send(link, { type, generation: shown.generation, n });
  }

  /** Gives the answers whose change the document holds, or never will: it is another opening. */
  function settleAnswered(): void {
    for (const each of pending) {
      const { answer } = each;
      // Settled meanwhile, by what a callback did.
      if (answer === null || !pending.includes(each)) continue;
      const awaited =
        answer.ok &&
        answer.revision !== null &&
        scope !== null &&
        sameOpening(each.scope, scope) &&
        !(follows() && seen >= answer.revision);
      if (!awaited) settle(each, answer);
    }
  }

  function settle(each: Pick<Pending, "n" | "operation" | "resolve">, outcome: SyncOutcome): void {
    pending = pending.filter(({ n }) => n !== each.n);
    const { n, operation } = each;
    options.onAnswer?.(n, outcome);
    if (!outcome.ok && (operation.kind === "command" || operation.kind === "edit")) {
      setAside(n, operation, outcome);
    }
    each.resolve(outcome);
  }

  function setAside(n: number, operation: SyncWork, refusal: SyncOutcomeFailure): void {
    const draft = { n, operation, refusal };
    // One may be set aside before what it was made on, which is refused later: as they were made, each
    // can be made again after what it needs.
    const later = drafts.findIndex((each) => each.n > n);
    drafts = drafts.toSpliced(later < 0 ? drafts.length : later, 0, draft);
    options.onDraft?.(draft);
  }

  function tellSelection(): void {
    if (link?.welcomed !== true || shown === null || !features.includes("presence")) return;
    const nodeIds = selected.slice(0, MAX_SELECTED);
    send(link, { type: "selection", generation: shown.generation, nodeIds });
  }

  function tellFocus(): void {
    if (link?.welcomed !== true || !features.includes("presence")) return;
    send(link, {
      type: "focus",
      focused: features.includes("visibility") ? focused : focused === true,
    });
  }

  connect();
  return {
    get status() {
      return status;
    },
    get document() {
      return document;
    },
    get revision() {
      return seen;
    },
    get current() {
      return status.state === "live" && follows() && seen >= latest;
    },
    get scope() {
      return scope;
    },
    get features() {
      return features;
    },
    get pending() {
      return pending.length;
    },
    get drafts() {
      return drafts;
    },
    get editor() {
      return editor ?? "nobody";
    },
    get state() {
      return state;
    },
    // A copy: what is asked must not change with the caller's object while it waits.
    execute: (name, input) => ask({ kind: "command", name, input: copyOfInput(input) }),
    begin: () => ++lastOperation,
    edit: (n, edit) => ask({ kind: "edit", ...edit }, n),
    undo: (n) => step({ kind: "undo" }, n),
    redo: (n) => step({ kind: "redo" }, n),
    undoComment: (commentId, n) => step({ kind: "undo-comment", commentId }, n),
    reserve: (n) => tellGesture("reserve", n),
    release: (n) => tellGesture("release", n),
    takeOver() {
      if (over()) return;
      taking = true;
      if (link?.welcomed === true) send(link, { type: "take-over" });
    },
    retry() {
      if (over()) return;
      paused = false;
      failures = 0;
      unlink();
      if (status.state !== "connecting") become({ state: "connecting" });
      if (!over() && link === null) connect();
    },
    pause() {
      if (over()) return;
      paused = true;
      relink();
    },
    setAside,
    discard(n) {
      drafts = drafts.filter((draft) => draft.n !== n);
    },
    select(nodeIds) {
      selected = [...nodeIds];
      tellSelection();
    },
    focus(next) {
      focused = next;
      tellFocus();
    },
    close: () => end({ state: "closed" }),
  };
}

/** Why what was made on a former opening of the file is not sent. */
const READ_AGAIN = {
  reason: "expired-generation",
  message: "The file was read again since this was made.",
} as const;

const isConnecting = (status: SyncStatus) => status.state === "connecting";

const sameOpening = (a: SyncScope, b: SyncScope) =>
  a.environment === b.environment && a.document === b.document && a.generation === b.generation;

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** As it travels: JSON has no `undefined`. */
export function copyOfInput(input: unknown): unknown {
  return input === undefined ? null : JSON.parse(JSON.stringify(input));
}
