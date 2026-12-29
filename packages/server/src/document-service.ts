import type { Document, NodeId, SyncFocus, Timers } from "@opendesign/core";
import { createTransactions, type TransactionOptions, type Transactions } from "@opendesign/mcp";
import { randomUUID } from "node:crypto";
import {
  type PausedDocument,
  type ServedDocument,
  type ServedDocumentOptions,
  serveDocument,
} from "./document.ts";

/** How many documents nobody has open are kept: a view closed by a reload finds its history again. */
export const MAX_CACHED_DOCUMENTS = 8;

/** One view of a document: a tab or a window a person has on it. */
export type DocumentView = {
  readonly id: string;
  /**
   * What it shows: the document's opening of now, another once it was read from its file again.
   * `null` once the view or the document closed.
   */
  readonly document: ServedDocument | null;
  /** Whether the person looks at it. A background view keeps its selection. */
  readonly focused: SyncFocus;
  /** Order in this service, retained when a hidden view reconnects. */
  readonly lastFocus: number;
  focus(focused?: SyncFocus): void;
  /** What the person selected in it: `get_selection` gives that of the view looked at last. */
  select(nodeIds: readonly NodeId[]): void;
  /**
   * Closes the view, not the document: calls, transactions and waits go on. With its last view
   * closed, a document no agent opened or used is only cached.
   */
  close(): void;
};

export type ViewOptions = { focus?: boolean; lastFocus?: number };

/** A document read from its file. `path`: absolute, symbolic links resolved. */
export type LoadedDocument = {
  path: string;
  document: Document;
  /** The file's text as it was read. */
  text: string;
} & Pick<ServedDocumentOptions, "read" | "save" | "drafts">;

/**
 * Every document of one environment: who has it open, which opening is the current one, and the
 * transactions staged on them. The hosts share it: it knows no window, no file system and no
 * network, and a host gives it the documents it read.
 */
export type DocumentService = {
  readonly environmentId: string;
  /** What the MCP tools route calls with: the open documents, and the cached ones apart. */
  readonly documents: {
    list(): readonly ServedDocument[];
    cached(): readonly ServedDocument[];
    active(): ServedDocument | null;
  };
  readonly transactions: Transactions;
  /** The document at `path`, open or cached. */
  at(path: string): ServedDocument | undefined;
  /** The document of that ID, open or cached. */
  find(documentId: string): ServedDocument | undefined;
  /**
   * The document a file at `path` would get in the way of, whether the disk tells names apart by
   * case or not. `here`: it is there. `former`: it was, and a call may still name it so. `under`: a
   * folder would be needed at a path of it.
   */
  taker(path: string): { document: ServedDocument; how: "here" | "former" | "under" } | undefined;
  /**
   * Has the document from now on: only cached, until `open` or a view. Where one is at its path
   * already, it takes that one's place and keeps its document ID and its views; the former opening
   * ends once its running calls have, its transactions and waits with it. `null`, and the former one
   * goes on, when it then has changes that are not on disk: close it first to discard them. One
   * `load` at a time for a path: the caller's to see to.
   */
  load(loaded: LoadedDocument): Promise<ServedDocument | null>;
  /** Counts the document as open until it is closed, with or without a view: an agent opened it. */
  open(document: ServedDocument): void;
  /** `focus` false: the person does not look at it, and it takes no other view's place. */
  view(document: ServedDocument, options?: ViewOptions): DocumentView;
  /**
   * Closes the document, its views too, for everyone: its history and its transactions are gone.
   * False when its last changes cannot be saved: it then stays, unless they are discarded.
   */
  close(document: ServedDocument, options?: { discard: boolean }): Promise<boolean>;
  /**
   * Holds every document as it is, its changes on disk or known not to be (`ServedDocument.pause`).
   * No document is to be loaded meanwhile: the caller's to see to. `only`: that one alone.
   */
  pause(only?: ServedDocument): Promise<PausedDocuments>;
  /**
   * Ends the transactions for good, then closes every document, saved first. Gives those that could
   * not be saved: they stay, until `end` is asked again, to discard them if it must.
   */
  end(options?: { discard: boolean }): Promise<readonly ServedDocument[]>;
};

/** Documents held: one of the two is to be called, once. */
export type PausedDocuments = {
  documents: readonly { path: string; text(): string }[];
  /** Those with changes that could not be saved, and why. */
  unsaved: readonly { document: ServedDocument; message: string }[];
  resume(): void;
  /** Closes them all, what is not on disk lost, their transactions with them. */
  end(): void;
};

export type DocumentServiceOptions = Pick<ServedDocumentOptions, "autosaves" | "keepsPaths"> & {
  /**
   * Names this service among others, for as long as the host can keep it. Defaults to a random one,
   * which lasts as long as the service.
   */
  environmentId?: string;
  savesFirst: boolean;
  /** The agents' work in a document may differ (`ServedDocument.work`), or it was closed. */
  onWork?: (() => void) | undefined;
  /** The disk does not tell names apart by case alone (a Mac's, Windows'). */
  ignoresCase?: boolean;
  /** Defaults to `Date.now`. Tests only. */
  clock?: () => number;
  /** Tests only. */
  timers?: Timers;
  /** Tests only. */
  transactions?: TransactionOptions;
};

type Entry = {
  readonly id: string;
  current: ServedDocument;
  /** An agent opened it or used it. */
  opened: boolean;
  readonly views: Set<DocumentView>;
};

export function createDocumentService(options: DocumentServiceOptions): DocumentService {
  const { environmentId = randomUUID(), savesFirst, clock, timers } = options;
  const transactions = createTransactions({
    ...(clock === undefined ? {} : { clock }),
    ...options.transactions,
  });
  /** In the order they were loaded, but the cached ones: the last one left comes last. */
  let entries: Entry[] = [];
  /** The views, the last one looked at last. */
  let looked: DocumentView[] = [];
  let focusOrder = 0;
  /** Prefer a visible design. Switching away from the browser keeps the chosen tab for MCP. */
  function focusedView(views?: ReadonlySet<DocumentView>): DocumentView | undefined {
    const last = (state: SyncFocus) =>
      looked.findLast((view) => view.focused === state && (views === undefined || views.has(view)));
    return last(true) ?? last("hidden");
  }
  /** What is selected in each. */
  const selections = new WeakMap<DocumentView, readonly NodeId[]>();
  /** Cached documents dropped, whose end nobody waits for yet. */
  const dropping = new Set<Promise<unknown>>();
  let trimming = false;

  const isOpen = ({ opened, views }: Entry) => opened || views.size > 0;
  const entryOf = (document: ServedDocument) => entries.find(({ current }) => current === document);

  function serve(
    entry: Pick<Entry, "id" | "views">,
    loaded: LoadedDocument,
    before?: ServedDocument,
  ) {
    return serveDocument({
      ...loaded,
      identity: { environmentId, documentId: entry.id, generation: (before?.generation ?? 0) + 1 },
      formerPaths: before?.formerPaths ?? [],
      savesFirst,
      autosaves: options.autosaves,
      keepsPaths: options.keepsPaths,
      clock,
      timers,
      reached: () => void Object.assign(entry, { opened: true }),
      rested: trimSoon,
      worked: options.onWork ?? (() => undefined),
      selection() {
        const view = focusedView(entry.views) ?? looked.findLast((each) => entry.views.has(each));
        return view === undefined ? null : (selections.get(view) ?? []);
      },
    });
  }

  function remove(entry: Entry): void {
    entries = entries.filter((other) => other !== entry);
    looked = looked.filter((view) => !entry.views.has(view));
    entry.views.clear();
    transactions.documentGone(entry.current.token);
  }

  const keyOf = (path: string) => (options.ignoresCase === true ? path.toLowerCase() : path);
  const cachedEntries = () => entries.filter((entry) => !isOpen(entry));

  /**
   * Trims once a document has nothing running, as it may have been too busy to go. Not at once: who
   * asked for a document still has to say that it is open.
   */
  function trimSoon(): void {
    if (trimming || cachedEntries().length <= MAX_CACHED_DOCUMENTS) return;
    trimming = true;
    setTimeout(() => {
      trimming = false;
      trim();
    }, 0);
  }

  /** Drops the cached documents there are too many of, the one left first before the others. */
  function trim(): void {
    const cached = cachedEntries();
    let over = cached.length - MAX_CACHED_DOCUMENTS;
    for (const entry of cached) {
      if (over <= 0) return;
      if (!entry.current.settled) continue;
      over--;
      remove(entry);
      const dropped = entry.current.close("discard").finally(() => dropping.delete(dropped));
      dropping.add(dropped);
    }
  }

  const holding = (how: "here" | "former" | "under", is: (each: ServedDocument) => boolean) => {
    const document = entries.find(({ current }) => is(current))?.current;
    return document === undefined ? undefined : { document, how };
  };

  return {
    environmentId,
    transactions,
    documents: {
      list: () => entries.filter(isOpen).map(({ current }) => current),
      cached: () => entries.filter((entry) => !isOpen(entry)).map(({ current }) => current),
      active: () => focusedView()?.document ?? null,
    },
    at: (path) => entries.find(({ current }) => current.isAt(path))?.current,
    find: (documentId) => entries.find(({ id }) => id === documentId)?.current,
    taker(path) {
      const target = keyOf(path);
      return (
        holding("here", (each) => each.isAt(path) || keyOf(each.path) === target) ??
        holding("former", (each) => each.formerPaths.some((one) => keyOf(one) === target)) ??
        holding("under", (each) =>
          [each.path, ...each.formerPaths].some(
            (one) => target.startsWith(keyOf(one)) && /^[/\\]/.test(target.slice(one.length)),
          ),
        )
      );
    },
    async load(loaded) {
      const there = entries.find(({ current }) => current.isAt(loaded.path));
      if (there !== undefined) {
        const before = there.current;
        let next: ServedDocument | undefined;
        // At once: no call finds the former opening ended and no other in its place.
        const closed = await before.close("keep", () => {
          next = there.current = serve(there, loaded, before);
          transactions.documentGone(before.token);
        });
        if (!closed) return null;
        // Else it was closed for good meanwhile: what was read is a new document.
        if (next !== undefined) return next;
      }
      const entry = { id: randomUUID(), opened: false, views: new Set<DocumentView>() };
      const document = serve(entry, loaded);
      entries.push(Object.assign(entry, { current: document }));
      return document;
    },
    open(document) {
      const entry = entryOf(document);
      if (entry !== undefined) entry.opened = true;
    },
    view(document, { focus = true, lastFocus = 0 } = {}) {
      const entry = entryOf(document);
      let focused: SyncFocus = focus;
      const view: DocumentView = {
        id: randomUUID(),
        get document() {
          return entry?.views.has(view) === true ? entry.current : null;
        },
        get focused() {
          return focused;
        },
        get lastFocus() {
          return lastFocus;
        },
        focus(next = true) {
          if (entry?.views.has(view) !== true) return;
          focused = next;
          if (next === true) {
            lastFocus = ++focusOrder;
            looked = [...looked.filter((other) => other !== view), view];
          }
        },
        select(nodeIds) {
          if (entry?.views.has(view) === true) selections.set(view, [...nodeIds]);
        },
        close() {
          if (entry?.views.delete(view) !== true) return;
          looked = looked.filter((other) => other !== view);
          if (isOpen(entry)) return;
          entries = [...entries.filter((other) => other !== entry), entry];
          trim();
        },
      };
      entry?.views.add(view);
      if (focus) view.focus();
      else if (entry !== undefined) {
        const after = looked.findLastIndex((other) => other.lastFocus < lastFocus);
        looked.splice(after + 1, 0, view);
      }
      return view;
    },
    close,
    async pause(only) {
      const all = await Promise.all(
        entries
          .filter(({ current }) => only === undefined || current === only)
          .map(async (entry) => ({ entry, paused: await entry.current.pause() })),
      );
      const held = all.filter(
        (each): each is { entry: Entry; paused: PausedDocument } => each.paused !== null,
      );
      return {
        documents: held.map(({ entry, paused: { text } }) => ({ path: entry.current.path, text })),
        unsaved: held.flatMap(({ entry: { current }, paused: { saved } }) =>
          saved.ok ? [] : [{ document: current, message: saved.message }],
        ),
        resume() {
          for (const { paused } of held) paused.resume();
        },
        end() {
          for (const { entry, paused } of held) {
            remove(entry);
            paused.end();
          }
        },
      };
    },
    async end(asked) {
      transactions.endAll("app-quitting");
      const kept = await Promise.all(
        entries.map(async ({ current }) => ((await close(current, asked)) ? [] : [current])),
      );
      await Promise.all(dropping);
      return kept.flat();
    },
  };

  async function close(document: ServedDocument, { discard } = { discard: false }) {
    const entry = entryOf(document);
    if (entry === undefined) return true;
    return document.close(discard ? "discard" : "save", () => remove(entry));
  }
}
