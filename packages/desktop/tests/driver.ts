// The app as the smoke test and the measurements drive it: `startApp`, whose server answers what
// they ask of its inside (`driven-server.ts`). A change made on the server reaches its page a moment
// later, and one made in the page the server: each question first waits until the two agree, so a
// check reads what the last thing it did left.

import type { Author, CommandName } from "@opendesign/core";
import type { OutstandingRequest } from "@opendesign/mcp/testing";
import { app, ipcMain, type UtilityProcess, utilityProcess, type WebContents } from "electron";
import { join } from "node:path";
import {
  type AppOptions,
  type DocumentPage,
  type RunningApp as StartedApp,
  startApp as start,
} from "../src/app.ts";
import { TO_MAIN, TO_RENDERER } from "../src/channels.ts";
import type { Place } from "../src/places.ts";
import type { PlaceTabs, Tab } from "../src/tabs.ts";
import type { Inside, InsideAnswer, InsideRequest } from "./driven-server.ts";

type OpenTab = Tab<DocumentPage, Place>;

/** The document of a tab, on both sides. */
export type Controller = {
  readonly path: string | null;
  /** The menu's Undo and Redo: false when nothing was changed. */
  undo(): Promise<{ ok: boolean }>;
  redo(): Promise<{ ok: boolean }>;
  /** What was done is on the disk, or why not. */
  flush(): ReturnType<Inside["save"]>;
  /** Shows a message on its page. */
  report(message: string): void;
  host: {
    read(): ReturnType<Inside["read"]>;
    selection(): ReturnType<Inside["selection"]>;
    /** As an agent, unless `author` is the person. */
    execute(name: CommandName, input: unknown, author: Author): ReturnType<Inside["execute"]>;
    requestReached(request: OutstandingRequest): Promise<void>;
  };
};
export type DrivenTab = OpenTab & { controller: Controller };

export type RunningApp = Omit<StartedApp, "tabs"> & {
  /** Those of every place; what is asked of a server is asked of this machine's. */
  tabs: Omit<StartedApp["tabs"], "list" | "active" | "of"> &
    Omit<PlaceTabs, "open" | "inUse"> & {
      list(): readonly DrivenTab[];
      readonly active: DrivenTab | null;
      at(path: string): DrivenTab | undefined;
      /** Opens a file of this machine, and waits until its page shows it. */
      open(path: string): Promise<boolean>;
    };
  /** Opens a file of this machine, or by its reference, a design of the project Home lists. */
  openPath(path: string): Promise<boolean>;
  /** The document in front: `path` is `null` on Home, where nothing else may be asked. */
  readonly controller: Controller;
  /** Where the agents reach the app. */
  readonly server: { running: true; url: string } | { running: false };
  inside: Inside;
  /** The server's process, another once it was started again. */
  readonly process: UtilityProcess;
  /** Waits until the page of the tab shows what the server has, and the server what the page has. */
  agree(tab?: OpenTab): Promise<void>;
};

/** What went through the main process between a page and the server. */
type Traffic = {
  /** The operations the page has no answer to. */
  unanswered: Set<number>;
  /** The last change the page was told of. */
  revision: number;
  /** The document is there. */
  live: boolean;
  /** What the page last said is selected. */
  selection: string | null;
};

const traffic = new WeakMap<WebContents, Traffic>();
const trafficOf = (contents: WebContents): Traffic => {
  const known = traffic.get(contents) ?? {
    unanswered: new Set(),
    revision: 0,
    live: false,
    selection: null,
  };
  traffic.set(contents, known);
  return known;
};

function watchPages(): void {
  ipcMain.on(TO_MAIN, ({ sender }, message: { type?: unknown; text?: unknown }) => {
    const seen = trafficOf(sender);
    if (message.type === "link-open") seen.live = false;
    if (message.type !== "link-text" || typeof message.text !== "string") return;
    const said = JSON.parse(message.text) as { type: string; n: number; nodeIds?: string[] };
    if (said.type === "operation") seen.unanswered.add(said.n);
    if (said.type === "selection") seen.selection = JSON.stringify(said.nodeIds);
  });
  app.on("web-contents-created", (_event, contents) => {
    contents.on("render-process-gone", () => {
      Object.assign(trafficOf(contents), { live: false, unanswered: new Set() });
    });
    const send = contents.send.bind(contents);
    contents.send = (channel, ...args: unknown[]) => {
      send(channel, ...args);
      const [message] = args as [{ type?: unknown; text?: unknown }];
      if (channel === TO_RENDERER && message?.type === "link-closed") {
        Object.assign(trafficOf(contents), { live: false, unanswered: new Set() });
      }
      if (channel !== TO_RENDERER || message?.type !== "link-text") return;
      const seen = trafficOf(contents);
      const said = JSON.parse(String(message.text)) as {
        type: string;
        n: number;
        revision: number;
        change: { revision: number };
      };
      if (said.type === "result") seen.unanswered.delete(said.n);
      if (said.type === "change") seen.revision = said.change.revision;
      if (said.type === "welcome") Object.assign(seen, { revision: said.revision, live: true });
    };
  });
}

/** How long the page and the server may take to agree. */
const AGREE_MS = 20_000;

async function until(what: string, test: () => boolean): Promise<void> {
  const deadline = Date.now() + AGREE_MS;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    // oxlint-disable-next-line no-await-in-loop -- looks again a moment later
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** What the page was sent and what was done in it is dealt with: it answers after. */
const answered = (contents: WebContents): Promise<unknown> =>
  contents
    .executeJavaScript("new Promise((resolve) => setTimeout(resolve))")
    .catch(() => (trafficOf(contents).live = false));

/** As `startApp`, its server driven. Before the app is ready. */
export async function startApp(options: AppOptions): Promise<RunningApp> {
  watchPages();
  let server: UtilityProcess | null = null;
  let lastId = 0;
  const asked = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const running = await start({
    ...options,
    startServer() {
      const child = utilityProcess.fork(join(options.distDir, "driven-server.mjs"), [], {
        serviceName: "agentdesign server",
        stdio: "inherit",
      });
      child.on("message", (message: InsideAnswer | { type: string }) => {
        if (message.type !== "inside-answer") return;
        const given = message as InsideAnswer;
        const asker = asked.get(given.id);
        asked.delete(given.id);
        if ("error" in given) asker?.reject(new Error(given.error));
        else asker?.resolve(given.value);
      });
      // The window starts another: nothing is asked of one that ended.
      child.once("exit", () => {
        if (server === child) server = null;
      });
      server = child;
      return child;
    },
  });
  const inside = new Proxy({} as Inside, {
    get:
      (_target, what) =>
      (...args: unknown[]) =>
        new Promise((resolve, reject) => {
          if (server === null)
            return reject(new Error("No server to look inside of: one was joined."));
          const request = { type: "inside", id: ++lastId, what, args } as InsideRequest;
          asked.set(lastId, { resolve, reject });
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a process, not a window
          server.postMessage(request);
        }),
  });

  async function agree(tab: OpenTab | null = running.tabs.active): Promise<void> {
    if (tab === null) return;
    const { contents } = tab.page;
    const seen = trafficOf(contents);
    /** Whether the page went meanwhile, killed by a check: the one loaded in its place is asked. */
    const went = () => !seen.live;
    // Its document is there: an action on it may run.
    await until(
      `the page of ${tab.path}`,
      () => seen.live && tab.page.available.has("zoom-to-100"),
    );
    await answered(contents);
    await until("the server's answers", () => went() || seen.unanswered.size === 0);
    // A server that was joined is another program: only what it says is known of it.
    if (server === null || tab.place.link.remote) return;
    const revision = await inside.revision(tab.path);
    await until(`change ${revision} to reach its page`, () => went() || seen.revision >= revision);
    await answered(contents);
    if (went()) await agree(tab);
  }

  function controllerOf(tab: OpenTab | null): Controller {
    const there = (): OpenTab => {
      if (tab === null) throw new Error("Home shows: no document is in front.");
      return tab;
    };
    async function step(kind: "undo" | "redo"): Promise<{ ok: boolean }> {
      const { path, page } = there();
      await agree(there());
      const before = await inside.revision(path);
      page.channel.send({ type: "history", kind });
      await agree(there());
      return { ok: (await inside.revision(path)) !== before };
    }
    return {
      get path() {
        return tab?.path ?? null;
      },
      undo: () => step("undo"),
      redo: () => step("redo"),
      async flush() {
        await agree(there());
        return inside.save(there().path);
      },
      report: (message) => (tab?.page ?? { channel: null }).channel?.report(message),
      host: {
        async read() {
          await agree(there());
          return inside.read(there().path);
        },
        async selection() {
          await agree(there());
          const said = trafficOf(there().page.contents).selection ?? "[]";
          const deadline = Date.now() + AGREE_MS;
          for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- asked again until the server has it
            const selection = await inside.selection(there().path);
            const same = selection.ok && JSON.stringify(selection.nodeIds) === said;
            if (same || Date.now() > deadline) return selection;
          }
        },
        async execute(name, input, author) {
          const result = await inside.execute(there().path, name, input, author);
          await agree(there());
          return result;
        },
        requestReached: (request) => inside.requestReached(there().path, request),
      },
    };
  }

  const driven = new WeakMap<OpenTab, DrivenTab>();
  const drivenTab = (tab: OpenTab): DrivenTab => {
    const known = driven.get(tab);
    if (known !== undefined) return known;
    // What the tab says of itself changes: read through it.
    const made = Object.create(tab, {
      controller: { value: controllerOf(tab), enumerable: true },
    }) as DrivenTab;
    driven.set(tab, made);
    return made;
  };
  const { tabs } = running;
  const local = running.places.local.tabs;
  const front = () => (tabs.active === null ? null : drivenTab(tabs.active));

  return {
    window: running.window,
    places: running.places,
    get link() {
      return running.link;
    },
    renderer: running.renderer,
    exportBundle: running.exportBundle,
    async openPath(path) {
      const isElsewhere = path.startsWith("opendesign://");
      const { home } = running.places;
      if (!(await (isElsewhere ? home.tabs.open(path) : running.openPath(path)))) return false;
      await agree();
      return true;
    },
    get page() {
      return running.page;
    },
    get process() {
      if (server === null) throw new Error("No server was started.");
      return server;
    },
    tabs: {
      create: local.create,
      agentOpened: local.agentOpened,
      closed: local.closed,
      reopen: local.reopen,
      close: tabs.close,
      activate: tabs.activate,
      activateAt: tabs.activateAt,
      step: tabs.step,
      move: tabs.move,
      prepareToQuit: tabs.prepareToQuit,
      leaveAll: tabs.leaveAll,
      settled: tabs.settled,
      settle: local.settle,
      resume: local.resume,
      list: () => tabs.list().map(drivenTab),
      get active() {
        return front();
      },
      at(path) {
        const tab = tabs.list().find((one) => one.path === path);
        return tab === undefined ? undefined : drivenTab(tab);
      },
      async open(path) {
        if (!(await local.open(path))) return false;
        await agree();
        return true;
      },
    },
    get controller() {
      return front()?.controller ?? controllerOf(null);
    },
    get server() {
      const agents = running.link.now?.agents;
      return agents?.on === true
        ? { running: true as const, url: agents.url }
        : { running: false as const };
    },
    inside,
    agree,
  };
}
