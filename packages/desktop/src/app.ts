import {
  createCopies,
  environmentName,
  BUILD_VERSION,
  type AgentClient,
  type AgentServerStatus,
  connectSnippet,
  EXPORT_EXTENSIONS,
  type ExportFormat,
  type ExportOutcome,
  firstRequest,
  type ExportRequest,
  type InstalledFonts,
  type HostList,
  type MainActionId,
  parseRendererMessage,
  type GivenCode,
  type PlaceText,
  type Platform,
  projectName,
  type RendererActionId,
  type RendererMessage,
  type RunnableActionId,
  SERVER_COMMANDS,
  type SetupText,
  TAB_BAR_HEIGHT,
  type TabSource,
  type TabsReport,
  WINDOW_COLORS,
} from "@opendesign/core";
import { DEFAULT_PORT } from "@opendesign/mcp";
import {
  APP_DATA,
  type HostIdentity,
  isBundlePath,
  libraryFiles,
  createInvitationClient,
  lookAtServer,
  readRemoteAddress,
  type RemoteAddress,
  remoteAddress,
  renderResources,
  THUMBNAIL_MAX_RATIO,
  THUMBNAIL_SIDE,
} from "@opendesign/server";
import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  safeStorage,
  session,
  shell,
  systemPreferences,
  type UtilityProcess,
  utilityProcess,
  type WebContents,
  WebContentsView,
} from "electron";
import { lstat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { TO_MAIN, TO_RENDERER } from "./channels.ts";
import { createCloseGate } from "./close-gate.ts";
import { createCredentials } from "./credentials.ts";
import { createFileActions, type FileActions } from "./file-actions.ts";
import { menuActions, menuTemplate } from "./menu.ts";
import { createNextPage } from "./next-page.ts";
import { createPageChannel, type PageChannel } from "./page-channel.ts";
import { createPageLinks, type PageLinks } from "./page-links.ts";
import { createPageRequests, NO_ANSWER, PAUSED } from "./page-requests.ts";
import { createPlaceAgents } from "./place-agents.ts";
import { createPlacesStore } from "./places-store.ts";
import {
  createPlaces,
  type Equipment,
  type LinkEvents,
  type Place,
  type Places,
  type PlaceState,
} from "./places.ts";
import {
  createRenderWindow,
  RENDER_PARTITION,
  RENDER_SCHEME,
  type RenderWindow,
} from "./render-window.ts";
import {
  documentUrl,
  placeOrigin,
  RENDERER_ORIGIN,
  RENDERER_URL,
  rendererHandler,
  SCHEME,
} from "./renderer-protocol.ts";
import { createRemoteLink } from "./remote-link.ts";
import { createServerLink, isLocalAddress, type Reached, type ServerLink } from "./server-link.ts";
import { createTabs, type Tab, type TabPage, type Tabs, type TabState } from "./tabs.ts";
import { createSettingsStore } from "./settings-store.ts";
import { createShownHistory } from "./shown-history.ts";
import type { Vault } from "./token-store.ts";

/** The one permission granted, to the renderer's page alone: listing the installed fonts. */
export const GRANTED_PERMISSION = "local-fonts";

/** How long the tab bar waits to show that a save or a working mark began or ended. */
const TABS_REPORT_MS = 100;

/** How long Home waits for what the other places have, as several answer. */
const LISTS_MS = 50;
/** How long Home waits to list its files again: one list for a burst of thumbnails. */
const HOME_LIST_MS = 250;

/** The most times a page is reloaded after crashing, before it is left as is. */
const MAX_CRASH_RELOADS = 3;

/** The ID of the menu item that copies the MCP URL. */
export const COPY_MCP_URL_ITEM = "copy-mcp-url";

export type AppOptions = {
  /** The folder holding `preload.cjs` and `renderer/`. */
  distDir: string;
  /** The file to open at launch, or `null`. */
  file: string | null;
  /**
   * `--join`: the address of a server of this machine to join instead of starting one, or a project of
   * one elsewhere, which Home then lists first, whatever it listed last.
   */
  join?: string | null;
  /** Keeps the tokens of the servers elsewhere: the system's keeper of secrets unless given (tests). */
  vault?: Vault;
  /**
   * Whether to join the server someone started on this window's MCP port: the system's dialog asks
   * unless given.
   */
  askToJoin?: (identity: HostIdentity, origin: string) => Promise<boolean>;
  /** Starts the process of the window's own server: `app-server.mjs` unless given (tests). */
  startServer?: () => UtilityProcess;
  /** See `SETTLE_TIMEOUT_MS`. */
  settleTimeoutMs?: number;
  /** The app's data folder: its own, `APP_DATA`, among those of the system unless given (tests). */
  dataDir?: string;
  /** The MCP server's port, `DEFAULT_PORT` unless given. `0` lets the system pick one (tests). */
  mcpPort?: number;
  /**
   * The image library's folder: `assets/` in the app's data folder unless given. Tests give a
   * temporary one, so they never touch the real library.
   */
  assetsDir?: string;
  /**
   * Picks the image file the properties panel's Replace adds to the library: the system's open
   * dialog unless given. The smoke test gives a file of its own. `null`: nothing was picked.
   */
  pickImageFile?: () => Promise<string | null>;
  /**
   * The Google Fonts cache's folder: `fonts/` in the app's data folder unless given. Tests give a
   * temporary one.
   */
  fontsDir?: string;
  /**
   * Where Google Fonts families are downloaded from: Google's CSS API and font files unless
   * given. The smoke test gives a local stand-in.
   */
  googleFonts?: { cssUrl: string; fileOrigins: readonly string[] };
  /**
   * Picks where Export Bundle writes, `suggested` first: the system's save dialog unless given.
   * The smoke test gives a path of its own. `null`: nothing was picked.
   */
  chooseBundlePath?: (suggested: string) => Promise<string | null>;
  /**
   * Picks where Export… writes, `suggested` first, or the folder of several images: the system's
   * dialogs unless given. `null`: nothing was picked.
   */
  chooseExportPath?: (suggested: string, format: ExportFormat) => Promise<string | null>;
  chooseExportFolder?: (current: string) => Promise<string | null>;
  /**
   * Picks where an opened bundle's design goes when `suggested`, next to the bundle, is taken
   * (`problem` says why): the system's save dialog unless given. `null`: nothing was picked.
   */
  chooseDesignPath?: (suggested: string, problem: string) => Promise<string | null>;
  /**
   * Picks where Move to… and Save a Copy… put a design, `suggested` first: the system's save dialog
   * unless given. `null`: nothing was picked.
   */
  chooseFilePath?: (suggested: string, title: string) => Promise<string | null>;
  /**
   * Home's projects folder until another is picked (#166): `~/Documents/agentdesign` unless given.
   * Tests give a temporary one.
   */
  projectsDir?: string;
  /** Home's record (`projects.json` in the app's data folder unless given). */
  projectsRecord?: string;
  /** The thumbnails' cache: `thumbnails/` in the app's data folder unless given. */
  thumbnailsDir?: string;
  /** Moves a file to the Trash: `shell.trashItem` unless given (the smoke test). */
  trashItem?: (path: string) => Promise<void>;
  /** Picks another projects folder: the system's folder dialog unless given. `null`: none. */
  chooseProjectsFolder?: (current: string) => Promise<string | null>;
  /**
   * Lets the window be larger than the screen, which macOS otherwise shrinks it to. The smoke test
   * does: its checks count on the window's size, whatever the machine's screen.
   */
  largerThanScreen?: boolean;
};

/** What a bundle is saved as. */
const BUNDLE_FILTERS = [{ name: "agentdesign bundle", extensions: ["zip"] }];

/** What a person exports to, by its format. */
const EXPORT_NAMES: Readonly<Record<ExportFormat, string>> = {
  png: "PNG image",
  jpeg: "JPEG image",
  webp: "WebP image",
  pdf: "PDF document",
};

/** The image types the Replace dialog offers: those the library accepts. */
const IMAGE_FILTERS = [
  { name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "avif", "gif"] },
];

/** A page of the renderer: the window's own, or an open document's. */
type Page = {
  /** Where all that is asked in it goes: that of its document, or what Home lists for the window's own. */
  readonly place: Place;
  /** Its own: only the page loaded from there is heard. */
  origin: string;
  contents: WebContents;
  channel: PageChannel;
  links: PageLinks;
  /** The actions its page says may run now. */
  available: ReadonlySet<RunnableActionId>;
};

/** An open document's page, laid out below the tab bar. */
export type DocumentPage = Page & { view: WebContentsView };
type LoadingPage = {
  page: DocumentPage;
  /** It has a tab: the document it shows, and who hears what it says of it. */
  shows(path: string, onState: (state: TabState) => void): void;
  isCrashed(): boolean;
  destroy(): void;
};

export type RunningApp = {
  /** Its own page shows the tab bar and Home. */
  window: BrowserWindow;
  /** The open documents. */
  tabs: Tabs<DocumentPage, Place>;
  /** Where designs are: this machine, and the projects elsewhere the window has now. */
  places: Pick<Places, "local" | "home" | "all" | "lists" | "mark">;
  /** The page the window shows: the active tab's, or the window's own on Home. */
  readonly page: WebContents;
  /** The server of what the window shows. */
  readonly link: ServerLink;
  /** The hidden render window that `screenshot` captures in. */
  renderer: RenderWindow;
  /** Opens a design of this machine, or a bundle (extracted next to it first), as File › Open does. */
  openPath(path: string): Promise<boolean>;
  /** Export Bundle: the open design and its images, to where `chooseBundlePath` says. */
  exportBundle(): Promise<void>;
};

/** The file to open from the command line: the first argument that is not a switch. */
export function fileFromArgs(args: readonly string[], cwd: string): string | null {
  const file = args.find((arg) => arg !== "" && !arg.startsWith("-"));
  return file === undefined ? null : resolve(cwd, file);
}

/** The server `--join=<address>` asks to join, or `null`. */
export function joinFromArgs(args: readonly string[]): string | null {
  const asked = args.find((arg) => arg.startsWith("--join="));
  return asked === undefined ? null : asked.slice("--join=".length);
}

const data = (name: string) => join(app.getPath("userData"), name);

/**
 * Starts the app: one window, its documents in tabs. Call it before the app is ready: it registers the
 * renderer's scheme, which Electron only accepts then.
 */
export async function startApp(options: AppOptions): Promise<RunningApp> {
  // Before anything reads them. On a Mac, Electron takes the name of the keychain's entry from it as it gets
  // ready: another one would leave the sign-ins that are kept unread.
  app.setName("agentdesign");
  app.setPath("userData", options.dataDir ?? join(app.getPath("appData"), APP_DATA));
  // Each is standard, so its pages have an origin of their own: what they load is `'self'`. The
  // renderer's reads of a view go to its own origin too, with `fetch` (`rendererHandler`).
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: RENDER_SCHEME, privileges: { standard: true, secure: true } },
  ]);
  app.enableSandbox();
  await app.whenReady();
  // What a person reads in the menus. The Dock and the menu bar have the bundle's (`scripts/dmg.ts`).
  if (process.platform === "darwin") app.setName("AgentDesign");
  const settings = createSettingsStore(data("settings.json"));
  // The window's pages and its own color follow it, as they follow the system.
  nativeTheme.themeSource = settings.now.appearance;
  // The Dock's on a Mac, the window's elsewhere.
  const icon = join(options.distDir, "icon.png");
  app.dock?.setIcon(icon);

  const assets = options.assetsDir ?? data("assets");
  const fonts = options.fontsDir ?? data("fonts");
  const renderer = createRenderWindow({
    session: session.fromPartition(RENDER_PARTITION),
    // Only read here: the server's process keeps them.
    resources: renderResources(libraryFiles(assets), fonts),
  });

  protocol.handle(
    SCHEME,
    rendererHandler(join(options.distDir, "renderer"), {
      server(id) {
        const place = id === null ? places.home : places.byId(id);
        return place?.link.now?.client ?? null;
      },
      listed: (place, hash) => places.lists.thumbnail(place, hash),
    }),
  );
  const defaultSession = session.defaultSession;
  // Every permission is refused but one: the window's own page may list the installed fonts.
  let windowContents: WebContents | null = null;
  const granted = (
    contents: WebContents | null,
    permission: string,
    requestingUrl: string | undefined,
  ) =>
    permission === GRANTED_PERMISSION &&
    contents !== null &&
    contents === windowContents &&
    requestingUrl !== undefined &&
    requestingUrl.startsWith(`${RENDERER_ORIGIN}/`);
  defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    granted(contents, permission, details.requestingUrl),
  );
  defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(granted(contents, permission, details.requestingUrl)),
  );

  const platform: Platform = process.platform === "darwin" ? "mac" : "other";
  const webPreferences = {
    preload: join(options.distDir, "preload.cjs"),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    spellcheck: false,
  };
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    enableLargerThanScreen: options.largerThanScreen ?? false,
    title: "agentdesign",
    icon,
    // Shown until the page paints. The page itself follows the system on its own.
    backgroundColor: windowColor(),
    // The tab bar is the title bar on a Mac, beside the window's buttons. Elsewhere, the system's
    // title bar stays, the tab bar below it.
    ...(platform === "mac"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 19 } }
      : {}),
    webPreferences,
  });
  windowContents = window.webContents;
  // The title is the active file's name, set by the main process; the page does not change it.
  window.on("page-title-updated", (event) => event.preventDefault());

  // --- The pages ----------------------------------------------------------------------------------

  // Set once the menu is: the pages' first messages come later.
  let menu: MenuControl | undefined;
  /** The pages the main process listens to, by what sends their messages. */
  const openPages = new Map<WebContents, { page: Page; receive: Receive }>();
  /** What cannot run on what shows: every page is told, those made later too. */
  let unavailable: MainActionId[] = [];
  type Receive = (message: RendererMessage) => void;

  /**
   * Starts listening to the page `contents`. `reload` loads it again after a crash, if it is to be. `own`:
   * what of its messages is not every page's.
   */
  function addPage(
    of: Pick<Page, "place" | "origin" | "contents">,
    reload: () => void,
    own: Receive,
  ): Page {
    const { contents } = of;
    const channel = createPageChannel(
      (message) => {
        if (contents.isDestroyed() || contents.isCrashed()) return false;
        contents.send(TO_RENDERER, message);
        return true;
      },
      options.settleTimeoutMs === undefined ? {} : { timeoutMs: options.settleTimeoutMs },
    );
    const links = createPageLinks({
      open: (events) => page.place.link.now?.client.open(events) ?? null,
      send: channel.send,
    });
    const page: Page = {
      // The window's own page has that of Home as it is then.
      get place() {
        return of.place;
      },
      origin: of.origin,
      contents,
      channel,
      links,
      available: new Set(),
    };
    openPages.set(contents, { page, receive: own });
    contents.once("destroyed", () => {
      openPages.delete(contents);
      channel.gone();
      copies.gone(page);
      links.close();
    });
    channel.tell({ type: "unavailable", actions: unavailable });
    guardPage(contents, reload, () => {
      channel.gone();
      copies.gone(page);
      links.close();
    });
    return page;
  }

  function tellEveryPage(message: Parameters<PageChannel["tell"]>[0]): void {
    for (const { page } of openPages.values()) page.channel.tell(message);
  }

  /** The pages of a place, one that waits for its tab included, and the window's own while Home lists it. */
  const pagesOf = (place: Place): Page[] =>
    [...openPages.values()].flatMap(({ page }) => (page.place === place ? [page] : []));

  /** What lasts of a place, for a page of it. */
  function tellPlace(page: Page): void {
    page.channel.tell({ type: "notice", message: page.place.notice });
    page.channel.tell({ type: "fonts", faces: page.place.fonts });
    tellConnection(page);
  }

  /** What each page was last told of its server. */
  const connectionTold = new WeakMap<Page, string>();
  function tellConnection(page: Page): void {
    // Home says it in the place of its cards.
    if (page === windowPage) return;
    const { connection } = page.place;
    const text = JSON.stringify(connection);
    if (connectionTold.get(page) === text) return;
    connectionTold.set(page, text);
    page.channel.tell({ type: "connection", connection });
  }

  /** The copies of layers whose images a page still reads (#118): they may be pasted in any other. */
  const copies = createCopies<Page>({
    async read() {
      for (const item of await clipboard.read()) {
        if (!item.types.includes("text/html")) continue;
        // oxlint-disable-next-line no-await-in-loop -- the first one is the only one
        const html = await item.getType("text/html");
        return typeof html === "string" ? html : html instanceof Blob ? html.text() : "";
      }
      return "";
    },
    write: (html, text) =>
      clipboard.write([new ClipboardItem({ "text/html": html, "text/plain": text })]),
  });

  /** What any page may say. */
  function receive({ page, receive: own }: { page: Page; receive: Receive }, raw: unknown): void {
    const parsed = parseRendererMessage(raw);
    if (!parsed.ok) return;
    const message = parsed.value;
    switch (message.type) {
      case "ready":
        page.channel.ready();
        return own(message);
      case "settled":
        return page.channel.settled(
          message.id,
          message.lost === null ? null : { message: message.lost, last: message.last },
        );
      case "run-action":
        // Chosen on a page that no longer shows, it was for what that one showed.
        if (page === windowPage || page === shownPage()) menu?.run(message.action);
        return;
      case "availability":
        page.available = new Set(message.available);
        if (page === keysPage()) menu?.setAvailable(page.available);
        return;
      case "layers-copying":
        return copies.began(message.copy, page, message.reads);
      case "layers-copied":
        return void copies
          .finished(message.copy, message.html, message.text)
          .then((outcome) =>
            page.channel.send({ type: "layers-written", copy: message.copy, outcome }),
          );
      case "layers-wait":
        return void copies
          .whole(message.copy)
          .then((html) => page.channel.send({ type: "layers-whole", id: message.id, html }));
      case "copy-snippet":
        return void copySnippet(message.client, message.form, page);
      case "agent-setup":
        page.place.agents.setups.end(message.agent);
        return sendAgents(shownPage());
      case "agents-client":
        agentsClient = message.client;
        return sendAgents(shownPage());
      default:
        return own(message);
    }
  }

  ipcMain.on(TO_MAIN, (event, message: unknown) => {
    // Only the app's own pages, each loaded from its origin, may talk to the main process.
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null) return;
    const from = openPages.get(event.sender);
    if (from?.page.origin === undefined || !frame.url.startsWith(`${from.page.origin}/`)) return;
    receive(from, message);
  });

  /** The area below the tab bar, where a document's page shows. */
  function layOut(view: WebContentsView): void {
    const { width, height } = window.getContentBounds();
    view.setBounds({
      x: 0,
      y: TAB_BAR_HEIGHT,
      width,
      height: Math.max(0, height - TAB_BAR_HEIGHT),
    });
  }

  const nextPage = createNextPage<LoadingPage, Place>({
    load: loadDocumentPage,
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
  });
  // A page outlives its window until it is closed.
  window.once("closed", () => nextPage.close());

  /** A page of a document of `place`, which starts to load. */
  function loadDocumentPage(place: Place): LoadingPage {
    // It loads behind what the person is doing (Home, a design as an agent opens another): it takes the
    // keys once it shows (`focusShown`), never by loading.
    const view = new WebContentsView({
      webPreferences: { ...webPreferences, focusOnNavigation: false },
    });
    const contents = view.webContents;
    view.setBackgroundColor(windowColor());
    view.setVisible(false);
    layOut(view);
    let at = "";
    let onState: ((state: TabState) => void) | null = null;
    const load = () => void contents.loadURL(documentUrl(place.id)).catch(() => undefined);
    /**
     * After a crash. Chromium gives the keys to a page as it starts to load again, hidden or not, and what the
     * person was typing elsewhere would end there: only one out of the window cannot take them (#104).
     */
    const reload = () => {
      // One that waits for its tab is replaced instead.
      if (at === "" || window.isDestroyed()) return;
      if (page === keysPage()) return load();
      window.contentView.removeChildView(view);
      load();
      window.contentView.addChildView(view);
    };
    const of = { place, origin: placeOrigin(place.id), contents };
    const page: Page = addPage(of, reload, (message) => {
      switch (message.type) {
        case "ready":
          // A page loaded again shows no panel.
          return sendAgents(page);
        case "link-open":
        case "link-text":
        case "link-close":
          return page.links.receive(message);
        case "document-state":
          if (message.path !== at) {
            at = message.path;
            // For the page loaded again: it is about the file where it is now.
            page.channel.tell({ type: "document", path: at });
          }
          return onState?.(message);
        case "reconnect":
          if (place.at !== null) void places.tryNow(place.at.origin);
          return;
        case "connection-details":
          if (place.at !== null && page === shownPage()) showServer(place.at.origin);
          return;
        case "export-nodes": {
          const { id, request } = message;
          void exportFrom(page, request).then((outcome) =>
            page.channel.send({ type: "exported", id, outcome }),
          );
          return;
        }
        case "choose-image":
        case "add-image":
        case "resolve-images":
        case "fonts-used":
        case "font-families-read":
        case "font-add":
        case "library-read":
        case "library-delete":
        case "library-empty":
          place.requests.receive(message, page.channel.send);
          return;
        default:
      }
    });
    tellPlace(page);
    load();
    return {
      page: Object.assign(page, { view }),
      shows(path, listener) {
        at = path;
        onState = listener;
        // The window may have another size, or be dark, since this page began to load.
        layOut(view);
        view.setBackgroundColor(windowColor());
        // In the window from here only, not while it waits: out of it, it draws nothing. Chromium answers one
        // more view there with a move of the mouse to the page in front, which ends the drag of a test's own
        // events. On Linux it sends none while a button is really held: a person's drag goes on (#103).
        window.contentView.addChildView(view);
        // Chromium takes a page for visible until it was shown once and hidden: it would paint for nobody, tell
        // the server that the person looks at it, and place its camera on what an agent has not drawn yet.
        // Nothing is painted between the two.
        view.setVisible(true);
        view.setVisible(false);
        page.channel.tell({ type: "document", path });
      },
      isCrashed: () => contents.isDestroyed() || contents.isCrashed(),
      destroy() {
        openPages.delete(contents);
        page.channel.gone();
        copies.gone(page);
        page.links.close();
        if (!window.isDestroyed()) window.contentView.removeChildView(view);
        // A view's page outlives its view and its window until it is closed.
        if (!contents.isDestroyed()) contents.close();
      },
    };
  }

  /** Exports nodes of the document `page` shows. The page is always answered: it waits for it. */
  async function exportFrom(page: Page, request: ExportRequest): Promise<ExportOutcome> {
    try {
      const tab = tabs.list().find((open) => open.page === page);
      return await fileActions.exportNodes(tab?.id ?? -1, request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: "failed", message };
    }
  }

  /** The page of a document's tab. Shown by `onShow`. */
  function createDocumentPage(
    { place, path }: { place: Place; path: string },
    byAgent: boolean,
    onState: (state: TabState) => void,
  ): TabPage<DocumentPage> {
    // An agent's file leaves the page that waits to what the person opens.
    const { page, shows, destroy } = byAgent ? loadDocumentPage(place) : nextPage.take(place);
    shows(path, onState);
    const { settle, release } = page.channel;
    // What is said of a design behind a question to sign in shows beside that one.
    const seen = () => (tabs.active?.page === page && asking !== null ? [windowPage] : []);
    return {
      page,
      settle,
      release,
      report(message) {
        for (const { channel } of [page, ...seen()]) channel.report(message);
      },
      withdraw(message) {
        for (const { channel } of [page, windowPage]) channel.withdraw(message);
      },
      destroy,
    };
  }

  const reloadWindow = () => void windowContents.loadURL(RENDERER_URL).catch(() => undefined);
  const own = {
    get place() {
      return places.home;
    },
    origin: RENDERER_ORIGIN,
    contents: windowContents,
  };
  const windowPage: Page = addPage(own, reloadWindow, (message) => {
    switch (message.type) {
      case "ready":
        // A page loaded again has no field left. It took the keys as it loaded, and cannot be out of the window
        // meanwhile as a design's is: they go back to the design in front.
        if (editedTab === null) focusShown();
        else endTabEdit();
        tabsSent = "";
        reportTabs();
        // Its search field is empty, and it was told nothing.
        [searches, listsSent] = [false, ""];
        watchPlaces();
        sendAgentsStatus();
        return sendAgents(windowPage);
      case "installed-fonts":
        installed = message.result;
        // The servers elsewhere have their own.
        return places.local.link.installedFonts(message.result);
      case "sign-in":
        return places.signIn(message.id, message.token);
      case "sign-out":
        return void places.signOut(message.origin);
      case "place-open":
        leaveSettings();
        // Home lists it already: it shows all the same.
        places.goTo(message.place);
        return void tabs.activate(null);
      case "places-search":
        searches = message.on;
        return watchPlaces();
      case "place-design":
        return places.openDesign(message.place, message.path);
      case "environment-mark": {
        const { origin, label, pinned } = message;
        return places.mark(origin, { label, pinned });
      }
      case "place-copy":
        return void copyPlace(message.what);
      case "server-guide":
        return void shell.openExternal(SERVER_GUIDE).catch(() => status(NO_BROWSER));
      case "server-look":
        return void places.tryNow(message.origin);
      case "server-pause":
        return places.pause(message.origin);
      case "online":
        return onWake();
      case "server-remove":
        return void places.remove(message.origin);
      case "server-code": {
        const { type: _, ask, use, ...given } = message;
        return void answerCode(ask, use, given);
      }
      case "open-palette":
        toRenderer("command-palette");
        return focusShown();
      case "settings-close":
        return closeSettings();
      case "swipe":
        // Asked each time: the person may change it while the app runs.
        if (platform !== "mac" || !systemPreferences.isSwipeTrackingFromScrollEventsEnabled())
          return;
        return swiped(message.to);
      case "appearance":
        settings.change({ appearance: message.appearance });
        nativeTheme.themeSource = message.appearance;
        return tellSettings();
      case "tab-activate":
        leaveSettings();
        tabs.activate(message.id);
        // The click gave the focus to the tab bar's page.
        return focusShown();
      case "tab-close":
        return void tabs.close(message.id);
      case "tab-move":
        return tabs.move(message.id, message.index);
      case "tab-edit":
        return editTabName(message.id);
      case "tab-rename":
        // The bar may have opened another tab's field since.
        if (editedTab === message.id) endTabEdit();
        if (message.name !== null) void fileActions.rename(message.id, message.name);
        return;
      default:
        places.home.requests.receive(message, windowPage.channel.send);
    }
  });
  /** Where what the window shows is: the place of the tab in front, or what Home lists. */
  const front = (): Place => tabs.active?.place ?? places.home;
  /**
   * What the place in front asks of the person, in the place of its design: the tabs of that place are
   * closed to who is no longer let in, and those of the others go on.
   */
  function askedInFront(): Extract<PlaceState, { is: "asks" }> | null {
    // Settings show whatever is asked: one may sign in there too.
    if (settingsOver !== null) return null;
    const { state } = front();
    return state.is === "asks" ? state : null;
  }
  const shownPage = (): Page =>
    askedInFront() === null ? (tabs.active?.page ?? windowPage) : windowPage;
  /** The tab whose name is edited in the bar: the window's own page has the keys until it ends. */
  let editedTab: number | null = null;
  /** The page the keys go to, and the menu's actions with them. */
  const keysPage = (): Page => (editedTab === null ? shownPage() : windowPage);
  const status = (message: string) => shownPage().channel.report(message);

  /**
   * Tells `message` of a place: on what shows if it is of this one, else on each of its pages, for when
   * they show. Never on another's.
   */
  function reportOf(place: Place, message: string): void {
    const shown = shownPage();
    for (const page of shown.place === place ? [shown] : pagesOf(place)) {
      page.channel.report(message);
    }
  }

  /** A project of a server, by what the person calls it. */
  const sourceText = ({ name, origin }: Pick<TabSource, "name" | "origin">): string =>
    `${name}, on ${environmentName(places.servers.list(), origin)}`;

  /** The same of what the person did there: with no page of it left, on what shows, with where it was. */
  function tellOf(place: Place, message: string): void {
    const hasPage = windowPage.place === place || tabs.list().some((tab) => tab.place === place);
    if (hasPage) return reportOf(place, message);
    const source = sourceOf(place);
    const machine =
      places.report().machine.label ?? (platform === "mac" ? "This Mac" : "This computer");
    status(`${source === null ? machine : sourceText(source)}: ${message}`);
  }

  // --- Settings -----------------------------------------------------------------------------------

  /** The Settings screen, while it shows: the window's own page has it, over the tab to go back to. */
  let settingsOver: { tab: number | null } | null = null;
  function tellSettings(server?: string): void {
    noteShown();
    windowPage.channel.tell({
      type: "settings",
      settings: settingsOver === null ? null : settings.now,
      ...(server === undefined ? {} : { server }),
    });
  }

  /** Shows the Settings screen, or leaves it. */
  function toggleSettings(): void {
    if (settingsOver !== null) closeSettings();
    else openSettings();
  }
  /** Shows what Settings have of a server, over the design that asks. */
  function showServer(origin: string): void {
    if (settingsOver === null) openSettings(origin);
  }

  /** `server`: the one the person wants to see there. */
  function openSettings(server?: string): void {
    if (editedTab !== null) endTabEdit();
    const tab = tabs.active?.id ?? null;
    settingsOver = { tab };
    // A document's page would hide it.
    tabs.activate(null);
    tellSettings(server);
    showAsked();
    // Asked afresh for who looks at them.
    places.servers.watch(false);
    watchPlaces();
    focusShown();
  }

  /** Takes the Settings screen away, for the tab that shows next. */
  function leaveSettings(): void {
    if (settingsOver === null) return;
    settingsOver = null;
    tellSettings();
    showAsked();
    watchPlaces();
  }

  /** What Home searches in: every place, `true` while something is typed in its field. */
  let searches = false;
  /** The servers are looked at while Home or the Settings say how they are, and searched in from Home alone. */
  function watchPlaces(): void {
    const isHome = tabs.active === null && settingsOver === null;
    places.servers.watch(isHome || settingsOver !== null);
    places.lists.search(isHome && searches);
    sendLists();
  }

  let listsSent = "";
  let listsTimer: ReturnType<typeof setTimeout> | undefined;
  /** Sends Home what the other places have: once for a burst of answers. */
  function sendLists(): void {
    listsTimer ??= setTimeout(tellLists, LISTS_MS);
  }
  function tellLists(): void {
    clearTimeout(listsTimer);
    listsTimer = undefined;
    if (window.isDestroyed()) return;
    const lists = places.lists.report();
    const text = JSON.stringify(lists);
    if (text === listsSent) return;
    listsSent = text;
    windowPage.channel.send({ type: "place-lists", lists });
  }

  /** The same, back to what the window showed. */
  function closeSettings(): void {
    const back = settingsOver?.tab ?? null;
    leaveSettings();
    if (back !== null) tabs.activate(back);
  }

  // --- Back and Forward (#111) --------------------------------------------------------------------

  const shownHistory = createShownHistory<number | "home" | "settings">(
    (step) => typeof step === "string" || tabs.list().some(({ id }) => id === step),
  );
  /**
   * Adds what the window shows. Home is one step whatever it lists: that is chosen in it, and Back changes
   * no choice. A design behind the question of its server is one too, as its tab is still in front.
   */
  function addShown(): void {
    if (window.isDestroyed()) return;
    shownHistory.shows(settingsOver === null ? (tabs.active?.id ?? "home") : "settings");
    sendUnavailable();
  }
  /** The same once all of a change is done: Settings are shown over Home, and leave it for a tab. */
  function noteShown(): void {
    queueMicrotask(addShown);
  }

  /** Shows what Back or Forward goes to, as a click on its tab does. */
  function goThrough(by: -1 | 1): void {
    addShown();
    const step = shownHistory.go(by);
    if (step === null) return;
    // The click leaves the field over a tab's name, which renames.
    if (editedTab !== null) endTabEdit();
    if (step === "settings") return toggleSettings();
    leaveSettings();
    tabs.activate(step === "home" ? null : step);
    focusShown();
  }

  /** A swipe runs what its menu item would, when it would. */
  function swiped(to: "back" | "forward"): void {
    if (keysPage().available.has(to) && !unavailable.includes(to)) menu?.run(to);
  }
  // Three fingers, anywhere in the window. Left is Back, as Chromium has it for its own windows.
  window.on("swipe", (_event, direction) => {
    if (direction === "left") swiped("back");
    if (direction === "right") swiped("forward");
  });

  // --- The server ---------------------------------------------------------------------------------

  const trashItem = options.trashItem ?? ((path: string) => shell.trashItem(path));

  /** Tells the page of a design whether it is the one the window shows, in sight or not. */
  const tellInFront = (page: Page) =>
    page.channel.tell({ type: "in-front", is: page === shownPage() });

  /** The place asking in front of the design in front, `null` while none is. */
  let asking: Place | null = null;
  /** Shows what the place in front asks of the person, or the design again once it no longer does. */
  function showAsked(): void {
    if (window.isDestroyed()) return;
    const asked = askedInFront();
    const place = asked === null ? null : front();
    const at = place?.at ?? null;
    windowPage.channel.tell({
      type: "sign-in",
      ask:
        asked === null || place === null || at === null
          ? null
          : {
              id: place.id,
              origin: at.origin,
              place: new URL(at.origin).host,
              message: asked.message,
              busy: asked.busy,
              ...(asked.why === undefined ? {} : { why: asked.why }),
              ...(place.name === null ? {} : { project: place.name }),
            },
    });
    if (place === asking) return;
    asking = place;
    const page = tabs.active?.page ?? null;
    // The window's own page asks, and a document's page would hide it.
    page?.view.setVisible(place === null);
    if (place !== null) {
      if (editedTab !== null) endTabEdit();
      page?.channel.send({ type: "background" });
      if (page !== null) hideAgents(page);
    } else if (agentsOpen) sendAgents(shownPage());
    if (page !== null) tellInFront(page);
    reportTabs();
    sendUnavailable();
    focusShown();
    menu?.setAvailable(keysPage().available);
  }

  // Whichever page of the place it was shown on: another may be in front since.
  function takeAway(place: Place, message: string): void {
    for (const page of pagesOf(place)) page.channel.withdraw(message);
  }
  /** The installed fonts, for this machine's server. */
  let installed: InstalledFonts | null = null;
  function onFailed(place: Place, message: string): void {
    place.notice = message;
    for (const page of pagesOf(place)) tellPlace(page);
    placesChanged();
  }

  /** Something of this machine is wanted: whether to join the server that is there is worth asking. */
  const wanted = Promise.withResolvers<void>();
  const startLink = (place: Place, events: LinkEvents): ServerLink => {
    const link = createServerLink({
      settings: {
        version: BUILD_VERSION,
        port: options.mcpPort ?? DEFAULT_PORT,
        assets,
        fonts,
        ...(options.googleFonts === undefined ? {} : { googleFonts: options.googleFonts }),
        thumbnails: options.thumbnailsDir ?? data("thumbnails"),
        record: options.projectsRecord ?? data("projects.json"),
        folder: options.projectsDir ?? join(app.getPath("documents"), "agentdesign"),
      },
      native: {
        renderer,
        shrink: async (png) => shrinkThumbnail(png),
        trash: trashItem,
        agentOpened: (document) => place.tabs.agentOpened(document),
        settle: (document) => place.tabs.settle(document),
        resume: (document) => place.tabs.resume(document),
        closed: (document, message) => place.tabs.closed(document, message),
        report(message, path) {
          const tab = tabs.list().find((one) => one.place === place && one.path === path);
          if (tab === undefined) reportOf(place, message);
          else tab.page.channel.report(message);
        },
      },
      spawn() {
        const child =
          options.startServer?.() ??
          utilityProcess.fork(join(options.distDir, "app-server.mjs"), [], {
            serviceName: "agentdesign server",
            stdio: "inherit",
          });
        return {
          port: {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a process, not a window
            postMessage: (message) => child.postMessage(message),
            onMessage: (listener) => child.on("message", listener),
          },
          onExit: (listener) => child.once("exit", listener),
          kill: () => void child.kill(),
        };
      },
      join: localJoin,
      async askToJoin(identity, origin) {
        // Whoever came for a project elsewhere is asked nothing about this machine before they go to it.
        await wanted.promise;
        return options.askToJoin?.(identity, origin) ?? askToJoin(window, identity, origin);
      },
      ...events,
    });
    if (installed !== null) link.installedFonts(installed);
    return link;
  };

  // --- The places the window has ------------------------------------------------------------------

  const credentials = createCredentials({
    tokens: data("servers.json"),
    serviceTokens: data("server-headers.json"),
    vault: options.vault ?? systemVault(),
  });
  const placesStore = createPlacesStore(data("places.json"));
  const asked = options.join ?? null;
  const localJoin = asked !== null && isLocalAddress(asked) ? asked : null;

  /** The project Home lists first, or why it is none; `null`: this machine. */
  function firstPlace(): RemoteAddress | string | null {
    if (localJoin !== null) return null;
    if (asked !== null) return readRemoteAddress(asked);
    const { last } = placesStore;
    return last === null ? null : remoteAddress(last.origin, last.project);
  }

  const chooseProjectsFolder =
    options.chooseProjectsFolder ??
    (async (current: string) => {
      const chosen = await dialog.showOpenDialog(window, {
        defaultPath: current,
        properties: ["openDirectory", "createDirectory"],
      });
      return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
    });
  const pickImageFile =
    options.pickImageFile ??
    (async () => {
      const chosen = await dialog.showOpenDialog(window, {
        filters: IMAGE_FILTERS,
        properties: ["openFile"],
      });
      return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
    });

  // Before the places: each is given its own part of them.
  const tabs: Tabs<DocumentPage, Place> = createTabs<DocumentPage, Place>({
    places: () => places.all(),
    prepare: nextPage.prepare,
    createPage: createDocumentPage,
    onShow: showTab,
    onChange: tabsChanged,
    report: status,
  });

  const places = createPlaces({
    store: placesStore,
    credentials,
    look: lookAtServer,
    invitation: createInvitationClient,
    first: firstPlace(),
    local: startLink,
    remote: createRemoteLink,
    equip,
    events: {
      onReached,
      onChanged,
      onFailed,
      report: reportOf,
      tell: tellOf,
      withdraw: takeAway,
    },
    leave: (left) => tabs.leaveAll(left),
    say: status,
    onHome,
    onChange: placesChanged,
    onLists: sendLists,
  });
  if (places.home === places.local || options.file !== null) wanted.resolve();

  /** What the window has for each place: each of these asks its server, and no other. */
  function equip(place: Place): Equipment {
    const requests = createPageRequests({
      link: place.link,
      project: place.at?.project ?? null,
      isLeft: () => place.isLeft,
      pickImageFile,
      chooseFolder: chooseProjectsFolder,
      reveal: (path) => shell.showItemInFolder(path),
      openPath: (path) => void (place.link.remote ? place.tabs.open(path) : openPath(path)),
      home(message) {
        if (!window.isDestroyed() && places.home === place) windowPage.channel.send(message);
      },
      report: place.report,
      onListed: (report) => places.lists.heard(place.at, report),
    });
    const itsTabs = () => tabs.list().filter((tab) => tab.place === place);
    const agents = createPlaceAgents({
      requests,
      setup: {
        tabs: itsTabs,
        front: () => (front() === place ? (tabs.active?.id ?? null) : null),
        environment: () => place.link.now?.environment ?? null,
        place() {
          const { remote, now } = place.link;
          const serves = now?.serves ?? null;
          if (serves === null) return { project: "This computer", remote };
          const project = remote
            ? sourceText({ name: serves, origin: new URL(now!.client.address).origin })
            : serves;
          return { project, remote };
        },
        now: () => Date.now(),
      },
      isShown: () => agentsOpen && shownPage().place === place,
      onReport: () => sendAgents(shownPage()),
    });
    return { requests, agents, tabs: tabs.of(place) };
  }

  /** Something of the places changed: their servers, how one is, or who is signed in there. */
  function placesChanged(): void {
    if (window.isDestroyed()) return;
    // One that is away shows what it had, from the first moment it does.
    if (places.home.state.is === "away") tellLists();
    else sendLists();
    windowPage.channel.tell({ type: "places", report: places.report() });
    for (const { page } of openPages.values()) tellConnection(page);
    tellAccount();
    showAsked();
    reportTabs();
    sendUnavailable();
    sendAgentsStatus();
    if (menuOf !== menuFor(front())) buildMenu();
  }

  let accountTold = "";
  function tellAccount(): void {
    const { account } = places.home;
    if (JSON.stringify(account) === accountTold) return;
    accountTold = JSON.stringify(account);
    windowPage.channel.tell({ type: "account", account });
  }

  function onHome(place: Place): void {
    if (place === places.local) wanted.resolve();
    if (window.isDestroyed()) return;
    // What Home said was of the other.
    windowPage.channel.send({ type: "status-gone", message: null });
    tellPlace(windowPage);
    if (tabs.active !== null) return;
    nextPage.homeShows(place);
    place.requests.listHome();
    hideAgents(windowPage);
    sendAgents(windowPage);
  }

  const onWake = () => {
    for (const { page } of openPages.values()) if (page.place.link.remote) page.links.cut();
    places.wake();
  };
  const onSleep = () => places.sleep();
  powerMonitor.on("resume", onWake);
  powerMonitor.on("suspend", onSleep);
  window.once("closed", () => {
    powerMonitor.off("resume", onWake);
    powerMonitor.off("suspend", onSleep);
  });

  async function answerCode(ask: number, use: boolean, given: GivenCode): Promise<void> {
    const answer = await places.code(given, use);
    if (!window.isDestroyed()) windowPage.channel.send({ type: "server-code", ask, answer });
  }

  async function copyPlace(what: PlaceText): Promise<void> {
    const text = typeof what === "string" ? SERVER_COMMANDS[what] : what.origin;
    const ok = await clipboard.writeText(text).then(
      () => true,
      (error: unknown) => {
        console.error("Could not copy the text:", error);
        return false;
      },
    );
    windowPage.channel.send({ type: "place-copied", what, ok });
  }

  /** The files open of a place are opened again on a server that is another one. */
  async function openAgain(place: Place): Promise<void> {
    // Not once the slowest is open: an agent may ask of the one in front meanwhile.
    await place.tabs.reopen(tellShown);
    const its = tabs.list().filter((tab) => tab.place === place);
    // A page the server let go of, its person signed out, goes on.
    if (place.link.remote)
      for (const { path, page } of its) page.channel.tell({ type: "document", path });
  }

  /** Each server is told which of its own designs the person looks at: none while another's shows. */
  function tellShown(): void {
    for (const place of places.all()) {
      place.link.shown(tabs.active?.place === place ? tabs.active.document : null);
    }
  }

  function onReached(place: Place, { owned, agents, client }: Reached, again: boolean): void {
    if (window.isDestroyed()) return;
    if (!agents.on) place.notice = agents.message;
    // Home says whose project it is.
    else if (owned || place.link.remote) place.notice = null;
    else {
      place.notice =
        `This window is on the agentdesign server at ${client.address}, which goes on once the ` +
        "window closes.";
    }
    for (const page of pagesOf(place)) tellPlace(page);
    // A design may have been asked for before it was ever there.
    for (const message of [NO_ANSWER, PAUSED]) takeAway(place, message);
    if (again) {
      void openAgain(place);
      listShownHome(place);
    }
    placesChanged();
    onChanged(place, "fonts");
    onChanged(place, "agents");
  }

  /** Lists the files of `place` again, if Home shows them: a document hides it. */
  function listShownHome(place: Place): void {
    if (tabs.active === null && places.home === place) place.requests.listHome();
  }

  const homeTimers = new Map<Place, ReturnType<typeof setTimeout>>();
  function onChanged(place: Place, list: HostList): void {
    if (list === "agents" || list === "work") place.agents.askSoon();
    else if (list === "fonts") void refreshFonts(place);
    else if (list === "files" && !homeTimers.has(place)) {
      const look = () => {
        homeTimers.delete(place);
        if (!window.isDestroyed()) listShownHome(place);
      };
      homeTimers.set(place, setTimeout(look, HOME_LIST_MS));
    }
  }

  async function refreshFonts(place: Place): Promise<void> {
    const faces = await place.requests.fonts();
    if (faces === null) return;
    place.fonts = faces;
    for (const page of pagesOf(place)) tellPlace(page);
  }

  // --- Tabs ---------------------------------------------------------------------------------------

  type OpenTab = Tab<DocumentPage, Place>;
  function showTab(shown: OpenTab | null, left: OpenTab | null): void {
    if (window.isDestroyed()) return;
    noteShown();
    tellShown();
    nextPage.homeShows(shown === null ? places.home : null);
    if (shown !== null) leaveSettings();
    // Its place may ask who the person is first.
    asking = askedInFront() === null ? null : front();
    if (asking === null) shown?.page.view.setVisible(true);
    if (left !== null) {
      left.page.view.setVisible(false);
      left.page.channel.send({ type: "background" });
      tellInFront(left.page);
    }
    if (shown !== null) tellInFront(shown.page);
    window.setTitle(titleOf(shown, sourceText));
    if (agentsOpen) {
      // One panel, whatever the window shows: it follows to the page in front, and is of its place.
      hideAgents(left === null ? windowPage : left.page);
      sendAgents(shownPage());
      shownPage().place.agents.askSoon();
    }
    placesChanged();
    focusShown();
    // Home shows, listed afresh.
    if (shown === null) places.home.requests.listHome();
    watchPlaces();
    menu?.setAvailable(keysPage().available);
  }

  /**
   * Opens the field over a tab's name in the bar, the keys going to it: another tab shown meanwhile
   * (one the person opened just before) does not take them away.
   */
  function editTabName(id: number): void {
    const tab = tabs.list().find((one) => one.id === id);
    // The file of a server elsewhere keeps its name here.
    if (tab === undefined || tab.place.link.remote || window.isDestroyed()) return;
    if (askedInFront() !== null) return;
    editedTab = id;
    window.webContents.focus();
    windowPage.channel.send({ type: "tab-name", id });
    menu?.setAvailable(keysPage().available);
  }

  function endTabEdit(): void {
    editedTab = null;
    focusShown();
    menu?.setAvailable(keysPage().available);
  }

  /** The keys go to what the window shows, never to Home hidden behind a document. */
  function focusShown(): void {
    const { contents } = keysPage();
    if (window.isFocused() && !contents.isDestroyed()) contents.focus();
  }
  window.on("focus", focusShown);
  windowContents.on("focus", () => {
    if (tabs.active !== null && editedTab === null) focusShown();
  });
  window.on("resize", () => {
    for (const tab of tabs.list()) layOut(tab.page.view);
  });
  const onAppearance = () => {
    if (window.isDestroyed()) return;
    const color = windowColor();
    window.setBackgroundColor(color);
    for (const { page } of tabs.list()) page.view.setBackgroundColor(color);
  };
  nativeTheme.on("updated", onAppearance);
  window.once("closed", () => nativeTheme.off("updated", onAppearance));
  for (const event of ["enter-full-screen", "leave-full-screen"] as const) {
    // TypeScript has one overload per event name.
    window.on(event as "enter-full-screen", () => reportTabs());
  }

  let tabsSent = "";
  let tabsTimer: ReturnType<typeof setTimeout> | undefined;
  /** Sends the tab bar what it shows, if it changed. */
  function reportTabs(): void {
    clearTimeout(tabsTimer);
    tabsTimer = undefined;
    if (window.isDestroyed()) return;
    const report: TabsReport = {
      tabs: tabs.list().map(({ id, place, path, unsaved, agents }) => ({
        id,
        name: projectName(path),
        path,
        source: sourceOf(place),
        unsaved,
        agents: [...agents],
      })),
      active: tabs.active?.id ?? null,
      makes: makesIn(front()) && askedInFront() === null ? { source: sourceOf(front()) } : null,
      windowButtons: platform === "mac" && !window.isFullScreen(),
    };
    const text = JSON.stringify(report);
    if (text === tabsSent) return;
    tabsSent = text;
    windowPage.channel.send({ type: "tabs", report });
  }

  /** The documents of the bar, as it last had them. */
  let barSent = "";
  function tabsChanged(): void {
    if (editedTab !== null && !tabs.list().some((tab) => tab.id === editedTab)) endTabEdit();
    if (!window.isDestroyed()) window.setTitle(titleOf(tabs.active, sourceText));
    // One that closed may have been the last of its place.
    places.sweep();
    const bar = JSON.stringify([tabs.active?.id, tabs.list().map(({ id, path }) => [id, path])]);
    // A save lasts some milliseconds: only one that goes on shows in the bar, which never flickers.
    if (bar === barSent) tabsTimer ??= setTimeout(reportTabs, TABS_REPORT_MS);
    else reportTabs();
    barSent = bar;
    sendUnavailable();
    for (const { agents } of places.all()) {
      agents.setups.follow();
      // Who works in a document shows in the panel too, and a tab closed takes its marks with it.
      agents.askSoon();
    }
  }

  /** What only the main process knows: the palette shows these dimmed, the menu disables them. */
  function sendUnavailable(): void {
    const count = tabs.list().length;
    const place = front();
    const off: MainActionId[] =
      place.link.now === null || place.link.now.agents.on ? [] : ["copy-mcp-url"];
    if (count === 0) off.push("next-tab", "previous-tab");
    if (shownHistory.next(-1) === null) off.push("back");
    if (shownHistory.next(1) === null) off.push("forward");
    // Home is the first.
    off.push(...TAB_ACTIONS.slice(count + 1));
    if (place.link.remote) off.push(...FILE_ACTIONS);
    if (!makesIn(place)) off.push("new");
    // A design is behind what is asked: only the window's own actions run.
    if (askedInFront() !== null) off.push("new", "agents", "copy-mcp-url");
    if (off.join() === unavailable.join()) return;
    unavailable = off;
    tellEveryPage({ type: "unavailable", actions: unavailable });
    menu?.setAvailable(keysPage().available);
  }

  // --- The Agents panel (#172): in front of what the window shows, over each page in turn ---------

  let agentsOpen = false;
  /** The client the panel's snippets are for. */
  let agentsClient: AgentClient = "claude-code";
  /** The absolute path of the stdio bridge (`scripts/build.ts`). */
  const bridge = resolve(options.distDir, "mcp.mjs");

  /** Sends the top bar what its Agents item shows. */
  function sendAgentsStatus(): void {
    // At its start, it says nothing until there is something to say.
    const place = front();
    if (place.link.now === null && place.state.is === "connecting" && !place.link.remote) return;
    windowPage.channel.send({
      type: "agents-status",
      status: { server: serverStatus(place), open: agentsOpen },
    });
  }

  /** Sends `page` the panel's content, if it is open and `page` is the one in front. */
  function sendAgents(page: Page, focus = false): void {
    if (!agentsOpen || page !== shownPage() || askedInFront() !== null) return;
    const { setups, activity, work } = page.place.agents;
    const setup = setups.report();
    const about = { server: serverStatus(page.place), bridge, client: agentsClient, setup };
    const report = { ...about, ...activity, work };
    page.channel.send({ type: "agents", report, focus });
  }

  function hideAgents({ channel }: Page): void {
    channel.send({ type: "agents", report: null, focus: false });
  }

  /** Opens the panel, or closes it. */
  function toggleAgents(): void {
    // The name being edited in the bar is left first: its field has the keys.
    if (editedTab !== null) endTabEdit();
    agentsOpen = !agentsOpen;
    focusShown();
    if (agentsOpen) sendAgents(shownPage(), true);
    else {
      hideAgents(shownPage());
      // Opened again, it starts from what there is then: what was done meanwhile is not news.
      for (const { agents } of places.all()) agents.forget();
    }
    sendAgentsStatus();
    front().agents.askSoon();
  }

  /**
   * Copies the snippet that connects `client`, as the panel shows it, or what to ask it first, and
   * answers its page. With the snippet, its connection is followed.
   */
  async function copySnippet(
    client: AgentClient,
    form: SetupText,
    { place, channel }: Page,
  ): Promise<void> {
    const { setups } = place.agents;
    let ok = false;
    try {
      const agents = place.link.now?.agents;
      const design = setups.report()?.design ?? null;
      const text =
        form === "request"
          ? design && firstRequest(design)
          : agents?.on === true
            ? connectSnippet(client, form, { url: agents.url, bridge, remote: place.link.remote })
            : null;
      if (text !== null) {
        await clipboard.writeText(text);
        ok = true;
      }
    } catch (error) {
      console.error("Could not copy the snippet:", error);
    }
    const isFollowed = ok && form !== "request";
    if (isFollowed) await setups.begin(client);
    channel.send({ type: "snippet-copied", client, form, ok });
    if (!isFollowed) return;
    sendAgents(shownPage());
    place.agents.askSoon();
  }

  // --- Files --------------------------------------------------------------------------------------

  /** The system's save dialog, `suggested` first. `null`: canceled. */
  const saveDialog = async (
    suggested: string,
    filters: Electron.FileFilter[],
    more: Pick<Electron.SaveDialogOptions, "title" | "properties">,
  ): Promise<string | null> => {
    const chosen = await dialog.showSaveDialog(window, {
      defaultPath: suggested,
      filters,
      ...more,
    });
    return chosen.canceled || !chosen.filePath ? null : chosen.filePath;
  };
  const design = [{ name: "agentdesign", extensions: ["opendesign"] }];
  const fileActions: FileActions = createFileActions({
    tabs,
    local: {
      act: places.local.requests.act,
      open: (path) => places.local.tabs.open(path),
    },
    isThere: (path) =>
      lstat(path).then(
        () => true,
        () => false,
      ),
    isBundle: isBundlePath,
    choosePath:
      options.chooseFilePath ??
      ((suggested, title) =>
        saveDialog(suggested, design, {
          title,
          properties: ["createDirectory", "showOverwriteConfirmation"],
        })),
    chooseBundlePath:
      options.chooseBundlePath ??
      ((suggested) =>
        saveDialog(suggested, BUNDLE_FILTERS, {
          properties: ["createDirectory", "showOverwriteConfirmation"],
        })),
    chooseExportPath:
      options.chooseExportPath ??
      ((suggested, format) => {
        const extensions = EXPORT_EXTENSIONS[format].map((extension) => extension.slice(1));
        return saveDialog(suggested, [{ name: EXPORT_NAMES[format], extensions }], {
          properties: ["createDirectory", "showOverwriteConfirmation"],
        });
      }),
    chooseExportFolder:
      options.chooseExportFolder ??
      (async (current) => {
        const chosen = await dialog.showOpenDialog(window, {
          defaultPath: current,
          buttonLabel: "Export",
          properties: ["openDirectory", "createDirectory"],
        });
        return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
      }),
    chooseDesignPath:
      options.chooseDesignPath ??
      ((suggested) => saveDialog(suggested, design, { properties: ["createDirectory"] })),
    report(message, tab) {
      // On the page that shows it: another may be in front once it goes.
      const { channel } = tab?.page ?? shownPage();
      channel.report(message);
      return () => channel.withdraw(message);
    },
  });
  function openPath(path: string): Promise<boolean> {
    wanted.resolve();
    return fileActions.open(path);
  }

  /** Runs an action of the page that has the keys. */
  function toRenderer(action: RendererActionId): void {
    // In the field over a tab's name, Select All is the field's. Any other action is for what the
    // window shows, never for Home hidden behind a document: it leaves the field, which renames.
    if (editedTab !== null && action !== "select-all") endTabEdit();
    keysPage().channel.send({ type: "menu", action });
  }

  /** What of the menu's text is of the place in front. */
  let menuOf = "";
  function buildMenu(): void {
    menuOf = menuFor(front());
    menu = setUpMenu(platform, window, tabs, () => front().link, {
      toRenderer,
      unavailable: () => unavailable,
      openPath,
      exportBundle: () => fileActions.exportBundle(),
      askExport: () => tabs.active?.page.channel.send({ type: "export-ask" }),
      newFile: () => void front().tabs.create(),
      rename() {
        if (tabs.active !== null) editTabName(tabs.active.id);
      },
      agents: toggleAgents,
      settings: toggleSettings,
      goThrough,
      leaveSettings,
      moveTo: () => void fileActions.moveTo(),
      saveCopy: () => void fileActions.saveCopy(),
      // On Home, only a text field can undo (the palette's), as the field over a tab's name: the
      // page's own.
      edited() {
        const isHidden = editedTab !== null || askedInFront() !== null;
        return isHidden ? null : (tabs.active?.page ?? null);
      },
    });
    menu.setAvailable(keysPage().available);
  }
  buildMenu();
  placesChanged();
  // Home, before anything is opened.
  noteShown();
  closeWhenSaved(window, tabs, renderer);

  if (options.file !== null) void openPath(options.file);
  const started = places.start();
  // One who came for a project elsewhere does not wait for this machine's server.
  await Promise.all([places.home === places.local ? started : null, window.loadURL(RENDERER_URL)]);
  if (!window.isDestroyed()) nextPage.homeShows(tabs.active === null ? places.home : null);
  return {
    window,
    tabs,
    get page() {
      return shownPage().contents;
    },
    places,
    get link() {
      return front().link;
    },
    renderer,
    openPath,
    exportBundle: () => fileActions.exportBundle(),
  };
}

const SERVER_GUIDE = "https://github.com/buildermaxi/agentdesign/blob/main/docs/remote-access.md";
const NO_BROWSER = `The guide could not be opened: it is at ${SERVER_GUIDE}`;

/** The system's keeper of secrets, where it has one. */
const systemVault = (): Vault => ({
  // Without one, Electron on Linux only hides what it is given behind a key anybody knows.
  // Asked once needed: the system may ask the person.
  get safe() {
    return (
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text")
    );
  },
  encryptString: (text) => safeStorage.encryptString(text),
  decryptString: (bytes) => safeStorage.decryptString(bytes),
});

/** Asks whether to join the server someone started where agents look for this window's. */
async function askToJoin(
  window: BrowserWindow,
  { folder }: HostIdentity,
  origin: string,
): Promise<boolean> {
  const { response } = await dialog.showMessageBox(window, {
    type: "question",
    message: "An agentdesign server is running already. Join it?",
    detail:
      `It is at ${origin}, on the designs of ${folder}.\n\nJoined, this window shows those designs ` +
      "with the agents that work there, and the server goes on once the window closes. Without it, " +
      "this window opens your files as usual, but agents cannot reach it.",
    buttons: ["Join", "Open Without It"],
    defaultId: 0,
    cancelId: 1,
  });
  return response === 0;
}

/** The window's title, the tab shown being `tab` (`null`: Home). */
function titleOf(
  tab: Tab<unknown, Place> | null,
  sourceText: (source: TabSource) => string,
): string {
  if (tab === null) return "agentdesign";
  const source = sourceOf(tab.place);
  const of = source === null ? "" : ` — ${sourceText(source)}`;
  return `${basename(tab.path)}${of} — agentdesign`;
}

/** Where the designs of a place are, as its tabs say it; `null`: on this machine. */
const sourceOf = ({ at, name }: Place): TabSource | null =>
  at === null ? null : { ...at, name: name ?? "A project" };

/** Whether New makes a file there. */
const makesIn = ({ link, at, account }: Place): boolean =>
  !link.remote || (at !== null && account?.writes === true);

/** What the panel and the bar say of the server of a place. */
function serverStatus({ link, state, notice }: Place): AgentServerStatus {
  const agents = link.now?.agents;
  if (agents === undefined) {
    const said =
      state.is === "away" || state.is === "failed"
        ? state.message
        : state.is === "paused"
          ? PAUSED
          : null;
    const message =
      notice ??
      said ??
      (link.remote ? "The server does not answer now." : "agentdesign's server is starting.");
    return { state: "off", reason: "failed", message };
  }
  return agents.on
    ? { state: "on", url: agents.url, remote: link.remote }
    : { state: "off", reason: agents.reason, message: agents.message };
}

/** What of the menu's text is of a place. */
const menuFor = ({ link }: Place) => JSON.stringify(link.now?.agents ?? null);

/** The window's color in the system's appearance now. */
function windowColor(): string {
  return nativeTheme.shouldUseDarkColors ? WINDOW_COLORS.dark : WINDOW_COLORS.light;
}

/**
 * Keeps a page of the renderer on its own files: it never navigates, opens no window, and is
 * loaded again after a crash, by `reload`, a few times at most.
 */
function guardPage(contents: WebContents, reload: () => void, onGone: () => void): void {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-frame-navigate", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  let crashReloads = 0;
  // A new page of the renderer, loaded by the main process (`loadURL`, after a crash), replaces
  // the one requests went to. A navigation the page starts carries an `initiator`: every one is
  // refused by `will-frame-navigate`, which runs after `did-start-loading` and
  // `did-start-navigation`, so those alone do not mean the page is gone. A reload the page starts
  // is not refused; its new page says `ready`, which ends what was pending.
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument && details.initiator === undefined) {
      onGone();
    }
  });
  contents.on("render-process-gone", () => {
    onGone();
    if (crashReloads < MAX_CRASH_RELOADS && !contents.isDestroyed()) {
      crashReloads++;
      reload();
    }
  });
}

/**
 * A card's thumbnail from a captured PNG: a tall artboard's top only, shrunk to fit
 * `THUMBNAIL_SIDE` square. `null` for bytes that are no image.
 */
function shrinkThumbnail(png: Uint8Array): Uint8Array | null {
  let image = nativeImage.createFromBuffer(Buffer.from(png));
  if (image.isEmpty()) return null;
  const { width } = image.getSize();
  let { height } = image.getSize();
  const tallest = Math.ceil(width * THUMBNAIL_MAX_RATIO);
  if (height > tallest) {
    image = image.crop({ x: 0, y: 0, width, height: tallest });
    height = tallest;
  }
  const scale = Math.min(1, THUMBNAIL_SIDE / width, THUMBNAIL_SIDE / height);
  if (scale < 1) {
    image = image.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: "good",
    });
  }
  return new Uint8Array(image.toPNG());
}

/**
 * The application menu, generated from the registry of actions (`menu.ts`), and what its main
 * process actions run: from the menu, their shortcuts, or the palette (`run-action`). The renderer
 * tells which actions may run now (`availability`): their items are enabled from it.
 */
function setUpMenu(
  platform: Platform,
  window: BrowserWindow,
  tabs: Tabs<DocumentPage, Place>,
  link: () => ServerLink,
  files: {
    toRenderer(action: RendererActionId): void;
    /** The main process actions that cannot run now. */
    unavailable(): readonly MainActionId[];
    openPath(path: string): Promise<boolean>;
    exportBundle(): Promise<void>;
    /** The document shown asks what to export. */
    askExport(): void;
    newFile(): void;
    rename(): void;
    /** Opens the Agents panel, or closes it. */
    agents(): void;
    /** Shows Settings, or leaves it. */
    settings(): void;
    /** Takes Settings away, for a tab. */
    leaveSettings(): void;
    /** Back (`-1`) or Forward (`1`). */
    goThrough(by: -1 | 1): void;
    moveTo(): void;
    saveCopy(): void;
    /** The document Undo and Redo are for, or `null` for a field of the window's own page. */
    edited(): Page | null;
  },
): MenuControl {
  // A filter matches the last extension only: `.opendesign.zip` is offered as `zip`.
  const openFilters = [{ name: "agentdesign", extensions: ["opendesign", "zip"] }];

  const openFile = async () => {
    const chosen = await dialog.showOpenDialog(window, {
      filters: openFilters,
      properties: ["openFile"],
    });
    const [path] = chosen.filePaths;
    if (!chosen.canceled && path !== undefined) await files.openPath(path);
  };
  /** Home shows behind Settings already: showing it is leaving them. */
  const showTab = (show: () => void) => {
    files.leaveSettings();
    show();
  };
  const main: Record<MainActionId, () => void> = {
    new: () => files.newFile(),
    open: () => void openFile(),
    close() {
      if (tabs.active !== null) void tabs.close(tabs.active.id);
    },
    home: () => showTab(() => void tabs.activate(null)),
    rename: () => files.rename(),
    "move-to": () => files.moveTo(),
    "save-copy": () => files.saveCopy(),
    export: () => files.askExport(),
    "export-bundle": () => void files.exportBundle(),
    undo() {
      const page = files.edited();
      if (page === null) window.webContents.undo();
      else page.channel.send({ type: "history", kind: "undo" });
    },
    redo() {
      const page = files.edited();
      if (page === null) window.webContents.redo();
      else page.channel.send({ type: "history", kind: "redo" });
    },
    back: () => files.goThrough(-1),
    forward: () => files.goThrough(1),
    "next-tab": () => showTab(() => tabs.step(1)),
    "previous-tab": () => showTab(() => tabs.step(-1)),
    "tab-1": () => showTab(() => void tabs.activateAt(1)),
    "tab-2": () => showTab(() => void tabs.activateAt(2)),
    "tab-3": () => showTab(() => void tabs.activateAt(3)),
    "tab-4": () => showTab(() => void tabs.activateAt(4)),
    "tab-5": () => showTab(() => void tabs.activateAt(5)),
    "tab-6": () => showTab(() => void tabs.activateAt(6)),
    "tab-7": () => showTab(() => void tabs.activateAt(7)),
    "tab-8": () => showTab(() => void tabs.activateAt(8)),
    "tab-9": () => showTab(() => void tabs.activateAt(9)),
    agents: () => files.agents(),
    settings: () => files.settings(),
    "copy-mcp-url": () => {
      const agents = link().now?.agents;
      if (agents?.on !== true) return;
      clipboard.writeText(agents.url).catch((error: unknown) => {
        console.error("Could not copy the MCP URL:", error);
      });
    },
  };
  const agents = link().now?.agents;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(platform, {
        main,
        renderer: (action) => files.toRenderer(action),
        labels: {
          "copy-mcp-url":
            agents?.on === true ? `Copy MCP URL (${agents.url})` : "Copy MCP URL (server off)",
        },
        disabled: new Set(files.unavailable()),
      }),
    ),
  );
  return {
    run(action) {
      if (!files.unavailable().includes(action)) main[action]();
    },
    setAvailable(available) {
      const menu = Menu.getApplicationMenu();
      const unavailable = new Set<RunnableActionId>(files.unavailable());
      for (const id of menuActions(platform)) {
        const item = menu?.getMenuItemById(id);
        if (item) item.enabled = available.has(id) && !unavailable.has(id);
      }
    },
  };
}

/** What is done to the file of the design in front: not to one of a server elsewhere. */
const FILE_ACTIONS: readonly MainActionId[] = [
  "rename",
  "move-to",
  "save-copy",
  "export",
  "export-bundle",
];
/** The actions that show a tab, by its position in the bar: Home is the first. */
const TAB_ACTIONS: readonly MainActionId[] = [
  "tab-1",
  "tab-2",
  "tab-3",
  "tab-4",
  "tab-5",
  "tab-6",
  "tab-7",
  "tab-8",
  "tab-9",
];

type MenuControl = {
  /** Runs a main process action, as its menu item does. */
  run(action: MainActionId): void;
  /** Enables the items of the actions that may run now, disables the others. */
  setAvailable(available: ReadonlySet<RunnableActionId>): void;
};

/**
 * Before the window closes or the app quits, what its pages hold reaches the server, and a server of
 * the window's own writes it and ends. When something of it cannot be saved, the user is told and
 * the close is cancelled; closing again discards it. The render window then closes: with one
 * window, the app is going away, and a render window left open would keep it running.
 */
function closeWhenSaved(
  window: BrowserWindow,
  tabs: Tabs<DocumentPage, Place>,
  renderer: RenderWindow,
): void {
  const closeAfter = createCloseGate(async () => {
    if (!(await tabs.prepareToQuit())) return false;
    renderer.close();
    return true;
  });
  window.on("close", (event) =>
    closeAfter(event, () => {
      if (!window.isDestroyed()) window.close();
    }),
  );
  // The documents' pages are not the window's: they would outlive it, and keep the app running.
  window.on("closed", () => {
    for (const { page } of tabs.list()) if (!page.contents.isDestroyed()) page.contents.close();
  });
  app.on("before-quit", (event) => closeAfter(event, () => app.quit()));
  app.on("window-all-closed", () => app.quit());
}
