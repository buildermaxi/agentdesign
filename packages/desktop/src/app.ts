import {
  BUILD_VERSION,
  type AgentClient,
  type AgentsActivity,
  type AgentWork,
  type AgentServerStatus,
  type CachedFontFace,
  connectSnippet,
  EXPORT_EXTENSIONS,
  type ExportFormat,
  type ExportOutcome,
  firstRequest,
  type ExportRequest,
  type InstalledFonts,
  type HostList,
  MAIN_ACTIONS,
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
  readHeaders,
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
import { readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { TO_MAIN, TO_RENDERER } from "./channels.ts";
import { createCloseGate } from "./close-gate.ts";
import { createAgentSetups } from "./agent-setup.ts";
import { createCredentials } from "./credentials.ts";
import { createFileActions, type FileActions } from "./file-actions.ts";
import { createLatestReport } from "./latest-report.ts";
import { menuActions, menuTemplate } from "./menu.ts";
import { createNextPage } from "./next-page.ts";
import { createPageChannel, type PageChannel } from "./page-channel.ts";
import { createPageLinks, type PageLinks } from "./page-links.ts";
import { createPageRequests, NO_ANSWER, type PageRequests } from "./page-requests.ts";
import { createPlacesStore } from "./places-store.ts";
import { createPlaces, type LinkEvents } from "./places.ts";
import {
  createRenderWindow,
  RENDER_PARTITION,
  RENDER_SCHEME,
  type RenderWindow,
} from "./render-window.ts";
import {
  DOCUMENT_URL,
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

/** How long the Agents panel waits to show that a call began or ended: one report for a burst. */
const AGENTS_REPORT_MS = 100;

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
   * The address of a server to join instead of starting one: `--join`. One of this machine, or a
   * project of one elsewhere. It is where the window starts, whatever it was on last.
   */
  join?: string | null;
  /** The file of the headers what is in front of that server wants: `--join-headers`. */
  joinHeaders?: string | null;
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
  tabs: Tabs<DocumentPage>;
  /** The page the window shows: the active tab's, or the window's own on Home. */
  readonly page: WebContents;
  /** The server its documents are on: another once the window goes to another place. */
  readonly link: ServerLink;
  /** The hidden render window that `screenshot` captures in. */
  renderer: RenderWindow;
  /** Opens a design, or a bundle (extracted next to it first), as File › Open does. */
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

/** The file `--join-headers=<file>` names, or `null`. */
export function joinHeadersFromArgs(args: readonly string[], cwd: string): string | null {
  const asked = args.find((arg) => arg.startsWith("--join-headers="));
  return asked === undefined ? null : resolve(cwd, asked.slice("--join-headers=".length));
}

const data = (name: string) => join(app.getPath("userData"), name);

/**
 * Starts the app: one window, its documents in tabs. Call it before the app is ready: it registers the
 * renderer's scheme, which Electron only accepts then.
 */
export async function startApp(options: AppOptions): Promise<RunningApp> {
  // Before anything reads them. The name is also that of the keychain's entry on a Mac.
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
    rendererHandler(join(options.distDir, "renderer"), () => places.link.now?.client ?? null),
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
  /** What every page is told, those made later too. */
  const told: { notice: string | null; fonts: CachedFontFace[]; unavailable: MainActionId[] } = {
    notice: null,
    fonts: [],
    unavailable: [],
  };
  type Receive = (message: RendererMessage) => void;

  /**
   * Starts listening to the page `contents`. `reload` loads it again after a crash, if it is to be. `own`:
   * what of its messages is not every page's.
   */
  function addPage(contents: WebContents, reload: () => void, own: Receive): Page {
    const channel = createPageChannel(
      (message) => {
        if (contents.isDestroyed() || contents.isCrashed()) return false;
        contents.send(TO_RENDERER, message);
        return true;
      },
      options.settleTimeoutMs === undefined ? {} : { timeoutMs: options.settleTimeoutMs },
    );
    const links = createPageLinks({
      open: (events) => places.link.now?.client.open(events) ?? null,
      send: channel.send,
    });
    const page: Page = { contents, channel, links, available: new Set() };
    openPages.set(contents, { page, receive: own });
    contents.once("destroyed", () => {
      openPages.delete(contents);
      channel.gone();
      links.close();
    });
    channel.tell({ type: "notice", message: told.notice });
    channel.tell({ type: "fonts", faces: told.fonts });
    channel.tell({ type: "unavailable", actions: told.unavailable });
    guardPage(contents, reload, () => {
      channel.gone();
      links.close();
    });
    return page;
  }

  function tellEveryPage(message: Parameters<PageChannel["tell"]>[0]): void {
    for (const { page } of openPages.values()) page.channel.tell(message);
  }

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
        return menu?.run(message.action);
      case "availability":
        page.available = new Set(message.available);
        if (page === keysPage()) menu?.setAvailable(page.available);
        return;
      case "copy-snippet":
        return void copySnippet(message.client, message.form, page.channel);
      case "agent-setup":
        setups.end(message.agent);
        return sendAgents(shownPage());
      case "agents-client":
        agentsClient = message.client;
        return sendAgents(shownPage());
      default:
        return own(message);
    }
  }

  ipcMain.on(TO_MAIN, (event, message: unknown) => {
    // Only the app's own pages, loaded from the renderer's origin, may talk to the main process.
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null) return;
    if (!frame.url.startsWith(`${RENDERER_ORIGIN}/`)) return;
    const page = openPages.get(event.sender);
    if (page !== undefined) receive(page, message);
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

  const nextPage = createNextPage<LoadingPage>({
    load: loadDocumentPage,
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
  });
  // A page outlives its window until it is closed.
  window.once("closed", () => nextPage.close());

  /** A page of a document, which starts to load. */
  function loadDocumentPage(): LoadingPage {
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
    const load = () => void contents.loadURL(DOCUMENT_URL).catch(() => undefined);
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
    const page: Page = addPage(contents, reload, (message) => {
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
          requests.receive(message, page.channel.send);
          return;
        default:
      }
    });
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
    _id: number,
    path: string,
    behind: boolean,
    onState: (state: TabState) => void,
  ): TabPage<DocumentPage> {
    // An agent's file leaves the page that waits to what the person opens.
    const { page, shows, destroy } = behind ? loadDocumentPage() : nextPage.take();
    shows(path, onState);
    const { settle, release, report, withdraw } = page.channel;
    return { page, settle, release, report, withdraw, destroy };
  }

  const reloadWindow = () => void windowContents.loadURL(RENDERER_URL).catch(() => undefined);
  const windowPage = addPage(windowContents, reloadWindow, (message) => {
    switch (message.type) {
      case "ready":
        // A page loaded again has no field left. It took the keys as it loaded, and cannot be out of the window
        // meanwhile as a design's is: they go back to the design in front.
        if (editedTab === null) focusShown();
        else endTabEdit();
        tabsSent = "";
        reportTabs();
        sendAgentsStatus();
        return sendAgents(windowPage);
      case "installed-fonts":
        installed = message.result;
        return places.link.installedFonts(message.result);
      case "sign-in":
        return places.signIn(message.token);
      case "sign-out":
        return void places.signOut();
      case "place-open":
        return void places.goTo(message.place).then((there) => {
          if (there) leaveSettings();
        });
      case "place-copy":
        return void copyPlace(message.what);
      case "server-guide":
        return void shell.openExternal(SERVER_GUIDE).catch(() => status(NO_BROWSER));
      case "server-look":
        return void places.tryNow(message.origin);
      case "server-remove":
        return void places.remove(message.origin);
      case "server-access":
        return void setAccess(message.origin, message.clientId, message.clientSecret);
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
        requests.receive(message, windowPage.channel.send);
    }
  });
  const shownPage = (): Page => tabs.active?.page ?? windowPage;
  /** The tab whose name is edited in the bar: the window's own page has the keys until it ends. */
  let editedTab: number | null = null;
  /** The page the keys go to, and the menu's actions with them. */
  const keysPage = (): Page => (editedTab === null ? shownPage() : windowPage);
  const status = (message: string) => shownPage().channel.report(message);

  // --- Settings -----------------------------------------------------------------------------------

  /** The Settings screen, while it shows: the window's own page has it, over the tab to go back to. */
  let settingsOver: { tab: number | null } | null = null;
  function tellSettings(): void {
    noteShown();
    windowPage.channel.tell({
      type: "settings",
      settings: settingsOver === null ? null : settings.now,
    });
  }

  /** Shows the Settings screen, or leaves it. */
  function toggleSettings(): void {
    if (settingsOver !== null) return closeSettings();
    if (editedTab !== null) endTabEdit();
    const tab = tabs.active?.id ?? null;
    // A document's page would hide it.
    tabs.activate(null);
    settingsOver = { tab };
    tellSettings();
    places.servers.watch(true);
    focusShown();
  }

  /** Takes the Settings screen away, for the tab that shows next. */
  function leaveSettings(): void {
    if (settingsOver === null) return;
    settingsOver = null;
    tellSettings();
    places.servers.watch(false);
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
  /** Adds what the window shows. Asked to sign in, it shows something else for a moment. */
  function addShown(): void {
    if (signingIn || window.isDestroyed()) return;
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
    if (keysPage().available.has(to) && !told.unavailable.includes(to)) menu?.run(to);
  }
  // Three fingers, anywhere in the window. Left is Back, as Chromium has it for its own windows.
  window.on("swipe", (_event, direction) => {
    if (direction === "left") swiped("back");
    if (direction === "right") swiped("forward");
  });

  // --- The server ---------------------------------------------------------------------------------

  const pageAt = (path: string) => tabs.list().find((tab) => tab.path === path)?.page;
  const trashItem = options.trashItem ?? ((path: string) => shell.trashItem(path));
  /** The tab that showed before the person was asked to sign in. */
  let beforeSignIn: number | null = null;
  let signingIn = false;
  /** The window no longer asks: what it shows now, which may be another thing than before, is a step. */
  function endSignIn(): void {
    signingIn = false;
    noteShown();
  }
  function askSignIn(place: string, asked: { message: string | null; busy: boolean } | null): void {
    if (window.isDestroyed()) return;
    if (asked !== null && !signingIn) {
      signingIn = true;
      // The window's own page asks, and a document's page would hide it.
      beforeSignIn = tabs.active?.id ?? null;
      tabs.activate(null);
      sendUnavailable();
    }
    windowPage.channel.tell({ type: "sign-in", ask: asked && { place, ...asked } });
    if (asked !== null || !signingIn) return;
    endSignIn();
    sendUnavailable();
    if (beforeSignIn !== null) tabs.activate(beforeSignIn);
  }

  // Whichever page it was shown on: another may be in front since.
  function takeAway(message: string): void {
    for (const { page } of openPages.values()) page.channel.withdraw(message);
  }
  /** The installed fonts, for the server of each place in turn. */
  let installed: InstalledFonts | null = null;
  function onFailed(message: string): void {
    told.notice = message;
    tellEveryPage({ type: "notice", message });
    sendAgentsStatus();
    sendUnavailable();
  }

  const startLink = (events: LinkEvents, first: boolean): ServerLink => {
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
        agentOpened: (document) => tabs.agentOpened(document),
        settle: (document) => tabs.settle(document),
        resume: (document) => tabs.resume(document),
        closed: (document, message) => tabs.closed(document, message),
        // On the page of that design if it is open, else on the one in front.
        report: (message, path) => (pageAt(path) ?? shownPage()).channel.report(message),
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
      join: first ? localJoin : null,
      askToJoin: options.askToJoin ?? ((identity, origin) => askToJoin(window, identity, origin)),
      ...events,
    });
    if (installed !== null) link.installedFonts(installed);
    return link;
  };

  // --- The place the window is in -----------------------------------------------------------------

  const credentials = createCredentials({
    tokens: data("servers.json"),
    headers: data("server-headers.json"),
    vault: options.vault ?? systemVault(),
  });
  const placesStore = createPlacesStore(data("places.json"));
  const asked = options.join ?? null;
  const localJoin = asked !== null && isLocalAddress(asked) ? asked : null;

  /** The project the window starts on, or why it is none; `null`: this machine. */
  function firstPlace(): RemoteAddress | string | null {
    if (localJoin !== null) return null;
    if (asked !== null) return joined(asked);
    // The file asked for is on this machine.
    const { last } = placesStore;
    return options.file !== null || last === null ? null : remoteAddress(last.origin, last.project);
  }
  function joined(address: string): RemoteAddress | string {
    const at = readRemoteAddress(address);
    const file = options.joinHeaders ?? null;
    if (typeof at === "string" || file === null) return at;
    const given = headersOf(file);
    if (!given.ok) return given.message;
    credentials.of(at.origin).lendHeaders(given.headers);
    return at;
  }

  const places = createPlaces({
    store: placesStore,
    credentials,
    look: lookAtServer,
    invitation: createInvitationClient,
    first: firstPlace(),
    local: startLink,
    remote: createRemoteLink,
    events: {
      onReached,
      onChanged,
      onFailed,
      report(message) {
        // Home says it itself, with what to do about it.
        if (places.away === null || tabs.active !== null) status(message);
      },
      withdraw: takeAway,
    },
    ask: askSignIn,
    onAccount: (account) => windowPage.channel.tell({ type: "account", account }),
    leave: () => tabs.leaveAll(),
    onArrived,
    onChange: placesChanged,
  });

  function placesChanged(): void {
    if (window.isDestroyed()) return;
    windowPage.channel.tell({ type: "places", report: places.report() });
    sendUnavailable();
    sendAgentsStatus();
  }

  function onArrived(): void {
    if (window.isDestroyed()) return;
    told.notice = null;
    told.fonts = [];
    activity = { agents: [], calls: [] };
    work = null;
    // It was for the server of the place before.
    setups.end(null);
    agentsReports.forget();
    tellEveryPage({ type: "notice", message: null });
    tellEveryPage({ type: "fonts", faces: [] });
    endSignIn();
    beforeSignIn = null;
    windowPage.channel.tell({ type: "sign-in", ask: null });
    windowPage.channel.tell({ type: "account", account: null });
    requests.forget();
    buildMenu();
    placesChanged();
    requests.listHome();
    sendAgents(shownPage());
  }

  const onWake = () => {
    if (!places.link.remote) return;
    for (const { page } of openPages.values()) page.links.cut();
    places.wake();
  };
  powerMonitor.on("resume", onWake);
  window.once("closed", () => powerMonitor.off("resume", onWake));

  async function setAccess(origin: string, id: string, secret: string): Promise<void> {
    const refused = await places.servers.setAccess(origin, id, secret);
    if (refused === undefined || window.isDestroyed()) return;
    windowPage.channel.send({ type: "server-access", origin, refused });
  }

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

  /** The files the window opened are opened again on a server that is another one. */
  async function openAgain(): Promise<void> {
    await tabs.reopen();
    // A page the server let go of, its person signed out, goes on.
    if (places.link.remote)
      for (const { path, page } of tabs.list()) page.channel.tell({ type: "document", path });
    places.link.shown(tabs.active?.document ?? null);
  }

  function onReached({ owned, agents, client }: Reached, again: boolean): void {
    if (window.isDestroyed()) return;
    if (!agents.on) told.notice = agents.message;
    else if (owned) told.notice = null;
    else {
      told.notice =
        `This window is on the agentdesign server at ${client.address}, which goes on once the ` +
        "window closes.";
      // Home says whose project it is.
      if (places.link.remote) told.notice = null;
    }
    tellEveryPage({ type: "notice", message: told.notice });
    if (again) {
      takeAway(NO_ANSWER);
      void openAgain();
      if (tabs.active === null) requests.listHome();
    }
    buildMenu();
    placesChanged();
    onChanged("fonts");
    onChanged("agents");
  }

  let homeTimer: ReturnType<typeof setTimeout> | undefined;
  function onChanged(list: HostList): void {
    if (list === "agents" || list === "work") reportAgentsSoon();
    else if (list === "fonts") void refreshFonts();
    else if (list === "files") {
      homeTimer ??= setTimeout(() => {
        homeTimer = undefined;
        // Only while Home is what the window shows: a document hides it.
        if (tabs.active === null && !window.isDestroyed()) requests.listHome();
      }, HOME_LIST_MS);
    }
  }

  async function refreshFonts(): Promise<void> {
    const faces = await requests.fonts();
    if (faces === null) return;
    told.fonts = faces;
    tellEveryPage({ type: "fonts", faces });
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
  const requests: PageRequests = createPageRequests({
    link: () => places.link,
    pickImageFile,
    chooseFolder: chooseProjectsFolder,
    reveal: (path) => shell.showItemInFolder(path),
    openPath: (path) => void openPath(path),
    home: (message) => {
      if (!window.isDestroyed()) windowPage.channel.send(message);
    },
    report: status,
  });

  // --- Tabs ---------------------------------------------------------------------------------------

  const tabs: Tabs<DocumentPage> = createTabs<DocumentPage>({
    prepare: nextPage.prepare,
    createPage: createDocumentPage,
    open: (path) => requests.act("open", { path }),
    create: () => requests.act("new", {}),
    leave: requests.leave,
    quit: (discard) => places.link.quit(discard),
    onShow: showTab,
    onChange: tabsChanged,
    report: status,
  });

  function showTab(shown: Tab<DocumentPage> | null, left: Tab<DocumentPage> | null): void {
    if (window.isDestroyed()) return;
    noteShown();
    places.link.shown(shown?.document ?? null);
    nextPage.homeShows(shown === null);
    if (shown !== null) leaveSettings();
    shown?.page.view.setVisible(true);
    if (left !== null) {
      left.page.view.setVisible(false);
      left.page.channel.send({ type: "background" });
    }
    window.setTitle(titleOf(shown));
    if (agentsOpen) {
      // One panel, whatever the window shows: it follows to the page in front.
      hideAgents(left === null ? windowPage : left.page);
      sendAgents(shownPage());
    }
    focusShown();
    // Home shows, listed afresh. The window that leaves its server asks it for nothing more.
    if (shown === null && !places.leaving) requests.listHome();
    menu?.setAvailable(keysPage().available);
  }

  /**
   * Opens the field over a tab's name in the bar, the keys going to it: another tab shown meanwhile
   * (one the person opened just before) does not take them away.
   */
  function editTabName(id: number): void {
    if (!tabs.list().some((tab) => tab.id === id) || window.isDestroyed()) return;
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
      tabs: tabs.list().map(({ id, path, unsaved, agents }) => ({
        id,
        name: projectName(path),
        path,
        unsaved,
        agents: [...agents],
      })),
      active: tabs.active?.id ?? null,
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
    if (!window.isDestroyed()) window.setTitle(titleOf(tabs.active));
    const bar = JSON.stringify([tabs.active?.id, tabs.list().map(({ id, path }) => [id, path])]);
    // A save lasts some milliseconds: only one that goes on shows in the bar, which never flickers.
    if (bar === barSent) tabsTimer ??= setTimeout(reportTabs, TABS_REPORT_MS);
    else reportTabs();
    barSent = bar;
    sendUnavailable();
    setups.follow();
    // Who works in a document shows in the panel too, and a tab closed takes its marks with it.
    reportAgentsSoon();
  }

  /** What only the main process knows: the palette shows these dimmed, the menu disables them. */
  function sendUnavailable(): void {
    const count = tabs.list().length;
    const unavailable: MainActionId[] =
      places.link.now === null || places.link.now.agents.on ? [] : ["copy-mcp-url"];
    if (count === 0) unavailable.push("next-tab", "previous-tab");
    if (shownHistory.next(-1) === null) unavailable.push("back");
    if (shownHistory.next(1) === null) unavailable.push("forward");
    // Home is the first.
    unavailable.push(...TAB_ACTIONS.slice(count + 1));
    if (places.link.remote) unavailable.push(...FILE_ACTIONS);
    if (signingIn) unavailable.splice(0, Infinity, ...MAIN_ACTIONS.filter((id) => !EDIT.has(id)));
    if (unavailable.join() === told.unavailable.join()) return;
    told.unavailable = unavailable;
    tellEveryPage({ type: "unavailable", actions: unavailable });
    menu?.setAvailable(keysPage().available);
  }

  // --- The Agents panel (#172): in front of what the window shows, over each page in turn ---------

  let activity: AgentsActivity = { agents: [], calls: [] };
  /** `null`: the server does not tell it, or not now. What it said before may no longer hold. */
  let work: AgentWork | null = null;
  let agentsOpen = false;
  const agentsReports = createLatestReport();
  /** The client the panel's snippets are for. */
  let agentsClient: AgentClient = "claude-code";
  /** The client being connected, whatever shows (#32). */
  const setups = createAgentSetups({
    tabs: () => tabs.list(),
    front: () => tabs.active?.id ?? null,
    environment: () => places.link.now?.environment ?? null,
    place() {
      const { now, remote } = places.link;
      const serves = now?.serves ?? null;
      if (serves === null) return { project: "This computer", remote };
      const project = remote ? `${serves}, on ${new URL(now!.client.address).host}` : serves;
      return { project, remote };
    },
    now: () => Date.now(),
    activity: () => requests.agents(),
  });
  let agentsTimer: ReturnType<typeof setTimeout> | undefined;
  /** The absolute path of the stdio bridge (`scripts/build.ts`). */
  const bridge = resolve(options.distDir, "mcp.mjs");

  function serverStatus(): AgentServerStatus {
    const agents = places.link.now?.agents;
    if (agents === undefined) {
      const message =
        told.notice ??
        places.away?.message ??
        (places.link.remote
          ? "The server does not answer now."
          : "agentdesign's server is starting.");
      return { state: "off", reason: "failed", message };
    }
    return agents.on
      ? { state: "on", url: agents.url }
      : { state: "off", reason: agents.reason, message: agents.message };
  }

  /** Sends the top bar what its Agents item shows. */
  function sendAgentsStatus(): void {
    // At its start, it says nothing until there is something to say.
    const silent = told.notice === null && places.away === null && !places.link.remote;
    if (places.link.now === null && silent) return;
    windowPage.channel.send({
      type: "agents-status",
      status: { server: serverStatus(), open: agentsOpen },
    });
  }

  /** Sends `page` the panel's content, if it is open and `page` is the one in front. */
  function sendAgents(page: Page, focus = false): void {
    if (!agentsOpen || page !== shownPage()) return;
    const setup = setups.report();
    const about = { server: serverStatus(), bridge, client: agentsClient, setup };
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
      work = null;
      agentsReports.forget();
    }
    sendAgentsStatus();
    reportAgentsSoon();
  }

  function reportAgentsSoon(): void {
    if (!agentsOpen && !setups.active) return;
    agentsTimer ??= setTimeout(async () => {
      agentsTimer = undefined;
      const isLatest = agentsReports.ask();
      const tellSetup = setups.ask();
      // The calls first: the work names none the list lacks, unless it was made since.
      const calls = await requests.agents();
      const latest = await requests.work();
      if (!isLatest()) return;
      tellSetup(calls, latest);
      if (!agentsOpen) return;
      activity = calls ?? activity;
      work = latest;
      if (!window.isDestroyed()) sendAgents(shownPage());
    }, AGENTS_REPORT_MS);
  }

  /**
   * Copies the snippet that connects `client`, as the panel shows it, or what to ask it first, and
   * answers its page. With the snippet, its connection is followed.
   */
  async function copySnippet(
    client: AgentClient,
    form: SetupText,
    channel: PageChannel,
  ): Promise<void> {
    let ok = false;
    try {
      const agents = places.link.now?.agents;
      const design = setups.report()?.design ?? null;
      const text =
        form === "request"
          ? design && firstRequest(design)
          : agents?.on === true
            ? connectSnippet(client, form, { url: agents.url, bridge })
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
    reportAgentsSoon();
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
    act: requests.act,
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
    report(message) {
      // On the page that shows it: another may be in front once it goes.
      const { channel } = shownPage();
      channel.report(message);
      return () => channel.withdraw(message);
    },
  });
  const openPath = (path: string) => fileActions.open(path);

  /** Runs an action of the page that has the keys. */
  function toRenderer(action: RendererActionId): void {
    // In the field over a tab's name, Select All is the field's. Any other action is for what the
    // window shows, never for Home hidden behind a document: it leaves the field, which renames.
    if (editedTab !== null && action !== "select-all") endTabEdit();
    keysPage().channel.send({ type: "menu", action });
  }

  function buildMenu(): void {
    menu = setUpMenu(platform, window, tabs, () => places.link, {
      toRenderer,
      unavailable: () => told.unavailable,
      openPath,
      exportBundle: () => fileActions.exportBundle(),
      askExport: () => tabs.active?.page.channel.send({ type: "export-ask" }),
      newFile: () => void tabs.create(),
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
      edited: () => (editedTab === null ? (tabs.active?.page ?? null) : null),
    });
    menu.setAvailable(keysPage().available);
  }
  buildMenu();
  placesChanged();
  // Home, before anything is opened.
  noteShown();
  closeWhenSaved(window, tabs, renderer);

  if (options.file !== null) void openPath(options.file);
  await Promise.all([places.start(), window.loadURL(RENDERER_URL)]);
  if (!window.isDestroyed()) nextPage.homeShows(tabs.active === null);
  return {
    window,
    tabs,
    get page() {
      return shownPage().contents;
    },
    get link() {
      return places.link;
    },
    renderer,
    openPath,
    exportBundle: () => fileActions.exportBundle(),
  };
}

/** The headers in the file at `path`, or why there are none. */
function headersOf(path: string): ReturnType<typeof readHeaders> {
  try {
    const read = readHeaders(readFileSync(path, "utf8"));
    return read.ok ? read : { ok: false, message: `${path}: ${read.message}` };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `The headers of --join-headers could not be read: ${why}` };
  }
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
function titleOf(tab: Tab | null): string {
  return tab === null ? "agentdesign" : `${basename(tab.path)} — agentdesign`;
}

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
  tabs: Tabs<DocumentPage>,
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
    run: (action) => main[action](),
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

/** What is done to files of this machine: a server elsewhere has none of them. */
const FILE_ACTIONS: readonly MainActionId[] = [
  "open",
  "rename",
  "move-to",
  "save-copy",
  "export",
  "export-bundle",
];
/** What a field takes, even one that asks to sign in. */
const EDIT: ReadonlySet<MainActionId> = new Set(["undo", "redo"]);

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
  tabs: Tabs<DocumentPage>,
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
