import { MAX_TABS } from "@opendesign/core";
import type { Discarded, HostDocument, QuitOutcome } from "@opendesign/server";
import { basename } from "node:path";
import type { Loss } from "./page-channel.ts";

/**
 * What a place (#108: this machine, or one project of a server) does for its tabs. What is asked of
 * one is told on its own pages when it comes late.
 */
export type TabPlace = {
  /** Opens a file there. Never throws. */
  open(path: string): Promise<{ ok: true; document: HostDocument } | Failure>;
  /** Creates an untitled file there and opens it. Never throws. */
  create(): Promise<{ ok: true; document: HostDocument } | Failure>;
  /**
   * Leaves the document there, its changes on the disk but for those of `discard`. Never throws.
   */
  leave(document: string, discard: number | null): Promise<Left>;
  /** Ends its server, or leaves it. Never throws. */
  quit(discard: readonly Discarded[]): Promise<QuitOutcome>;
  /** Tells the person something about it, on its pages and no other's. */
  report(message: string): void;
};

/**
 * The documents open in the window, one per tab (#167): each has a page of the renderer of its own,
 * a view of the document the server has. Home is the first tab and is not one of them: it is what
 * shows when none is active (`null`). Nothing here knows Electron: `TabsDeps` makes the pages.
 */
export type Tab<P = unknown, H extends TabPlace = TabPlace> = {
  /** Names the tab while the app runs. */
  readonly id: number;
  /** Where its document is, for as long as it is open: all that is done for it is asked there. */
  readonly place: H;
  /** The document, as the server names it now: a server started again gives it another name. */
  readonly document: string;
  /** Its file, symbolic links resolved. Another once it is renamed or moved (#168). */
  readonly path: string;
  /** The server or the page has changes that are not on the disk. */
  readonly unsaved: boolean;
  /** The agents at work in it. */
  readonly agents: readonly string[];
  readonly page: P;
};

/** What a new tab gets from the outside. */
export type TabPage<P> = {
  /** The page of the renderer the document shows in, for the caller alone. */
  page: P;
  /**
   * Ends what the person is doing in it, once the server has it, and holds it until `release`. Gives
   * what would be lost with the page, or `null`.
   */
  settle(): Promise<Loss | null>;
  release(): void;
  /** Shows a message on this page. `withdraw` takes it away. */
  report(message: string): void;
  withdraw(message: string): void;
  /** The tab is closed: its page goes. */
  destroy(): void;
};

/** What the page says of its document. */
export type TabState = Pick<Tab, "path" | "unsaved" | "agents">;

export type Left = { ok: true } | { ok: false; message: string; change: number | null };

export type TabsDeps<P, H extends TabPlace> = {
  /** Every place the window has now: the one whose server may refuse to end is the first. */
  places(): readonly H[];
  /**
   * A tab of `place` may open soon: its page loads while the server reads the file. The function given
   * says that it did, or will not.
   */
  prepare(place: H): () => void;
  /**
   * Makes the page of a new tab. `byAgent`: nobody waits for it. `onState`: what the page says since.
   */
  createPage(
    tab: { id: number; place: H; path: string },
    byAgent: boolean,
    onState: (state: TabState) => void,
  ): TabPage<P>;
  /** Another tab is shown (`null`: Home). `left` was, and is still open; `null` when there is none. */
  onShow(shown: Tab<P, H> | null, left: Tab<P, H> | null): void;
  /** The tabs, their order, what they show or the one in front changed. */
  onChange(): void;
  /** Tells the user something, on what the window shows. */
  report(message: string): void;
  /** Tests give a shorter one. */
  closeWaitMs?: number;
};
/**
 * How long a quit waits for the tabs that close. A close is never given up, as the server may still
 * do it: the quit goes on beside it, and the server's own end has a limit.
 */
const CLOSE_WAIT_MS = 5_000;
type Failure = { ok: false; message: string };

/**
 * The tabs of one place. Two places may name two documents the same: a document is looked for among the
 * tabs of its own place alone.
 */
export type PlaceTabs = {
  /** It has a tab, or one is about to open. */
  readonly inUse: boolean;
  /**
   * Opens the file at `path` in a new last tab and shows it, or shows its tab when it is open
   * already. False when it could not be opened: the user is told why. One who went to another tab while
   * the server was slow to answer stays there, the new tab behind.
   */
  open(path: string): Promise<boolean>;
  /** New (#168): an untitled file, opened. */
  create(): Promise<boolean>;
  /**
   * An agent opened the document on the server: it gets a last tab behind what the window shows, unless
   * it has one. What shows is the person's to change (#94).
   */
  agentOpened(document: HostDocument): Promise<void>;
  /** The server closed the document by itself: so does its tab, and the user is told why. */
  closed(document: HostDocument, message: string): void;
  /**
   * Opens every document again on a server that was just started: the tabs stay. `named`: a tab has the
   * document's new name, others may not yet.
   */
  reopen(named?: () => void): Promise<void>;
  /**
   * Does what the person is doing in the document's page first, for the server about to close it by
   * itself: the page is held until `resume`, or `closed`. Gives why something of it would be lost.
   */
  settle(document: HostDocument): Promise<string | null>;
  resume(document: HostDocument): void;
};

export type Tabs<P = unknown, H extends TabPlace = TabPlace> = {
  /** The open documents, in the order of the bar. */
  list(): readonly Tab<P, H>[];
  /** The one shown, or `null` for Home. */
  readonly active: Tab<P, H> | null;
  of(place: H): PlaceTabs;
  /**
   * Closes the tab, its last changes saved. False when they could not be: the tab is shown, the
   * user told, and asking again discards them.
   */
  close(id: number): Promise<boolean>;
  /** Shows a tab, or Home with `null`. False when there is no such tab. */
  activate(id: number | null): boolean;
  /** Shows the `position`th tab of the bar, from 1: Home is the first. */
  activateAt(position: number): boolean;
  /** Shows the next tab of the bar (`1`) or the previous one (`-1`), Home included, around its ends. */
  step(by: 1 | -1): void;
  /** Moves a tab to `index` among the documents' tabs. */
  move(id: number, index: number): void;
  /**
   * Gets everything ready for the app to quit, the server ended or left. False when something would
   * be lost: nothing is closed, the user is told what, and asking again discards it. Asked again
   * while it runs, it is the same one. Once true, nothing opens: the app is going away.
   */
  prepareToQuit(): Promise<boolean>;
  /**
   * The same for `places` alone, which the window leaves for good: once true, their tabs are closed, and
   * nothing opens there any more. One change that would be lost keeps them all.
   */
  leaveAll(places: readonly H[]): Promise<boolean>;
  /**
   * Does what the person is doing in the tab's page first (a text being typed), for an action on its
   * file. Gives why something of it is not in the document.
   */
  settled(id: number): Promise<string | null>;
};

/** What loses changes once they were told of: a tab or the app that ends, or leaving a place. */
type Way = "end" | "leave";
/** What the user was told would be lost by `way`, and is when they ask for the same again. */
type Warned = {
  way: Way;
  message: string;
  lost: Loss | null;
  change: number | null;
  why: string | null;
};

/** What of the page would be lost, that the user was not told of: a change made since is not. */
const isNews = (lost: Loss | null, seen: Warned | null) =>
  lost !== null && (lost.message !== seen?.lost?.message || lost.last !== seen.lost.last);

/** What was told of for the same thing: told for another, it is not what the user agrees to. */
const toldFor = <T extends { way: Way }>(way: Way, told: T | null) =>
  told?.way === way ? told : null;

export function createTabs<P, H extends TabPlace>(deps: TabsDeps<P, H>): Tabs<P, H> {
  type Entry = { -readonly [K in keyof Tab<P, H>]: Tab<P, H>[K] } & {
    view: TabPage<P>;
    warned: Warned | null;
    closing: Promise<boolean> | null;
    /** How many hold its page: a close, a quit, an action on its file, the server. */
    holds: number;
    /** Those of the server among them (`settle`, `resume`). */
    serverHolds: number;
  };
  let entries: Entry[] = [];
  let active: Entry | null = null;
  let lastId = 0;
  let quitting: Promise<boolean> | null = null;
  /** The places being left, and those that were: what they were asked to open gets no tab. */
  const leaving = new Map<H, Promise<boolean>>();
  const left = new WeakSet<H>();
  let gone = false;
  /** What is being opened, by its place. */
  const openings = new Map<H, number>();
  /**
   * What the person asked to see, in order: `shownBy` is the last that shows. An opening that ends after a
   * later one, or after they went to another tab, shows nothing.
   */
  let asks = 0;
  let shownBy = 0;
  /** What a server could not save when the window was asked to leave it. */
  type Unsaved = { way: Way; discard: readonly Discarded[]; message: string | null };
  const unsaved = new Map<H, Unsaved>();

  const entryOf = (id: number) => entries.find((entry) => entry.id === id);
  const isOpen = (entry: Entry) => entries.includes(entry);
  const tabOf = (place: H, { id }: HostDocument) =>
    entries.find((entry) => entry.place === place && entry.document === id);
  const inUse = (place: H) => openings.has(place) || entries.some((entry) => entry.place === place);

  function show(entry: Entry | null): void {
    if (active === entry) return;
    const former = active;
    active = entry;
    deps.onShow(entry, former);
    deps.onChange();
  }

  /** Shows it now, whatever is still being opened. */
  function choose(entry: Entry | null): void {
    shownBy = ++asks;
    show(entry);
  }

  /** The documents are closed: the bar loses their tabs, and the next one shows, or the previous. */
  function remove(...closed: readonly Entry[]): void {
    const index = active === null ? -1 : entries.indexOf(active);
    const next = [...entries.slice(index), ...entries.slice(0, Math.max(index, 0)).toReversed()];
    entries = entries.filter((entry) => !closed.includes(entry));
    if (active !== null && closed.includes(active)) {
      active = next.find(isOpen) ?? null;
      deps.onShow(active, null);
    }
    deps.onChange();
    for (const entry of closed) entry.view.destroy();
  }

  function add(place: H, { id: document, path }: HostDocument, byAgent: boolean): Entry {
    const id = ++lastId;
    const view = deps.createPage({ id, place, path }, byAgent, (state) => {
      if (!isOpen(entry)) return;
      // Changed since the user was told what the page would lose: the same again is news.
      if (state.unsaved && !entry.unsaved && entry.warned?.change === null) forget(entry);
      Object.assign(entry, state);
      // Saved since: nothing is left to discard.
      if (!state.unsaved && typeof entry.warned?.change === "number") forget(entry);
      deps.onChange();
    });
    const entry: Entry = {
      id,
      place,
      document,
      path,
      unsaved: false,
      agents: [],
      page: view.page,
      view,
      warned: null,
      closing: null,
      holds: 0,
      serverHolds: 0,
    };
    entries = [...entries, entry];
    return entry;
  }

  function forget(entry: Entry): void {
    if (entry.warned !== null) entry.view.withdraw(entry.warned.message);
    entry.warned = null;
  }

  /** Settles its page, which stays held until everyone who held it let it go. */
  function hold(entry: Entry): Promise<Loss | null> {
    entry.holds++;
    return entry.view.settle();
  }

  function letGo(entry: Entry): void {
    if (--entry.holds === 0) entry.view.release();
  }

  function letGoOfServer(entry: Entry): void {
    if (entry.serverHolds === 0) return;
    entry.serverHolds--;
    letGo(entry);
  }

  /** The tab of `document`, made last in the bar if there is none. `null`: there can be no more. */
  function tabFor(place: H, document: HostDocument, byAgent: boolean): Entry | null {
    const there = tabOf(place, document);
    return there ?? (entries.length >= MAX_TABS ? null : add(place, document, byAgent));
  }

  type Ask = TabPlace["create"];
  async function opened(place: H, ask: Ask, path?: string): Promise<boolean> {
    if (gone || leaving.has(place) || left.has(place)) return false;
    openings.set(place, (openings.get(place) ?? 0) + 1);
    // It has a page, or can have none.
    const has = entries.some((entry) => entry.place === place && entry.path === path);
    const done = entries.length >= MAX_TABS || has ? null : deps.prepare(place);
    try {
      return await askedFor(place, ask, ++asks);
    } finally {
      done?.();
      const others = (openings.get(place) ?? 1) - 1;
      if (others > 0) openings.set(place, others);
      else openings.delete(place);
      // Nothing may hold the place any more.
      if (!inUse(place)) deps.onChange();
    }
  }

  /** `turn`: its place among what the person asked to see. */
  async function askedFor(place: H, ask: Ask, turn: number): Promise<boolean> {
    const found = await ask();
    // It has its tab if the window stays there.
    await leaving.get(place);
    if (gone || left.has(place)) return false;
    // One who looks at something else since is told on the pages of the place.
    const isHere = () => turn > shownBy;
    const report = (message: string) => (isHere() ? deps : place).report(message);
    if (!found.ok) {
      report(found.message);
      return false;
    }
    const closing = tabOf(place, found.document)?.closing ?? null;
    // Closed by the person just before: once it is, it opens again.
    if (closing !== null && (await closing)) return askedFor(place, ask, turn);
    const entry = tabFor(place, found.document, false);
    if (entry !== null) {
      if (isHere()) {
        shownBy = turn;
        show(entry);
      } else deps.onChange();
      return true;
    }
    report(
      `${MAX_TABS} documents are open, the most there can be: close one first to open ` +
        `${basename(found.document.path)}.`,
    );
    return false;
  }

  function warn(entry: Entry, told: Omit<Warned, "message">, message: string): void {
    forget(entry);
    entry.warned = { ...told, message };
    entry.view.report(message);
  }

  async function closeEntry(entry: Entry): Promise<boolean> {
    // The warning the user had seen when they asked: one given since does not discard.
    const seen = toldFor("end", entry.warned);
    const refuse = (told: Omit<Warned, "message" | "way">, message: string) => {
      letGo(entry);
      choose(entry);
      warn(entry, { ...told, way: "end" }, lossWarning([{ path: entry.path, message }]));
      return false;
    };
    const lost = await hold(entry);
    if (!isOpen(entry)) return true;
    if (gone) return false;
    if (lost !== null && isNews(lost, seen)) {
      return refuse({ lost, change: null, why: null }, lost.message);
    }
    const outcome = await entry.place.leave(entry.document, seen?.change ?? null);
    if (!isOpen(entry)) return true;
    // With no change to name, only the same failure again is what they were told of.
    if (outcome.ok || (outcome.change === null && seen?.why === outcome.message)) {
      remove(entry);
      return true;
    }
    if (gone) return false;
    return refuse({ lost, change: outcome.change, why: outcome.message }, outcome.message);
  }

  /** The tabs of `places` that close did, or take too long to. */
  async function closesDone(places: readonly H[]): Promise<void> {
    const closes = entries.flatMap(({ place, closing }) =>
      closing !== null && places.includes(place) ? [closing] : [],
    );
    if (closes.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, deps.closeWaitMs ?? CLOSE_WAIT_MS);
    });
    await Promise.race([Promise.all(closes), late]);
    clearTimeout(timer);
  }

  async function preparing(way: Way, places: readonly H[]): Promise<boolean> {
    const all = entries.filter(({ place }) => places.includes(place));
    const seen = new Map(all.map((entry) => [entry, toldFor(way, entry.warned)]));
    const losses = await Promise.all(
      all.map(async (entry) => ({ entry, lost: await hold(entry) })),
    );
    const warnAll = (
      files: readonly { entry: Entry; lost: Loss | null; change: number | null; why: string }[],
      message: string,
    ) => {
      for (const entry of all) letGo(entry);
      const [first] = files;
      if (first === undefined) return deps.report(message);
      // Shown first: a warning that nobody could read would let the next quit discard.
      if (!files.some(({ entry }) => entry === active)) choose(first.entry);
      for (const { entry, lost, change, why } of files)
        warn(entry, { way, lost, change, why }, message);
    };
    const open = losses.filter(({ entry }) => isOpen(entry));
    const news = open.filter(({ entry, lost }) => isNews(lost, seen.get(entry) ?? null));
    if (news.length > 0) {
      // Every one is told again, so that the next repeat is enough.
      const files = open.flatMap(({ entry, lost }) => {
        const change = seen.get(entry)?.change ?? null;
        return lost === null ? [] : [{ entry, lost, change, why: lost.message }];
      });
      const said = files.map(({ entry, why }) => ({ path: entry.path, message: why }));
      warnAll(files, lossWarning(said));
      return false;
    }
    for (const place of places) {
      const seenUnsaved = toldFor(way, unsaved.get(place) ?? null);
      const discard = [
        ...(seenUnsaved?.discard ?? []),
        ...[...seen].flatMap(([{ document, place: of }, warned]) =>
          of !== place || typeof warned?.change !== "number"
            ? []
            : [{ document, change: warned.change }],
        ),
      ];
      // oxlint-disable-next-line no-await-in-loop -- one that refuses keeps the next from being left
      const outcome = await place.quit(discard);
      if (outcome.ok) continue;
      const failure = outcome.message ?? null;
      // It failed otherwise than on a save, and the user was told so.
      if (failure !== null && seenUnsaved?.message === failure) continue;
      unsaved.set(place, { way, discard: outcome.unsaved, message: failure });
      const files = outcome.unsaved.flatMap(({ document, change, message }) => {
        const entry = tabOf(place, { id: document, path: "" });
        const lost = losses.find((one) => one.entry === entry)?.lost ?? null;
        return entry === undefined ? [] : [{ entry, lost, change, why: message }];
      });
      warnAll(
        files,
        failure === null
          ? lossWarning(outcome.unsaved)
          : `agentdesign's server did not end well: ${failure}\nRepeat the action to go on all the same.`,
      );
      return false;
    }
    return true;
  }

  async function agentOpened(place: H, document: HostDocument): Promise<void> {
    const closed = tabOf(place, document)?.closing ?? null;
    if (closed !== null && (await closed)) return;
    await leaving.get(place);
    if (gone || left.has(place) || tabOf(place, document) !== undefined) return;
    if (tabFor(place, document, true) !== null) return deps.onChange();
    place.report(
      `An agent opened ${basename(document.path)}, which has no tab: ${MAX_TABS} are open.`,
    );
  }

  async function reopen(place: H, named?: () => void): Promise<void> {
    const its = entries.filter((entry) => entry.place === place);
    await Promise.all(
      its.map(async (entry) => {
        const found = await place.open(entry.path);
        // Its page says why, when it could not be: it asks for the document too.
        if (found.ok) {
          entry.document = found.document.id;
          named?.();
        }
        // What was not saved went with the former server.
        forget(entry);
        while (entry.serverHolds > 0) letGoOfServer(entry);
      }),
    );
    deps.onChange();
  }

  return {
    list: () => entries,
    get active() {
      return active;
    },
    of: (place) => ({
      get inUse() {
        return inUse(place);
      },
      open: (path) => opened(place, () => place.open(path), path),
      create: () => opened(place, place.create),
      agentOpened: (document) => agentOpened(place, document),
      closed(document, message) {
        const entry = tabOf(place, document);
        if (entry === undefined) return;
        remove(entry);
        place.report(message);
      },
      reopen: (named) => reopen(place, named),
      async settle(document) {
        const entry = tabOf(place, document);
        if (entry === undefined) return null;
        entry.serverHolds++;
        return (await hold(entry))?.message ?? null;
      },
      resume(document) {
        const entry = tabOf(place, document);
        if (entry !== undefined) letGoOfServer(entry);
      },
    }),
    close(id) {
      const entry = entryOf(id);
      if (entry === undefined) return Promise.resolve(true);
      entry.closing ??= closeEntry(entry).finally(() => (entry.closing = null));
      return entry.closing;
    },
    activate(id) {
      const entry = id === null ? null : entryOf(id);
      if (entry === undefined) return false;
      choose(entry);
      return true;
    },
    activateAt(position) {
      const entry = position === 1 ? null : entries[position - 2];
      if (entry === undefined) return false;
      choose(entry);
      return true;
    },
    step(by) {
      const bar = [null, ...entries];
      choose(bar[(bar.indexOf(active) + by + bar.length) % bar.length] ?? null);
    },
    move(id, index) {
      const entry = entryOf(id);
      if (entry === undefined) return;
      const others = entries.filter((other) => other !== entry);
      const moved = others.toSpliced(Math.max(0, Math.min(index, others.length)), 0, entry);
      if (moved.every((other, i) => other === entries[i])) return;
      entries = moved;
      deps.onChange();
    },
    prepareToQuit() {
      if (gone) return Promise.resolve(true);
      // A place being left is first.
      quitting ??= Promise.all(leaving.values())
        .then(() => closesDone(deps.places()))
        .then(() => preparing("end", deps.places()))
        .then((ready) => (gone = ready))
        .finally(() => (quitting = null));
      return quitting;
    },
    leaveAll(places) {
      if (gone || quitting !== null) return Promise.resolve(false);
      const already = places.map((place) => leaving.get(place)).find((one) => one !== undefined);
      if (already !== undefined) return already;
      const done = closesDone(places)
        .then(() => preparing("leave", places))
        .then((ready) => {
          if (!ready) return false;
          for (const place of places) left.add(place);
          remove(...entries.filter(({ place }) => places.includes(place)));
          return true;
        })
        .finally(() => {
          for (const place of places) leaving.delete(place);
        });
      for (const place of places) leaving.set(place, done);
      return done;
    },
    async settled(id) {
      const entry = entryOf(id);
      if (entry === undefined) return null;
      const lost = await hold(entry);
      letGo(entry);
      return lost?.message ?? null;
    },
  };
}

/** What the user is told when closing `files` would lose changes. */
export function lossWarning(files: readonly { path: string; message: string }[]): string {
  return (
    files.map(({ path, message }) => `Could not save ${basename(path)}: ${message}\n`).join("") +
    "Your last changes are not on disk. Repeat the action to discard them."
  );
}
