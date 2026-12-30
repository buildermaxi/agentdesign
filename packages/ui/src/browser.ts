import {
  type BridgeApi,
  type CachedFontFace,
  type ChosenImage,
  createCopies,
  type HostList,
  hostListPath,
  imagePath,
  type MainActionId,
  type MainMessage,
  MAX_TABS,
  missingImagesPath,
  parseMainMessage,
  readMissingImages,
  type RendererMessage,
  type SharedClientOptions,
  type SharedDocument,
  type SyncClient,
  type Timers,
} from "@opendesign/core";
import { signal } from "@preact/signals";
import { h, render } from "preact";
import { type Renderer, type RendererOptions, startRenderer } from "./app.ts";
import { readWork } from "./away-work.ts";
import { ConnectionNotice } from "./connection-notice.tsx";
import type { Capabilities } from "./capabilities.ts";
import {
  copyText,
  type Following,
  followDocument,
  NOT_SHARED,
  randomSuffix,
  trouble,
} from "./following.ts";
import { createShownLinkNotice, linkNotice } from "./link-notice.ts";
import type { PageAccount } from "./home.tsx";
import {
  describeMissing,
  familyCheck,
  installedProbe,
  type MissingFont,
  missingFonts,
} from "./missing-resources.ts";
import { type ResourceUrls, resourcesAt } from "./resources.ts";
import { type Sharing, SharingBar } from "./sharing.tsx";
import { connectDocument } from "./sync.ts";
import { timeAt } from "./time-ago.ts";

/**
 * The renderer in a browser (#266), on the designs of the server that handed out the page: this file
 * is what the app's main process is to the app's window. The tabs, what each shows and what is
 * selected in it are this page's alone; the documents live on the server. The page follows them,
 * whoever changes them, and changes the ones it is the editor of (`createSharedDocument`): what the
 * person does shows at once, and the server answers later.
 */
export type BrowserViewOptions = {
  /**
   * What the addresses of the server begin with: `http://127.0.0.1:7431`, or a project of one that
   * others reach, `https://design.example.com/projects/<id>`.
   */
  base: string;
  container: HTMLElement;
  editor?: RendererOptions["editor"];
  fonts?: RendererOptions["fonts"];
  /** The network, the clock and the fonts of the page by default. */
  connect?: (options: SharedClientOptions) => SyncClient;
  get?: (path: string) => Promise<{ status: number; text: string }>;
  timers?: Timers;
  now?: () => number;
  installed?: (family: string) => boolean;
  /** Tells the IDs of what one view creates from any other's: drawn at random by default. */
  newSuffix?: () => string;
  /** Who signed in, where one does (`remote-page.ts`). */
  account?: PageAccount;
  /** Adds an image to the library of the server, where one takes them from a page (`remote-page.ts`). */
  addImage?: (bytes: Uint8Array<ArrayBuffer>) => Promise<ChosenImage>;
  /** Reads an image of the server, to copy it. */
  readImage?: RendererOptions["readImage"];
  /** Puts what was copied on the clipboard. The page must be the one in use. */
  writeClipboard?: (html: string, text: string) => Promise<void>;
  /**
   * The server refused this page something, or its link stays down, which is all a browser tells of
   * a socket refused: the access may have ended.
   */
  onRefused?: () => void;
};

const BROWSER: Capabilities = { native: false };

/** How often the list of the designs is read again while it is looked at. */
export const FILES_EVERY_MS = 5_000;
/** How long after a change what is missing is looked for: an agent makes many in a row. */
export const EXPLAIN_AFTER_MS = 500;
/** How long the page says that the address was copied. */
const COPIED_MS = 3_000;
/** Why nothing goes from this page to the library of the server, or to its fonts. */
const NO_UPLOAD =
  "this page cannot add images to the library of the server yet. An agent can, and so can the app.";
const NO_DOWNLOAD =
  "this page brings no image of an HTML to the server yet. Paste the image itself, or ask an agent.";
const NO_FONTS =
  "A browser does not list the fonts of this computer. These are the ones the server has.";
/** The MCP endpoint of the server, whatever project the page is of. */
const MCP_PATH = "/mcp";
/** The tabs of this page, for a reload: another tab of the browser has its own. */
const TABS_KEY = "opendesign.tabs";
/** How often it is asked whether the access ended, while the link is down. */
const REFUSED_EVERY_MS = 5_000;

const APP_NAME = "agentdesign";
const EXTENSION = /\.opendesign$/;
const nameOf = (path: string) => (path.split(/[/\\]/).at(-1) ?? path).replace(EXTENSION, "");
const titleOf = (tab: Tab | null) => (tab === null ? APP_NAME : `${tab.name} — ${APP_NAME}`);

type Tab = {
  id: number;
  /** Its file, where it is now. */
  path: string;
  /** Where it was before, renamed or moved while open here: the address may still say so. */
  former: readonly string[];
  name: string;
  following: Following;
  /** The person closed it, and the server has not answered all that was done in it. */
  closing: boolean;
  /** The last word about what is missing, as JSON: said once, unless it changes. */
  explained: string;
};

/** What the page is made of, for a test that plays the person. */
export type BrowserView = {
  readonly renderer: Renderer;
  /** The document shown, `null` on Home or before it came. */
  readonly shown: SharedDocument | null;
  /** Leaving the page may lose something. */
  readonly unsent: boolean;
  abandon(): void;
  /** What a design shown needs was refused, as the access ended. */
  readonly refused: boolean;
  /** The access that had ended is back: what stopped with it goes on. */
  renew(): void;
  /** The access ended: nothing more is asked of the server until `renew`. */
  pause(): void;
};

/**
 * What is in front of a server sends elsewhere who it does not know: that is not followed, and told
 * from an answer.
 */
export async function fetchPage(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; text: string }> {
  const response = await fetch(url, { ...init, redirect: "manual" });
  if (response.type === "opaqueredirect") return { status: 302, text: "" };
  return { status: response.status, text: await response.text() };
}

const refusedImage = (message: string): ChosenImage => ({ ok: false, reason: "failed", message });

async function writeClipboard(view: Window, html: string, text: string): Promise<void> {
  const item = new ClipboardItem({
    "text/html": new Blob([html], { type: "text/html" }),
    "text/plain": new Blob([text], { type: "text/plain" }),
  });
  await view.navigator.clipboard.write([item]);
}

/** Whether a text is selected in the page, or in the field that has the focus: what a copy takes. */
function holdsSelectedText(dom: Document): boolean {
  if (dom.getSelection()?.isCollapsed === false) return true;
  const field = dom.activeElement as Partial<HTMLInputElement> | null;
  return typeof field?.selectionStart === "number" && field.selectionStart !== field.selectionEnd;
}

export function startBrowserView(options: BrowserViewOptions): BrowserView {
  const { container } = options;
  const base = options.base.replace(/\/$/, "");
  /** The same with no origin: `""`, or that of a project. */
  const under = new URL(base).pathname.replace(/\/$/, "");
  const tabsKey = TABS_KEY + under;
  const dom = container.ownerDocument;
  const view = dom.defaultView!;
  const connect = options.connect ?? ((of) => connectDocument(base, of));
  const get = options.get ?? ((path) => fetchPage(base + path));
  const timers: Timers = options.timers ?? {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  const now = options.now ?? (() => Date.now());
  const newSuffix = options.newSuffix ?? randomSuffix;
  const installed = options.installed ?? installedProbe(dom);

  let tabs: Tab[] = [];
  let active: Tab | null = null;
  /** The tab whose document the renderer shows: the active one, once its text came. */
  let shown: Tab | null = null;
  let lastId = 0;
  let faces: readonly CachedFontFace[] = [];
  let copied: string | null = null;
  let copiedTimer: unknown = null;
  let explainTimer: unknown = null;

  // What it holds may not be read without asking the person; another copy takes the page's focus away,
  // and the browser then refuses the write.
  const copies = createCopies<null>({
    read: () => Promise.resolve(null),
    write: options.writeClipboard ?? ((html, text) => writeClipboard(view, html, text)),
  });

  let listener: ((message: unknown) => void) | null = null;
  const tell = (message: MainMessage) => listener?.(message);
  const bridge: BridgeApi = { send: handle, onMessage: (next) => (listener = next) };

  const image = (hash: string) => {
    const scope = shown?.following.shared.client.scope ?? null;
    return scope === null ? "" : under + imagePath(scope, hash);
  };
  const resources: ResourceUrls = { ...resourcesAt(under), image };
  const addImage = options.addImage ?? (() => Promise.resolve(refusedImage(NO_UPLOAD)));
  // --- What the renderer asks ---------------------------------------------------------------------

  function handle(message: RendererMessage): void {
    switch (message.type) {
      case "run-action":
        return run(message.action);
      case "projects-read":
        return void readFiles();
      case "projects-open":
        return open(message.path);
      case "library-read":
        return void readLibrary();
      case "fonts-used":
        // The design may name one downloaded since.
        return void readFonts();
      case "tab-activate":
        return activate(tabs.find(({ id }) => id === message.id) ?? null);
      case "tab-close":
        return close(tabs.find(({ id }) => id === message.id));
      case "tab-move": {
        const moved = tabs.find(({ id }) => id === message.id);
        if (moved === undefined) return;
        tabs = tabs.filter((tab) => tab !== moved).toSpliced(message.index, 0, moved);
        return tellTabs();
      }
      case "layers-copying":
        return copies.began(message.copy, null, message.reads);
      case "layers-copied":
        return void copies
          .finished(message.copy, message.html, message.text)
          .then((outcome) => tell({ type: "layers-written", copy: message.copy, outcome }));
      case "layers-wait":
        return void copies
          .whole(message.copy)
          .then((html) => tell({ type: "layers-whole", id: message.id, html }));
      case "add-image":
        return void addImage(message.bytes as Uint8Array<ArrayBuffer>).then((result) =>
          tell({ type: "image-chosen", id: message.id, result }),
        );
      case "choose-image":
        return tell({ type: "image-chosen", id: message.id, result: refusedImage(NO_UPLOAD) });
      case "resolve-images": {
        const why = options.addImage === undefined ? NO_UPLOAD : NO_DOWNLOAD;
        const results = message.sources.map(() => ({ ok: false as const, message: why }));
        return tell({ type: "images-resolved", id: message.id, results });
      }
      case "font-families-read":
        return tell({
          type: "font-families",
          families: { installed: [], installedError: NO_FONTS, google: [] },
        });
      case "font-add":
        return tell({
          type: "font-added",
          id: message.id,
          result: { ok: false, message: "This page cannot download a font." },
        });
      default:
      // The rest is about files and the app, which a page has not (`Capabilities`), or is said to
      // an app that waits for it.
    }
  }

  function run(action: MainActionId): void {
    switch (action) {
      case "home":
        return activate(null);
      case "close":
        return close(active ?? undefined);
      case "next-tab":
        return step(1);
      case "previous-tab":
        return step(-1);
      case "copy-mcp-url":
        return void copyMcpUrl();
      case "undo":
      case "redo":
        return renderer.history(action);
      default:
    }
  }

  async function copyMcpUrl(): Promise<void> {
    const url = new URL(MCP_PATH, base).href;
    copies.other();
    // It may be refused, or not be there.
    const ok = await Promise.resolve(view.navigator.clipboard)
      .then((clipboard) => clipboard.writeText(url))
      .then(
        () => true,
        () => false,
      );
    copied = ok ? `Copied: ${url}` : `The MCP URL is ${url}`;
    if (copiedTimer !== null) timers.clearTimeout(copiedTimer);
    copiedTimer = timers.setTimeout(() => {
      copied = null;
      tellLink();
    }, COPIED_MS);
    tellLink();
  }

  // --- Tabs ---------------------------------------------------------------------------------------

  /** Shows the design at `path`, in its tab or a new one. */
  function open(path: string): void {
    const there = tabs.find((tab) => tab.path === path);
    if (there === undefined) {
      const added = addTab(path);
      if (added !== null) activate(added);
      return;
    }
    // Asked again, one the server let go is opened again.
    if (there.following.over) there.following.renew();
    activate(there);
  }

  function addTab(path: string): Tab | null {
    if (tabs.length >= MAX_TABS) {
      rememberIn("replace");
      tell({
        type: "status",
        message: `${MAX_TABS} files are open. Close a tab to open another file.`,
      });
      return null;
    }
    const tab: Omit<Tab, "following"> = {
      id: ++lastId,
      path,
      former: [],
      name: nameOf(path),
      closing: false,
      explained: "",
    };
    const made: Tab = Object.assign(tab, { following: follow(tab as Tab) });
    tabs = [...tabs, made];
    return made;
  }

  /** Follows `tab`'s document, shown or not: the tab is up to date when it is picked. */
  function follow(tab: Tab): Following {
    return followDocument({
      id: tab.id,
      path: tab.path,
      connect,
      timers,
      now,
      newSuffix,
      renderer: () => renderer,
      shown: () => tab === shown,
      readWork: () =>
        readWork(async (at) => {
          const { status, text } = await get(at);
          return { status, body: text };
        }),
      onShow() {
        if (tab === active) show(tab);
      },
      onTold() {
        if (tab.following?.late || lostAccess(tab)) refused();
        if (tab !== active) return;
        tellSharing();
        tellLink();
      },
      onBack: explainSoon,
      onChanged: explainSoon,
      onAnswered: () => closeAnswered(tab),
      onState({ path }) {
        if (path !== tab.path) goWith(tab, path);
        else if (tab === active) tellLink();
      },
    });
  }

  const lostAccess = ({ following }: Tab) => {
    const status = following?.shared.client.status;
    return status?.state === "failed" && status.reason === "access-ended";
  };

  function retryLink({ following }: Tab): void {
    const { client } = following.shared;
    if (client.status.state === "connecting") client.retry();
  }

  /** All of them have one server. */
  function retryAll(): void {
    if (paused) return;
    for (const tab of tabs) retryLink(tab);
    options.onRefused?.();
    if (active === null) void readFiles();
  }

  let refusedTimer: unknown = null;
  /** Says that the access may have ended, and again as long as the link is down. */
  function refused(): void {
    if (options.onRefused === undefined || refusedTimer !== null) return;
    options.onRefused();
    refusedTimer = timers.setTimeout(() => {
      refusedTimer = null;
      if (tabs.some((tab) => tab.following.late || lostAccess(tab))) refused();
    }, REFUSED_EVERY_MS);
  }

  /** Its file was renamed or moved: the tab goes with it, and a reload finds it there. */
  function goWith(tab: Tab, path: string): void {
    Object.assign(tab, { path, former: [...tab.former, tab.path], name: nameOf(path) });
    tellTabs();
    rememberIn("replace");
    if (tab === active) dom.title = titleOf(tab);
  }

  /** Shows `tab`, or Home with `null`. Only here: neither an agent nor another view is told. */
  function activate(tab: Tab | null, history: "push" | "replace" = "push"): void {
    if (tab !== active) {
      leave();
      active = tab;
      listErrors.clear();
      if (tab !== null) show(tab);
      tellSharing();
    }
    tellTabs();
    lookAtTab();
    rememberIn(history);
    dom.title = titleOf(tab);
    if (tab === null) void readFiles();
  }

  /** Empties the page, what it says included, and keeps what the person was looking at. */
  function leave(): void {
    if (shown !== null) {
      renderer.settle();
      keepView(shown);
    }
    shown = null;
    renderer.leave();
  }

  function keepView(tab: Tab): void {
    tab.following.leave();
    // Not closed by the person: it is said again when the tab comes back.
    if (renderer.said() !== null) tab.explained = "";
  }

  /** Shows the document of `tab`, the active one, as it was left, if it came. */
  function show(tab: Tab): void {
    const { following } = tab;
    if (!following.ready) return;
    if (shown === tab) keepView(tab);
    // First: what is shown asks for its images at the address of this one.
    shown = tab;
    lacked = [];
    following.show();
    void explain();
  }

  /** Closes `tab`: once the server has what was done in it, or once the person gives that up. */
  function close(tab: Tab | undefined): void {
    if (tab === undefined) return;
    if (tab === shown) renderer.settle();
    const { client, unanswered } = tab.following.shared;
    const answering = unanswered && client.status.state === "live" && client.drafts.length === 0;
    if (answering && !tab.closing) {
      // It takes a moment: `closeAnswered` goes on. Asked again meanwhile, the person decides.
      tab.closing = true;
      return;
    }
    tab.closing = false;
    if (
      tab.following.unsent &&
      !view.confirm(`${tab.name} has changes the server did not take. Close it?`)
    ) {
      return;
    }
    const index = tabs.indexOf(tab);
    tabs = tabs.filter((other) => other !== tab);
    if (tab === active) activate(tabs[index] ?? tabs[index - 1] ?? null, "replace");
    else {
      tellTabs();
      rememberIn("replace");
    }
    tab.following.close();
  }

  /** Closes `tab` if it was asked to while it waited for an answer, which came or cannot. */
  function closeAnswered(tab: Tab): void {
    if (!tab.closing) return;
    tab.closing = false;
    close(tab);
  }

  /** The next tab of the bar or the previous one, Home included, around its ends. */
  function step(by: 1 | -1): void {
    const all = [null, ...tabs];
    activate(all.at((all.indexOf(active) + by) % all.length) ?? null);
  }

  function tellTabs(): void {
    tell({
      type: "tabs",
      report: {
        tabs: tabs.map(({ id, name, path }) => ({
          id,
          name,
          path,
          source: null,
          unsaved: false,
          agents: [],
        })),
        active: active?.id ?? null,
        makes: null,
        windowButtons: false,
      },
    });
    tell({ type: "unavailable", actions: tabs.length === 0 ? ["next-tab", "previous-tab"] : [] });
    // The renderer takes its status away with each report.
    tellLink();
  }

  /** The host knows which view the person looks at: at most one of this page. */
  function lookAtTab(): void {
    const focus = dom.visibilityState === "hidden" ? "hidden" : true;
    for (const tab of tabs) {
      tab.following.shared.client.focus(tab === active ? focus : false);
      tab.following.looked(tab === active && focus === true);
    }
  }

  // --- The address and the reload -----------------------------------------------------------------

  const hashOf = (tab: Tab | null) => (tab === null ? "" : `#${encodeURIComponent(tab.path)}`);

  /** The address names the design shown, so Back, a bookmark and a reload find it. */
  function rememberIn(history: "push" | "replace"): void {
    const hash = hashOf(active);
    if (hash !== view.location.hash) {
      const url = `${view.location.pathname}${hash}`;
      if (history === "push") view.history.pushState(null, "", url);
      else view.history.replaceState(null, "", url);
    }
    try {
      view.sessionStorage.setItem(tabsKey, JSON.stringify(tabs.map(({ path }) => path)));
    } catch {
      // Storage may be off or full: a reload then only finds the design of the address.
    }
  }

  function remembered(): string[] {
    try {
      const paths: unknown = JSON.parse(view.sessionStorage.getItem(tabsKey) ?? "[]");
      if (!Array.isArray(paths)) return [];
      return [...new Set(paths.filter((path) => typeof path === "string"))].slice(0, MAX_TABS);
    } catch {
      return [];
    }
  }

  /** The design the address names. */
  function pathInAddress(): string | null {
    try {
      const path = decodeURIComponent(view.location.hash.slice(1));
      return path === "" ? null : path;
    } catch {
      return null;
    }
  }

  function goToAddress(): void {
    const path = pathInAddress();
    if (path === (active?.path ?? null)) return;
    if (path === null) return activate(null, "replace");
    const tab =
      tabs.find((entry) => entry.path === path) ??
      tabs.find(({ former }) => former.includes(path)) ??
      addTab(path);
    // Keep the new tab for reload and replace a former address with its current one.
    if (tab !== null) activate(tab, "replace");
  }

  // --- What the page says -------------------------------------------------------------------------

  /** The error shown about each list that did not come, to take that one away once it does. */
  const listErrors = new Map<HostList, string>();

  /** The state of the link of the active tab, and the address just copied. */
  function tellLink(): void {
    const following = active?.following;
    const name = active?.name ?? "";
    tell({ type: "notice", message: copied });
    if (following === undefined) shownNotice.show(null, null, true);
    else {
      const notice = linkNotice(following, name, {
        server: view.location.host,
        // Who signs in again has all the page: nothing is reconnecting meanwhile.
        // Nothing but the links of its designs says how the server is.
        is: paused ? "asks" : "away",
        away: null,
        trying: false,
      });
      shownNotice.show(String(active!.id), notice, following.link.is === "there");
    }
    const said = following === undefined ? null : trouble(following, name);
    if (said !== null) tell({ type: "status", message: said });
    // Not of another document, whose word went with it.
    else if (troubleTold !== null) tell({ type: "status-gone", message: troubleTold });
    troubleTold = said;
  }

  let troubleTold: string | null = null;
  const shownNotice = createShownLinkNotice();

  const sharing = signal<Sharing>(NOT_SHARED);

  /** Who edits the design shown, and what of the person's it did not take. */
  function tellSharing(): void {
    sharing.value = active?.following.sharing ?? NOT_SHARED;
  }

  const sharingActions = {
    edit: () => active?.following.actions.edit(),
    again: (n: number) => active?.following.actions.again(n),
    keep: (n: number, how: "mine" | "both") => active?.following.actions.keep(n, how),
    keepTheirs: (n: number) => active?.following.actions.keepTheirs(n),
    showOverlap: () => active?.following.actions.showOverlap(),
    discardField: (id: number) => active?.following.actions.discardField(id),
    discard: (ns: readonly number[]) => active?.following.actions.discard(ns),
    copy(text: string) {
      copies.other();
      copyText(view, text);
    },
  };

  /** The access ended: nothing is asked with it again. */
  let paused = false;
  /** The last list was refused, to who may not have it. */
  let noAccess = false;

  /** Reads a list of the server, `undefined` when it does not answer; says so until it does. */
  async function read(list: HostList): Promise<unknown> {
    if (paused) return undefined;
    const answer = await get(hostListPath(list)).catch(() => null);
    noAccess = answer?.status === 401 || answer?.status === 404;
    const elsewhere = answer !== null && answer.status >= 300 && answer.status < 400;
    if (noAccess || elsewhere) refused();
    let value: unknown;
    try {
      if (answer?.status === 200) value = JSON.parse(answer.text);
    } catch {
      // As no answer.
    }
    const error = listErrors.get(list);
    if (value !== undefined && error !== undefined) {
      listErrors.delete(list);
      tell({ type: "status-gone", message: error });
    }
    return value;
  }

  /** Hands a list to the renderer as the app would, once it is checked to be one. */
  function hand(message: unknown): boolean {
    const parsed = parseMainMessage(message);
    if (parsed.ok) tell(parsed.value);
    return parsed.ok;
  }

  function listFailed(list: HostList, what: string): void {
    const message = noAccess
      ? `${what}: your access to them ended.`
      : `${what}: the server does not answer. It is asked again every few seconds.`;
    listErrors.set(list, message);
    tell({ type: "status", message });
  }

  let filesTimer: unknown = null;
  /** The last list handed, to draw nothing again for the same one. */
  let filesTold = "";
  let filesAsked = false;
  /** When the list shown was read: an old one is not to be taken for what the server has. */
  let filesAt: number | null = null;

  /** Reads the designs of the server, then again while Home shows: agents make and change them. */
  async function readFiles(): Promise<void> {
    // One at a time: a large folder may take longer to list than the time between two.
    if (filesAsked) return;
    if (filesTimer !== null) timers.clearTimeout(filesTimer);
    if (dom.visibilityState !== "hidden") {
      filesAsked = true;
      const report = await read("files");
      filesAsked = false;
      if (report !== undefined && handFiles(report)) filesAt = now();
      else if (active === null) {
        const shows = filesAt === null ? "" : `, so these are those of ${timeAt(filesAt)}`;
        listFailed("files", `Could not read the designs${shows}`);
      }
    }
    filesTimer = timers.setTimeout(() => {
      filesTimer = null;
      if (active === null) void readFiles();
    }, FILES_EVERY_MS);
  }

  function handFiles(report: unknown): boolean {
    const text = JSON.stringify(report);
    if (text === filesTold) return true;
    if (!hand({ type: "projects", report, message: null })) return false;
    filesTold = text;
    return true;
  }

  async function readLibrary(): Promise<void> {
    const report = await read("library");
    if (report === undefined || !hand({ type: "library", report, message: null })) {
      listFailed("library", "Could not read the images");
      timers.setTimeout(() => {
        // Only until it answered, or the person went on to something else.
        if (listErrors.has("library") && dom.querySelector(".od-library") !== null)
          void readLibrary();
      }, FILES_EVERY_MS);
    }
  }

  let fontsTold = "";

  async function readFonts(): Promise<void> {
    const found = await read("fonts");
    const text = JSON.stringify(found);
    if (found === undefined || text === fontsTold) return;
    const parsed = parseMainMessage({ type: "fonts", faces: found });
    if (!parsed.ok || parsed.value.type !== "fonts") return;
    fontsTold = text;
    ({ faces } = parsed.value);
    tell(parsed.value);
    explainSoon();
  }

  // --- What is missing ----------------------------------------------------------------------------

  function explainSoon(): void {
    if (explainTimer !== null) timers.clearTimeout(explainTimer);
    explainTimer = timers.setTimeout(() => {
      explainTimer = null;
      void explain();
    }, EXPLAIN_AFTER_MS);
  }

  /** The images the server lacked when last asked, of the document shown. */
  let lacked: readonly string[] = [];

  /** Says which fonts and images of the document shown are missing here, when that changed. */
  async function explain(): Promise<void> {
    const tab = shown;
    const scope = tab?.following.shared.client.scope ?? null;
    if (tab === null || scope === null) return;
    const answer = await get(missingImagesPath(scope)).catch(() => null);
    let images: string[] | undefined;
    try {
      if (answer?.status === 200) images = readMissingImages(JSON.parse(answer.text));
    } catch {
      // As no answer.
    }
    const { document } = tab.following.shared;
    // The next change, or the next link, looks again. Before the fonts are known, all look missing.
    if (images === undefined || shown !== tab || document === null || fontsTold === "") return;
    // One it has again: its element still holds the failure.
    if (lacked.some((hash) => !images.includes(hash))) renderer.reloadImages();
    lacked = images;
    const fonts: MissingFont[] = missingFonts(
      document,
      familyCheck(faces, installed),
      renderer.failedFonts(),
    );
    const message = describeMissing(document, fonts, images);
    const text = message === null ? "" : JSON.stringify(message);
    if (text === tab.explained) return;
    tab.explained = text;
    renderer.say(message);
  }

  // --- Start --------------------------------------------------------------------------------------

  // A file dropped beside what takes one would replace the page by it.
  for (const type of ["dragover", "drop"] as const) {
    dom.addEventListener(type, (event) => {
      if (event.defaultPrevented || event.dataTransfer?.types.includes("Files") !== true) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
    });
  }
  // What the clipboard holds cannot be read here: a text copied since must be known to be there.
  for (const type of ["copy", "cut"] as const) {
    view.addEventListener(type, () => holdsSelectedText(dom) && copies.other(), { capture: true });
  }
  dom.addEventListener("visibilitychange", () => {
    lookAtTab();
    if (dom.visibilityState === "hidden") return;
    // The machine may have slept: a link that is down need not wait for its turn.
    if (!paused) for (const tab of tabs) if (tab.following.link.is === "down") retryLink(tab);
    if (active === null) void readFiles();
  });
  view.addEventListener("focus", () => {
    // Another window, visible too, may have been the one looked at.
    lookAtTab();
    void readFonts();
  });
  view.addEventListener("hashchange", goToAddress);
  // Another network, or the machine woke: a link that seems fine may be dead, and one that waits need not.
  view.addEventListener("online", () => {
    if (paused) return;
    for (const { following } of tabs) following.shared.client.retry();
    if (active === null) void readFiles();
  });

  /** The person said to leave what was not sent. */
  let abandoned = false;
  view.addEventListener("beforeunload", (event) => {
    if (!abandoned && tabs.some(({ following }) => following.unsent)) event.preventDefault();
  });

  // Last: it asks for what it shows as it starts.
  const renderer: Renderer = startRenderer({
    bridge,
    container,
    capabilities: BROWSER,
    ...(options.account === undefined ? {} : { account: options.account }),
    resources,
    timers,
    now,
    ...(options.editor === undefined ? {} : { editor: options.editor }),
    ...(options.fonts === undefined ? {} : { fonts: options.fonts }),
    onSelection: (ids) => shown?.following.shared.client.select(ids),
    // It may name a font or an image that is not here.
    onEdited: explainSoon,
    onFontFailed: explainSoon,
    installed,
    ...(options.readImage === undefined ? {} : { readImage: options.readImage }),
  });
  const bar = dom.createElement("div");
  container.querySelector(".od-stage")?.before(bar);
  render(h(SharingBar, { sharing, actions: sharingActions }), bar);
  const connectionArea = container.querySelector(".od-connection-area");
  if (connectionArea !== null) {
    const notice = { shown: shownNotice, retry: retryAll, details: null, timers };
    render(h(ConnectionNotice, notice), connectionArea);
  }

  const path = pathInAddress();
  const reopen = remembered();
  // A bookmark takes priority over the last background tab of a full session.
  if (path !== null && !reopen.includes(path) && reopen.length === MAX_TABS) reopen.pop();
  for (const previous of reopen) addTab(previous);
  void readFonts();
  if (path !== null) activate(tabs.find((tab) => tab.path === path) ?? addTab(path), "replace");
  else activate(null, "replace");
  return {
    renderer,
    get shown() {
      return shown?.following.shared ?? null;
    },
    get unsent() {
      return tabs.some(({ following }) => following.unsent);
    },
    abandon: () => void (abandoned = true),
    get refused() {
      return tabs.some(lostAccess);
    },
    renew() {
      paused = false;
      for (const tab of tabs) {
        if (lostAccess(tab)) tab.following.renew();
        else retryLink(tab);
      }
      tellSharing();
      tellLink();
      renderer.reloadImages();
      renderer.reloadFonts();
      void readFonts();
      if (active === null) void readFiles();
    },
    pause() {
      paused = true;
      tellLink();
      for (const { following } of tabs) following.shared.client.pause();
    },
  };
}
