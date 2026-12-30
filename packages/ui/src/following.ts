import {
  createSharedDocument,
  EDIT_VIEW_LENGTH,
  type SharedClientOptions,
  type SharedDocument,
  type SyncClient,
  type SyncFocus,
  type SyncState,
  type Timers,
} from "@opendesign/core";
import { signal } from "@preact/signals";
import type { HumanSession, Renderer } from "./app.ts";
import { type Away, createAway, type WorkAnswer } from "./away-work.ts";
import type { CommentWork } from "./comments.ts";
import type { ViewState } from "./editor.ts";
import type { DraftOverlap, OverlapShown } from "./overlap-words.ts";
import type { FieldDraft, Sharing, SharingActions } from "./sharing.tsx";

/**
 * A document of a server as a page has it (#267, #268), in the app and in a browser alike: followed
 * whether the renderer shows it or not, shown again as it was left, edited while this view is its
 * editor. What a page does around it (tabs, files, where it says things) is the page's.
 */
export type Following = {
  readonly shared: SharedDocument;
  /** The link has been down for longer than `QUIET_LINK_MS`. */
  readonly late: boolean;
  /** The link, for the notice of the page (`link-notice.ts`). */
  readonly link: FollowedLink;
  /** It is no longer followed: it was closed on the server, or refused. */
  readonly over: boolean;
  /** Leaving the page now may lose something: only the server's answer says that it has it. */
  readonly unsent: boolean;
  /** Who edits it, and what of the person's it did not take. */
  readonly sharing: Sharing;
  /** What agents did in it since the person last saw it. */
  readonly away: Away;
  /**
   * Who looks at it now, as the server is told, by each link it has: `hidden` is in front, out of sight. Only
   * what is in sight is seen, and may have been missed before.
   */
  looked(focus: SyncFocus): void;
  readonly actions: Pick<
    SharingActions,
    "edit" | "again" | "discard" | "discardField" | "keep" | "keepTheirs" | "showOverlap"
  >;
  /** Its text came: `show` it. */
  readonly ready: boolean;
  /** Shows it in the renderer, as it was left (`leave`), once it is `ready`. */
  show(): void;
  /** Keeps what the person was looking at: the renderer shows something else next. */
  leave(): void;
  /** Follows it again, once it is over: what was not taken is still the person's. */
  renew(): void;
  close(): void;
};

/**
 * `down`: no server answers. `catching-up`: it does, and what was missed is on its way, or what the person did
 * meanwhile on its way there. `since`: when it stopped being `there`, which is not again before the design is
 * current. `lasts`: that was long enough ago to be worth a word.
 */
export type FollowedLink =
  | { is: "there" }
  | { is: "down" | "catching-up"; since: number; lasts: boolean };

export type FollowingOptions = {
  /** Tells it apart from the others the renderer shows. */
  id: number;
  path: string;
  connect(options: SharedClientOptions): SyncClient;
  timers: Timers;
  now(): number;
  newSuffix(): string;
  renderer(): Renderer;
  /** The renderer shows it. */
  shown(): boolean;
  /** Its text came, or the person may change it, or no longer: `show` it, if the page is about it. */
  onShow(): void;
  /** Reads what agents did in the documents of its server (`readWork`). */
  readWork(): Promise<WorkAnswer>;
  /** What the page says of it changed: the link, who edits it, a draft. */
  onTold(): void;
  /** Its link is back: what failed while it was down may load now. */
  onBack?(): void;
  /** Someone else changed it. */
  onChanged?(): void;
  /** The server answered something the person did, or no longer can. */
  onAnswered?(): void;
  /** What the server says beside the text is new. */
  onState?(state: SyncState): void;
};

/** A link down for so long may have been refused: who signed in is looked at. So may a design slow to open. */
export const QUIET_LINK_MS = 1_000;
/**
 * An interruption shorter than this is not worth a word: a server that starts again, a machine that wakes or
 * another network take a few seconds, and nothing the person does waits for it.
 */
export const BRIEF_OUTAGE_MS = 5_000;

export function followDocument(options: FollowingOptions): Following {
  const { id, timers, now, newSuffix, renderer, shown, onTold } = options;
  /** Its file, where the server said last that it is. */
  let { path } = options;
  /** The person may change what the renderer shows of it, as it was told. */
  let writable = false;
  /** Why its first draft could not be made again. */
  let problem: string | null = null;
  const overlap = signal<OverlapShown | null>(null);
  /** The draft whose layer is there and cannot be shown: hidden, or locked. */
  let unshown: number | null = null;
  let view: ViewState | undefined;
  let fields: FieldDraft[] = [];
  let lastField = 0;
  let late = false;
  let lateTimer: unknown = null;
  /** Its text came once: until then, the person waits to see it. */
  let wasLive = false;
  let behindSince: number | null = null;
  let lasts = false;
  let lastsTimer: unknown = null;

  let focus: SyncFocus = false;
  const away = createAway({
    client: () => shared.client,
    inFront: () => focus === true,
    read: options.readWork,
    timers,
  });

  /**
   * Looks at the first draft against the design as it is now, which any change may have changed. One the
   * design has already leaves nothing to choose, as notes typed twice: it is no draft any more. Not by
   * what the person does just now: the server may refuse it, or they may take it back.
   */
  function compareDraft(): void {
    const { client } = shared;
    let of: DraftOverlap | null = null;
    // Before the changes missed are there, it would be of a design that is not the one there is.
    while (client.current && shared.document !== null) {
      const [draft] = client.drafts;
      const found = draft === undefined ? null : shared.overlap(draft.n);
      if (draft === undefined || found === null) break;
      if (found.state !== "landed") {
        if (found.clashes && found.state === "differs") of = { draft, overlap: found };
        break;
      }
      if (shared.unanswered) {
        const last = overlap.peek();
        if (last?.draft === draft) of = { draft, overlap: last.overlap };
        break;
      }
      client.discard(draft.n);
      problem = null;
    }
    const isShown = of !== null && of.overlap.nodes.length > 0 && of.draft.n !== unshown;
    overlap.value =
      of === null ? null : { ...of, problem, disabled: !shared.editable, isAtLayer: isShown };
  }

  /** The person or someone else changed the design, or a draft came or went. */
  function tellDrafts(): void {
    if (shared.client.drafts.length === 0 && overlap.peek() === null) return;
    compareDraft();
    onTold();
  }

  /** Makes the draft in the design, over what is there or beside it. */
  function keep(n: number, how: "mine" | "both"): void {
    // What is being typed or dragged is done: the draft comes after it.
    if (shown()) renderer().settle();
    const made = shared.again(n, { time: now() }, how);
    problem = made.ok ? null : made.message;
    compareDraft();
    onTold();
  }

  function discard(ns: readonly number[]): void {
    for (const n of ns) shared.client.discard(n);
    problem = null;
    compareDraft();
    onTold();
  }

  /** Counts the time from which the link is down. */
  function waitForLink(): void {
    if (behindSince === null) {
      behindSince = now();
      const wait = wasLive ? BRIEF_OUTAGE_MS : QUIET_LINK_MS;
      lastsTimer = timers.setTimeout(() => {
        lastsTimer = null;
        lasts = true;
        onTold();
      }, wait);
    }
    if (lateTimer !== null || late) return;
    lateTimer = timers.setTimeout(() => {
      lateTimer = null;
      late = true;
      onTold();
    }, QUIET_LINK_MS);
  }

  function linkIsKnown(): void {
    if (lateTimer !== null) timers.clearTimeout(lateTimer);
    lateTimer = null;
    late = false;
  }

  /** The design is as it is on the server, which has all the person did, or it is followed no more. */
  function lookIfCurrent(): void {
    if (behindSince === null || !(isOver() || isCurrent())) return;
    if (lastsTimer !== null) timers.clearTimeout(lastsTimer);
    lastsTimer = behindSince = null;
    const wasTold = lasts;
    lasts = false;
    if (wasTold) onTold();
  }
  const isCurrent = () => shared.client.current && shared.client.pending === 0;

  function follow(): SharedDocument {
    waitForLink();
    /** It was live once: what failed since then may load now. */
    let known = false;
    /** Not of a link that was replaced. */
    const current = () => shared === own;
    const own = createSharedDocument({
      connect: options.connect,
      idSuffix: newSuffix(),
      document: { path },
      features: ["write", "presence", "state", "visibility"],
      focused: false,
      onStatus({ state }) {
        if (!current()) return;
        if (state === "connecting") waitForLink();
        else linkIsKnown();
        if (state === "live") {
          wasLive = true;
          // The server gives nothing of a document to a view whose link is down.
          if (known && shown()) {
            renderer().reloadImages();
            renderer().reloadFonts();
            options.onBack?.();
          }
          known = true;
        }
        lookIfCurrent();
        compareDraft();
        roleChanged();
        away.look();
        if (state !== "live") options.onAnswered?.();
      },
      onChange(change) {
        if (!current()) return;
        away.changed(change);
        away.look();
        lookIfCurrent();
        tellDrafts();
      },
      onReset() {
        if (current()) away.reset();
        if (current()) tellDrafts();
        options.onShow();
      },
      onShown(patches) {
        if (!shown()) return;
        renderer().followed(patches);
        options.onChanged?.();
      },
      onStopped() {
        if (shown()) renderer().stopped();
      },
      onAnswered() {
        // What the design has by the person's own change is only certain now.
        if (current()) {
          lookIfCurrent();
          tellDrafts();
        }
        options.onAnswered?.();
      },
      onEditor() {
        if (!current()) return;
        compareDraft();
        roleChanged();
      },
      onDraft() {
        if (current()) compareDraft();
        onTold();
      },
      onState(state) {
        if (current()) ({ path } = state);
        if (shown()) renderer().stateChanged();
        options.onState?.(state);
      },
      onStepRefused(kind, { message }) {
        if (!shown()) return;
        renderer().say({
          title: `Nothing was ${kind === "undo" ? "undone" : "redone"}`,
          lines: [message],
        });
      },
    });
    return own;
  }

  /** The person may change it, or no longer: it is shown again for that. */
  function roleChanged(): void {
    if (shown() && writable !== shared.editable) options.onShow();
    onTold();
  }

  const isOver = () =>
    shared.client.status.state === "closed" || shared.client.status.state === "failed";
  let shared = follow();

  return {
    get shared() {
      return shared;
    },
    get late() {
      return late;
    },
    get link(): FollowedLink {
      if (behindSince === null) return { is: "there" };
      const { status } = shared.client;
      const answers =
        status.state === "live" ||
        (status.state === "connecting" && (status.linked === true || status.reread === true));
      return { is: answers ? "catching-up" : "down", since: behindSince, lasts };
    },
    get over() {
      return isOver();
    },
    get unsent() {
      return (
        shared.unanswered ||
        shared.client.drafts.length > 0 ||
        fields.length > 0 ||
        (shown() && writable && renderer().pendingFields().length > 0)
      );
    },
    get sharing() {
      const { drafts, editor, features } = shared.client;
      const mayEdit = features.includes("write") && !isOver();
      const compared = overlap.peek();
      return {
        // Before the first answer, nobody is known to edit it.
        editor: !mayEdit || shared.document === null || editor === "self" ? null : editor,
        drafts,
        fields,
        live: shared.client.status.state === "live",
        problem: drafts.length === 0 ? null : problem,
        overlap:
          compared === null || shared.document === null
            ? null
            : { ...compared, doc: shared.document },
      };
    },
    actions: {
      edit: () => shared.client.takeOver(),
      again: (n) => keep(n, "mine"),
      keep,
      keepTheirs: (n) => discard([n]),
      showOverlap() {
        const of = overlap.peek();
        if (of === null || !shown() || renderer().showOverlap() !== "hidden") return;
        unshown = of.draft.n;
        compareDraft();
        onTold();
      },
      discardField(fieldId) {
        fields = fields.filter((field) => field.id !== fieldId);
        onTold();
      },
      discard,
    },
    away,
    looked(next) {
      focus = next;
      shared.client.focus(focus);
      away.look();
    },
    get ready() {
      return shared.document !== null && shared.client.scope !== null;
    },
    show() {
      writable = shared.editable;
      renderer().follow({
        generation: id,
        session: sessionOf(shared, tellDrafts),
        view,
        away,
        overlap: { shown: overlap, keep, keepTheirs: (n) => discard([n]) },
      });
      shared.client.select(renderer().viewState()?.selection ?? []);
    },
    leave() {
      view = renderer().viewState();
      if (!writable) return;
      // A takeover or a fresh snapshot can replace the panels without a blur. The old
      // command target may no longer exist, so keep the input locally for the person.
      const pending = renderer().pendingFields();
      if (pending.length === 0) return;
      const target = fieldTarget(view, shared.document);
      for (const field of pending) {
        fields.push({ target, ...field, id: ++lastField });
      }
    },
    renew() {
      const kept = shared.handOver();
      shared = follow();
      shared.takeOn(kept);
      shared.client.focus(focus);
    },
    close() {
      linkIsKnown();
      if (lastsTimer !== null) timers.clearTimeout(lastsTimer);
      shared.client.close();
    },
  };
}

function fieldTarget(view: ViewState | undefined, document: SharedDocument["document"]): string {
  if (view === undefined) return "";
  const { selection, page } = view;
  if (selection.length > 1) return `${selection.length} layers`;
  const [node] = selection;
  if (node !== undefined) return document?.nodes[node]?.name ?? node;
  return page === null ? "" : (document?.pages[page]?.name ?? page);
}

/** The document of a view as the renderer edits it. */
function sessionOf(shared: SharedDocument, changed: () => void): HumanSession {
  const { client } = shared;
  /** The person's own change may be to what a draft is about. */
  const told = <T>(result: T): T => {
    if (shared.gesture === null) changed();
    return result;
  };
  return {
    beginGesture: shared.beginGesture,
    renewGesture: shared.renewGesture,
    commitGesture: () => told(shared.commitGesture()),
    cancelGesture: () => told(shared.cancelGesture()),
    execute: (name, input, meta) => told(shared.execute(name, input, meta)),
    undo: shared.undo,
    redo: shared.redo,
    get document() {
      if (shared.document === null) throw new Error("The document is not there yet.");
      return shared.document;
    },
    get writable() {
      return shared.editable;
    },
    get gesture() {
      return shared.gesture;
    },
    get canUndo() {
      return shared.canUndo;
    },
    get canRedo() {
      return shared.canRedo;
    },
    working: () => client.state?.working ?? [],
    claimedBy: (comment) =>
      client.state?.claims.find(({ commentId }) => commentId === comment)?.agent,
    commentWork(comment): CommentWork {
      const { state } = client;
      const nothing = { entries: 0, olderDropped: false };
      // A server that tells nothing, and one that has not heard of the comment yet, know nothing.
      if (state === null) return { ...nothing, beforeOpen: false };
      return (
        state.comments.find((one) => one.id === comment) ?? {
          ...nothing,
          beforeOpen: !shared.unanswered,
        }
      );
    },
    opening() {
      const { scope } = client;
      if (scope === null) return null;
      const { document, generation } = scope;
      return { document, generation, revision: client.revision, unanswered: shared.unanswered };
    },
    async undoComment(comment) {
      const outcome = await shared.undoComment(comment);
      return outcome.ok ? { ok: true, undone: outcome.revision !== null } : outcome;
    },
  };
}

/** The page is about no document, or about one that is not shared. */
export const NOT_SHARED: Sharing = {
  editor: null,
  overlap: null,
  drafts: [],
  fields: [],
  live: false,
  problem: null,
};

/** What a page says of document `name` that no longer follows the server's, or that is not saved. */
export function trouble({ shared }: Following, name: string): string | null {
  const { status, state } = shared.client;
  if (status.state === "failed") {
    const { reason, message } = status;
    if (reason === "access-ended") {
      const then = shared.document === null ? "" : " What shows here is how it was then.";
      return `You no longer have access to ${name}. The owner of the server can give it back.${then}`;
    }
    const what =
      reason === "unsupported-protocol" || reason === "unsupported-schema"
        ? "The server is of another version than this page: reload the page"
        : shared.document === null
          ? `Could not open ${name}`
          : `${name} is no longer followed`;
    return `${what} (${reason}): ${message}`;
  }
  if (status.state === "closed") {
    return `${name} was closed on the server: what shows here is how it was then.`;
  }
  const failure = state?.saveError ?? null;
  if (failure === null) return null;
  return `Could not save ${name}: ${failure}\nIt will be tried again at the next change.`;
}

/** Copies `text`. Refused, it is still there to be selected. */
export function copyText(view: Window, text: string): void {
  void Promise.resolve(view.navigator.clipboard)
    .then((clipboard) => clipboard.writeText(text))
    .catch(() => undefined);
}

export function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(EDIT_VIEW_LENGTH));
  return Array.from(bytes, (byte) => (byte % 36).toString(36)).join("");
}
