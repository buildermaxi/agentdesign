import { MAX_TABS } from "@opendesign/core";
import type { Discarded, HostDocument, QuitOutcome } from "@opendesign/server";
import { basename } from "node:path";
import type { Loss } from "./page-channel.ts";

/**
 * The documents open in the window, one per tab (#167): each has a page of the renderer of its own,
 * a view of the document the server has. Home is the first tab and is not one of them: it is what
 * shows when none is active (`null`). Nothing here knows Electron: `TabsDeps` makes the pages.
 */
export type Tab<P = unknown> = {
  /** Names the tab while the app runs. */
  readonly id: number;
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

export type TabsDeps<P> = {
  /**
   * A tab may open soon: its page loads while the server reads the file. The function given says that
   * it did, or will not.
   */
  prepare(): () => void;
  /**
   * Makes the page of a new tab. `behind`: it does not show next. `onState`: what the page says
   * since.
   */
  createPage(
    id: number,
    path: string,
    behind: boolean,
    onState: (state: TabState) => void,
  ): TabPage<P>;
  /** Opens a file on the server. Never throws. */
  open(path: string): Promise<{ ok: true; document: HostDocument } | Failure>;
  /** Creates an untitled file there and opens it. Never throws. */
  create(): Promise<{ ok: true; document: HostDocument } | Failure>;
  /**
   * Leaves the document there, its changes on the disk but for those of `discard`. Never throws.
   */
  leave(document: string, discard: number | null): Promise<Left>;
  /** Ends the server, or leaves it. Never throws. */
  quit(discard: readonly Discarded[]): Promise<QuitOutcome>;
  /** Another tab is shown (`null`: Home). `left` was, and is still open; `null` when there is none. */
  onShow(shown: Tab<P> | null, left: Tab<P> | null): void;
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

export type Tabs<P = unknown> = {
  /** The open documents, in the order of the bar. */
  list(): readonly Tab<P>[];
  /** The one shown, or `null` for Home. */
  readonly active: Tab<P> | null;
  /**
   * Opens the file at `path` in a new last tab and shows it, or shows its tab when it is open
   * already. False when it could not be opened: the user is told why.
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
  /** Opens every document again on a server that was just started: the tabs stay. */
  reopen(): Promise<void>;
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
   * The same for a window that stays, and goes to another server: once true, every tab is closed.
   * Nothing opens meanwhile.
   */
  leaveAll(): Promise<boolean>;
  /**
   * Does what the person is doing in the tab's page first (a text being typed), for an action on its
   * file. Gives why something of it is not in the document.
   */
  settled(id: number): Promise<string | null>;
  /**
   * The same for the server, about to close the document by itself: its page is held until `resume`,
   * or `closed`.
   */
  settle(document: HostDocument): Promise<string | null>;
  resume(document: HostDocument): void;
};

/** What loses changes once they were told of: a tab or the app that ends, or going elsewhere. */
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

export function createTabs<P>(deps: TabsDeps<P>): Tabs<P> {
  type Entry = { -readonly [K in keyof Tab<P>]: Tab<P>[K] } & {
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
  let leaving: Promise<boolean> | null = null;
  let gone = false;
  /** Counts the servers left: what one was asked to open is nothing to the next. */
  let serversLeft = 0;
  /** What the server could not save when the window was asked to go, to nothing or elsewhere. */
  let unsaved: { way: Way; discard: readonly Discarded[]; message: string | null } | null = null;

  const entryOf = (id: number) => entries.find((entry) => entry.id === id);
  const isOpen = (entry: Entry) => entries.includes(entry);
  const tabOf = ({ id }: HostDocument) => entries.find((entry) => entry.document === id);

  function show(entry: Entry | null): void {
    if (active === entry) return;
    const left = active;
    active = entry;
    deps.onShow(entry, left);
    deps.onChange();
  }

  /** The tab's document is closed: the bar loses it, and the next one shows, or the previous. */
  function remove(entry: Entry): void {
    const index = entries.indexOf(entry);
    if (index < 0) return;
    entries = entries.filter((other) => other !== entry);
    if (active === entry) {
      active = entries[index] ?? entries[index - 1] ?? null;
      deps.onShow(active, null);
    }
    deps.onChange();
    entry.view.destroy();
  }

  function add({ id: document, path }: HostDocument, behind: boolean): Entry {
    const id = ++lastId;
    const view = deps.createPage(id, path, behind, (state) => {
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
  function tabFor(document: HostDocument, behind: boolean): Entry | null {
    return tabOf(document) ?? (entries.length >= MAX_TABS ? null : add(document, behind));
  }

  async function opened(ask: TabsDeps<P>["create"], path?: string): Promise<boolean> {
    if (gone || leaving !== null) return false;
    // It has a page, or can have none.
    if (entries.length >= MAX_TABS || entries.some((entry) => entry.path === path)) {
      return askedFor(ask);
    }
    const done = deps.prepare();
    try {
      return await askedFor(ask);
    } finally {
      done();
    }
  }

  async function askedFor(ask: TabsDeps<P>["create"]): Promise<boolean> {
    const server = serversLeft;
    const found = await ask();
    // It has its tab if the window stays.
    await leaving;
    if (gone || server !== serversLeft) return false;
    if (!found.ok) {
      deps.report(found.message);
      return false;
    }
    const closing = tabOf(found.document)?.closing ?? null;
    // Closed by the person just before: once it is, it opens again.
    if (closing !== null && (await closing)) return askedFor(ask);
    const entry = tabFor(found.document, false);
    if (entry !== null) {
      show(entry);
      return true;
    }
    deps.report(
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

  /** What was told of for the same thing: told for another, it is not what the user agrees to. */
  const toldFor = <T extends { way: Way }>(way: Way, told: T | null) =>
    told?.way === way ? told : null;

  async function closeEntry(entry: Entry): Promise<boolean> {
    // The warning the user had seen when they asked: one given since does not discard.
    const seen = toldFor("end", entry.warned);
    const refuse = (told: Omit<Warned, "message" | "way">, message: string) => {
      letGo(entry);
      show(entry);
      warn(entry, { ...told, way: "end" }, lossWarning([{ path: entry.path, message }]));
      return false;
    };
    const lost = await hold(entry);
    if (!isOpen(entry)) return true;
    if (gone) return false;
    if (lost !== null && isNews(lost, seen)) {
      return refuse({ lost, change: null, why: null }, lost.message);
    }
    const left = await deps.leave(entry.document, seen?.change ?? null);
    if (!isOpen(entry)) return true;
    // With no change to name, only the same failure again is what they were told of.
    if (left.ok || (left.change === null && seen?.why === left.message)) {
      remove(entry);
      return true;
    }
    if (gone) return false;
    return refuse({ lost, change: left.change, why: left.message }, left.message);
  }

  /** The tabs that close did, or take too long to. */
  async function closesDone(): Promise<void> {
    const closes = entries.flatMap(({ closing }) => closing ?? []);
    if (closes.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, deps.closeWaitMs ?? CLOSE_WAIT_MS);
    });
    await Promise.race([Promise.all(closes), late]);
    clearTimeout(timer);
  }

  async function preparing(way: Way): Promise<boolean> {
    const all = entries;
    const seen = new Map(all.map((entry) => [entry, toldFor(way, entry.warned)]));
    const seenUnsaved = toldFor(way, unsaved);
    const losses = await Promise.all(
      all.map(async (entry) => ({ entry, lost: await hold(entry) })),
    );
    const warnAll = (
      files: readonly { entry: Entry; lost: Loss | null; change: number | null; why: string }[],
      message: string,
    ) => {
      for (const entry of all) letGo(entry);
      for (const { entry, lost, change, why } of files)
        warn(entry, { way, lost, change, why }, message);
      const [first] = files;
      if (first === undefined) deps.report(message);
      else if (!files.some(({ entry }) => entry === active)) show(first.entry);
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
    const discard = [
      ...(seenUnsaved?.discard ?? []),
      ...[...seen].flatMap(([{ document }, warned]) =>
        typeof warned?.change !== "number" ? [] : [{ document, change: warned.change }],
      ),
    ];
    const outcome = await deps.quit(discard);
    if (outcome.ok) return true;
    const failure = outcome.message ?? null;
    // It failed otherwise than on a save, and the user was told so.
    if (failure !== null && seenUnsaved?.message === failure) return true;
    unsaved = { way, discard: outcome.unsaved, message: failure };
    const files = outcome.unsaved.flatMap(({ document, change, message }) => {
      const entry = entries.find((one) => one.document === document);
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

  return {
    list: () => entries,
    get active() {
      return active;
    },
    open: (path) => opened(() => deps.open(path), path),
    create: () => opened(deps.create),
    async agentOpened(document) {
      const closed = tabOf(document)?.closing ?? null;
      if (closed !== null && (await closed)) return;
      const server = serversLeft;
      await leaving;
      if (gone || server !== serversLeft || tabOf(document) !== undefined) return;
      if (tabFor(document, true) !== null) return deps.onChange();
      deps.report(
        `An agent opened ${basename(document.path)}, which has no tab: ${MAX_TABS} are open.`,
      );
    },
    closed(document, message) {
      const entry = tabOf(document);
      if (entry === undefined) return;
      remove(entry);
      deps.report(message);
    },
    async reopen() {
      await Promise.all(
        entries.map(async (entry) => {
          const found = await deps.open(entry.path);
          // Its page says why, when it could not be: it asks for the document too.
          if (found.ok) entry.document = found.document.id;
          // What was not saved went with the former server.
          forget(entry);
          while (entry.serverHolds > 0) letGoOfServer(entry);
        }),
      );
      deps.onChange();
    },
    close(id) {
      const entry = entryOf(id);
      if (entry === undefined) return Promise.resolve(true);
      entry.closing ??= closeEntry(entry).finally(() => (entry.closing = null));
      return entry.closing;
    },
    activate(id) {
      const entry = id === null ? null : entryOf(id);
      if (entry === undefined) return false;
      show(entry);
      return true;
    },
    activateAt(position) {
      const entry = position === 1 ? null : entries[position - 2];
      if (entry === undefined) return false;
      show(entry);
      return true;
    },
    step(by) {
      const bar = [null, ...entries];
      show(bar[(bar.indexOf(active) + by + bar.length) % bar.length] ?? null);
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
      if (gone && leaving === null) return Promise.resolve(true);
      // One that leaves a server ends first: the next one is ended in its turn.
      quitting ??= Promise.resolve(leaving)
        .then(closesDone)
        .then(() => preparing("end"))
        .then((ready) => (gone = ready))
        .finally(() => (quitting = null));
      return quitting;
    },
    leaveAll() {
      if (gone || quitting !== null) return Promise.resolve(false);
      leaving ??= closesDone()
        .then(() => preparing("leave"))
        .then((ready) => {
          if (!ready) return false;
          gone = true;
          show(null);
          for (const entry of entries) remove(entry);
          unsaved = null;
          serversLeft++;
          gone = false;
          return true;
        })
        .finally(() => (leaving = null));
      return leaving;
    },
    async settled(id) {
      const entry = entryOf(id);
      if (entry === undefined) return null;
      const lost = await hold(entry);
      letGo(entry);
      return lost?.message ?? null;
    },
    async settle(document) {
      const entry = tabOf(document);
      if (entry === undefined) return null;
      entry.serverHolds++;
      return (await hold(entry))?.message ?? null;
    },
    resume(document) {
      const entry = tabOf(document);
      if (entry !== undefined) letGoOfServer(entry);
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
