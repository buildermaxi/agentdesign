import {
  listedThumbnailPath,
  type PlaceList,
  actionById,
  type AgentClient,
  type AgentsReport,
  type AgentsStatus,
  type AppSettings,
  type Author,
  type BridgeApi,
  type CachedFontFace,
  type ChosenImage,
  type CommandName,
  type CommandOutput,
  type CopyOutcome,
  type CodeAnswer,
  type CommentId,
  type ExecuteResult,
  type ExportFormat,
  type ExportOutcome,
  type FontAdded,
  type FontFamilies,
  type GivenCode,
  type InstalledFonts,
  type LibraryReport,
  type MainActionId,
  type MainMessage,
  MAX_LIBRARY_PATH_LENGTH,
  type NodeId,
  type PageId,
  type PlacesReport,
  type ProjectsReport,
  parseMainMessage,
  type Patch,
  readCodeFor,
  readMainAction,
  type RemotePlace,
  type ResolvedImage,
  type RunnableActionId,
  type Session,
  type SetupText,
  type SignInAsked,
  TAB_BAR_HEIGHT,
  type TabsReport,
  type Timers,
} from "@opendesign/core";
import {
  type CommandRefusal,
  type CommandRun,
  createEditor,
  type Editor,
  type EditorOptions,
  type CanvasActionId,
  type CanvasTool,
  type GestureHost,
  type SelectedText,
  type ViewState,
} from "./editor.ts";
import { actionsFor, APP_CAPABILITIES, type Capabilities, WRITING } from "./capabilities.ts";
import { fontUrl, type ResourceUrls, SERVER_RESOURCES } from "./resources.ts";
import { type ChangedBoards, createChangedBoards } from "./changed-boards.ts";
import { CodeDialog, type CodeTried } from "./code-dialog.tsx";
import { ExportDialog, type ExportTried, exportedNodes } from "./export-dialog.tsx";
import { createGate, SignIn } from "./sign-in.tsx";
import type { CommentWork, UndoCommentRun } from "./comments.ts";
import { type CanvasMessage, createInserter, type Inserter } from "./insert.ts";
import { type Copier, createCopier, type ReadImage } from "./layer-copy.ts";
import { familyCheck, installedProbe } from "./missing-resources.ts";
import { type Actions, createActions } from "./actions.ts";
import { computed, effect, type ReadonlySignal, type Signal, signal } from "@preact/signals";
import { h, render } from "preact";
import { CULLING_HOOK, CULLING_MIN_NODES } from "./culling.ts";
import { type PendingField, pendingFields, settleDrafts } from "./drafts.ts";
import {
  canvasInsets,
  createPanelLayout,
  leftEnd,
  type PanelFonts,
  type PanelGesture,
  type PanelHost,
} from "./panel-host.ts";
import { createNotesDraft, type NotesDraft } from "./notes-draft.ts";
import { type OverlapActions, OverlapChoice } from "./overlap-choice.tsx";
import type { OverlapShown } from "./overlap-words.ts";
import { createPanelStore, type PanelStore } from "./panel-store.ts";
import { Shell } from "./panels.tsx";
import type { ToolbarHost } from "./toolbar.tsx";
import { AgentsItem, AgentsPanel, ConnectDialog, focusAgents } from "./agents-panel.tsx";
import type { CopiedText, SetupActions } from "./agent-setup.tsx";
import type { ReviewedDesign } from "./agent-review.tsx";
import { type Away, stepNodes } from "./away-work.ts";
import { createDialogs } from "./dialog.tsx";
import { folderLabel, thisMachine } from "./place-names.ts";
import { type LibraryCleanupActions, LibraryView, type LibraryStep } from "./library.tsx";
import { type CopiedPlace, isOnThisMachine, LeaveServerDialog } from "./servers.tsx";
import { SettingsItem, type SettingsSectionId, SettingsView } from "./settings.tsx";
import { HomeFrame, type HomeNavProps } from "./home-nav.tsx";
import type { HomePlaces } from "./home-place.tsx";
import { hasEnvironments, isPlace } from "./environments.ts";
import { type HomeFiles, HomeView, type PageAccount } from "./home.tsx";
import { followSwipes } from "./swipe.ts";
import { PaletteItem, TabBar } from "./tabs.tsx";
import {
  createFontRegistry,
  type FontSet,
  listInstalledFonts,
  type MakeFontFace,
} from "./fonts.ts";

/**
 * How long a gesture may go without input before it ends on its own (#58): it is committed, saved
 * and one history entry. A drag that goes on after it starts a new gesture.
 */
export const GESTURE_IDLE_MS = 3000;

/**
 * The renderer: shows the document it is given (`follow`) as a scene, and turns what the person does
 * into commands of its session. The document itself, its history and its file are a server's (#268):
 * what follows it there is `following.ts`. One runs in each page (#167): the window's own, and each
 * open document's.
 */
export type RendererOptions = {
  bridge: BridgeApi;
  /**
   * Which page this is: the window's own, with the tab bar and Home (the default), or a document's,
   * laid out below the bar.
   */
  page?: "window" | "document";
  /** Where the app draws itself; usually `document.body`. */
  container: HTMLElement;
  /** Milliseconds, for the session's history merging. */
  now?: () => number;
  /** What the editor measures and times with; the DOM's and the window's by default. */
  editor?: Pick<EditorOptions, "measure" | "imageSize" | "timers" | "isMac" | "metrics">;
  /** The gestures' idle timer; the window's by default. */
  timers?: Timers;
  /**
   * How the installed fonts are listed and the cache's faces registered: Local Font Access,
   * `document.fonts` and the page's `FontFace` by default.
   */
  fonts?: {
    list?: () => Promise<InstalledFonts>;
    set?: FontSet;
    make?: MakeFontFace;
  };
  /** Who the page is for, on a server where one signs in (#270): Home says it. */
  account?: PageAccount;
  /** What the page may do and has around it (#266): everything of the app by default. */
  capabilities?: Capabilities;
  /** Where images and fonts load from; the server's address for what needs no document by default. */
  resources?: ResourceUrls;
  /** Reads the bytes of an image at its address (`resources`): over the page's network by default. */
  readImage?: (address: string) => Promise<ReadImage>;
  /** Whether this computer has a font family: told by the width of a text by default. */
  installed?: (family: string) => boolean;
  /** Called after the canvas's selection changed, with the new one. */
  onSelection?: (ids: readonly NodeId[]) => void;
  /** Called after the person changed the document. */
  onEdited?: () => void;
  /** Called once a font file did not load (`Renderer.failedFonts`). */
  onFontFailed?: () => void;
};

/** What a page does with the renderer it started. */
export type Renderer = {
  /**
   * Shows a document kept by someone else, in place of the one shown. What the person does goes to
   * its `session`, and the renderer is told of what else changes (`followed`).
   */
  follow(target: Followed): void;
  /** The document followed holds `patches` now, which its `session` did not return. */
  followed(patches: readonly Patch[]): void;
  /** What its host tells beside its text changed: who works in it, what may be undone. */
  stateChanged(): void;
  /** Shows no document any more: what the person was in the middle of is kept, as by `settle`. */
  leave(): void;
  /** The gesture going on in the document followed was taken back: the editor stops there. */
  stopped(): void;
  /** Ends what the person is in the middle of, kept: their typing, their drag. */
  settle(): void;
  /**
   * Goes to the layer of `Followed.overlap`, with the keys on its choice. `hidden`: it cannot be shown.
   * `refused`: a field holds a text that is, which would go with the selection.
   */
  showOverlap(): "shown" | "hidden" | "refused";
  /** What would be lost if the panels were replaced without committing. */
  pendingFields(): PendingField[];
  /**
   * As `settle`, and the person changes nothing more until `release`. Gives the texts that
   * were refused, which stay in their fields.
   */
  hold(): string[];
  release(): void;
  /** Undo or Redo, as the app's menu does: in a text field, the field's. */
  history(kind: "undo" | "redo"): void;
  /** What is shown of the open document now, to `follow` it again as it was left. */
  viewState(): ViewState | undefined;
  /** Asks again for the images of the document that did not load. */
  reloadImages(): void;
  /** Asks again for the font files that did not load. */
  reloadFonts(): void;
  /** The keys (`fontFamilyKey`) of the families whose file did not load. */
  failedFonts(): ReadonlySet<string>;
  /** Shows `message` over the canvas until it is closed; `null` takes away the one shown. */
  say(message: CanvasMessage | null): void;
  /** The message shown, unless the person closed it. */
  said(): CanvasMessage | null;
};

export type Followed = {
  /** Tells it from the documents shown before. */
  generation: number;
  /** Its document is changed in place before each `followed`. */
  session: HumanSession;
  view?: ViewState | undefined;
  /** What agents did in it since the person last saw it, for as long as it is followed. */
  away: Away;
  /** What the person made that someone else's change stands against, and the choice between them. */
  overlap: OverlapActions & { shown: ReadonlySignal<OverlapShown | null> };
};

/** A document as the person's hand changes it, and what its host tells of it. */
export type HumanSession = Pick<
  Session,
  | "document"
  | "gesture"
  | "canUndo"
  | "canRedo"
  | "beginGesture"
  | "commitGesture"
  | "cancelGesture"
  | "undo"
  | "redo"
> & {
  execute<N extends string>(
    name: N,
    input: unknown,
    meta: { author: Author; time: number },
  ): ExecuteResult<CommandOutput<N>>;
  /** Whether the person may change the document now. */
  readonly writable: boolean;
  /** Input came in the open gesture. */
  renewGesture(time: number): void;
  /** The nodes each agent said it works on. */
  working(): readonly { agent: string; nodeIds: readonly NodeId[] }[];
  /** The agent that took comment `id`, if one did. */
  claimedBy(id: CommentId): string | undefined;
  /** What can still be undone of what was made for comment `id` (#206). */
  commentWork(id: CommentId): CommentWork;
  /** Which opening of the document it is on its server, once that is known. */
  opening(): Opening | null;
  /** Undoes it, whoever made it, as the person's own change. */
  undoComment(id: CommentId): Promise<UndoCommentRun>;
};

/** An opening of a document on its server, and how far the page is with it. */
export type Opening = {
  document: string;
  generation: number;
  /** The last change of the server's that the page shows. */
  revision: number;
  /** The person changed something that the server did not answer: only the page has it. */
  unanswered: boolean;
};

/** How long the Agents panel says that a snippet was copied. */
export const COPIED_MS = 2000;

type Open = {
  generation: number;
  session: HumanSession;
  /** The person could change it when it was shown: the editor and the panels are built for one. */
  writable: boolean;
  editor: Editor;
  /** The document is about to be closed (`Renderer.hold`): no human edit runs. */
  held: boolean;
  /** The open gesture's idle timer. */
  idle: unknown;
  /** What the panels read: the document from patches, the editor's state as signals. */
  store: PanelStore;
  notes: NotesDraft;
  /** Which boards changed, for what the server tells of them. */
  boards: ChangedBoards;
  selection: Signal<readonly NodeId[]>;
  shownPage: Signal<PageId | null>;
  /** The token mode the canvas shows: view state, never saved. */
  shownMode: Signal<string>;
  working: Signal<ReadonlyMap<NodeId, readonly string[]>>;
  /** The part of a text selected in the text editor. */
  selectedText: Signal<SelectedText | null>;
  away: Away;
  overlap: Followed["overlap"];
  /** The choice beside a layer goes, with the editor it is over. */
  endOverlap: () => void;
};

const HUMAN: Author = { kind: "human" };

const HELD: CommandRefusal = {
  ok: false,
  reason: "held",
  message: "The document is being saved or closed: it cannot change now.",
};

const READ_ONLY: CommandRefusal = {
  ok: false,
  reason: "not-allowed",
  message: "This page only shows the design for now: it cannot change it.",
};

const NO_DOCUMENT: CommandRefusal = {
  ok: false,
  reason: "no-document-open",
  message: "No document is open: open or create a file in the app first.",
};

/** The `<input>` types the user types text in. */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
]);

export function startRenderer(options: RendererOptions): Renderer {
  const { bridge, container } = options;
  const capabilities = options.capabilities ?? APP_CAPABILITIES;
  const { native } = capabilities;
  const resources = options.resources ?? SERVER_RESOURCES;
  const installed = options.installed ?? installedProbe(options.container.ownerDocument);
  const thereActions = actionsFor(capabilities);
  const there: ReadonlySet<string> = new Set(thereActions.map(({ id }) => id));
  const inWindow = options.page !== "document";
  const now = options.now ?? (() => Date.now());
  const dom = container.ownerDocument;
  const timers: Timers = options.timers ?? {
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };

  const status = dom.createElement("div");
  status.className = "od-status";
  status.setAttribute("role", "alert");
  status.hidden = true;
  // About the app, not the document: opening or closing one leaves it in place.
  const notice = dom.createElement("div");
  notice.className = "od-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;
  // Home (#166): what the window's own page shows while no document's tab is.
  const empty = dom.createElement("div");
  empty.className = "od-empty";
  empty.hidden = !inWindow;
  // Settings: in the place of Home, or of a document whose page the main process hides.
  const settingsArea = dom.createElement("div");
  settingsArea.className = "od-settings-area";
  settingsArea.hidden = true;
  const tabBar = dom.createElement("div");
  const documentArea = dom.createElement("div");
  documentArea.className = "od-document";
  documentArea.hidden = true;
  // The Library screen (#71): over the document, which stays open and laid out behind it.
  const libraryArea = dom.createElement("div");
  libraryArea.className = "od-library-area";
  libraryArea.hidden = true;
  // The stage, below the banners: the Library screen covers it, never the status or the notice.
  const stage = dom.createElement("div");
  stage.className = "od-stage";
  // The Agents panel (#172): at the right, over any of them, which stay in use.
  const agentsArea = dom.createElement("div");
  agentsArea.className = "od-agents-area";
  agentsArea.hidden = true;
  // A comment's thread: in the place of the right panel, of the design's own.
  const threadArea = dom.createElement("div");
  threadArea.className = "od-thread-area";
  threadArea.hidden = true;
  // What a page says of its connection (`connection-notice.tsx`): over the top of the canvas, and of what
  // covers it.
  const connectionArea = dom.createElement("div");
  connectionArea.className = "od-connection-area";
  stage.append(empty, settingsArea, documentArea, threadArea, libraryArea, agentsArea);
  stage.append(connectionArea);
  if (inWindow) container.append(tabBar);
  container.append(notice, status, stage);
  // The canvas sits between the panels; the editor of each document draws into it.
  const canvas = dom.createElement("div");
  canvas.className = "od-canvas";
  // The panels' layout is the page's: it outlives its editor.
  const layout = createPanelLayout();
  const panels = signal<PanelHost | null>(null);
  // What takes the place of the right panel takes its width too.
  effect(() => {
    for (const area of [agentsArea, threadArea]) area.style.width = `${layout.right.width.value}px`;
  });
  // Between the panels, or over all the page before the design is there.
  effect(() => {
    const { left, right } = panels.value === null ? { left: 0, right: 0 } : canvasInsets(layout);
    Object.assign(connectionArea.style, { left: `${left}px`, right: `${right}px` });
  });
  // What stands at the edge of the canvas stands beside the panel over it.
  effect(() => canvas.style.setProperty("--od-canvas-left", `${leftEnd(layout)}px`));
  /**
   * What the canvas's bars take of its bottom: more in a small window, where they take several lines, and
   * under the card that takes the person through what agents did.
   */
  const barsHeight = (): number => {
    const bars = documentArea.querySelector(".od-away-card, .od-bars:not(:has(.od-away-card))");
    return bars === null
      ? 0
      : canvas.getBoundingClientRect().bottom - bars.getBoundingClientRect().top;
  };
  // One of the two at a time: the thread is kept, what is written in it too, under the Agents panel.
  effect(() => {
    threadArea.hidden = !layout.thread.value || layout.agents.value;
  });
  /** The Agents panel was closed here, and the main process does not say so yet. */
  let agentsClosing = false;
  /**
   * Set at once, not in the next render: the thread's field takes the focus as it opens. The Agents
   * panel gives it its place.
   */
  const thread = {
    element: threadArea,
    shown(shows: boolean) {
      if (shows && layout.agents.peek()) {
        showAgents(null, false);
        agentsClosing = true;
        toggleAgents();
      }
      layout.thread.value = shows;
    },
  };
  const isMac = options.editor?.isMac ?? /Mac/.test(dom.defaultView?.navigator.platform ?? "");
  // Not over the tab bar, which scrolls sideways, nor what covers the window.
  if (isMac && native && inWindow) followSwipes(stage, (to) => bridge.send({ type: "swipe", to }));
  // The bar at the top of the window stays in use.
  const aboveOverlays = inWindow ? TAB_BAR_HEIGHT : 0;
  const dialogs = createDialogs(container, aboveOverlays, () => actions.changed());
  /** The main process's actions it cannot run now (`unavailable`). */
  let mainUnavailable: ReadonlySet<MainActionId> = new Set();
  const actions: Actions = createActions(container, {
    platform: isMac ? "mac" : "other",
    actions: thereActions,
    menu: native,
    available: (id, focus) => available(id, focus),
    covered: () => dialogs.shown || isAsked.peek(),
    clear: aboveOverlays,
    run: (id) => runAction(id),
    sendAvailability: (ids) => bridge.send({ type: "availability", available: ids }),
  });

  // The canvas's toolbar (#171), over its bottom: what it shows of the open document's editor.
  const canvasTool = signal<CanvasTool>("move");
  const canvasZoom = signal(1);
  const canvasMessage = signal<CanvasMessage | null>(null);
  /** What `Renderer.say` was given: under what the canvas says of the last paste, until that is closed. */
  const hostMessage = signal<CanvasMessage | null>(null);
  const toolbar: ToolbarHost = {
    platform: isMac ? "mac" : "other",
    tool: canvasTool,
    zoom: canvasZoom,
    message: computed(() => canvasMessage.value ?? hostMessage.value),
    version: actions.version,
    has: (id) => there.has(id) && (open?.writable !== false || !WRITING.has(id)),
    available: (id) => possible(id, null),
    arrangeable: () => open?.editor.arrangeable("align-left") ?? "few",
    run: (id) => actions.run(id),
    dismiss: () => ((canvasMessage.peek() === null ? hostMessage : canvasMessage).value = null),
    // Read once a document shows.
    get design() {
      return reviewed;
    },
    openAgents: native
      ? () => {
          if (agentsArea.hidden) toggleAgents();
          // Once it has what it was opened for.
          else timers.setTimeout(() => focusAgents(agentsArea), 0);
        }
      : null,
  };
  render(
    h(Shell, {
      layout,
      host: panels,
      canvas,
      toolbar,
      isMac,
      start: native ? { connectAgent: () => homeFiles.connectAgent() } : {},
    }),
    documentArea,
  );

  const view = dom.defaultView;
  const fontRegistry = createFontRegistry(
    options.fonts?.set ?? dom.fonts,
    options.fonts?.make ??
      ((family, source, descriptors) => new FontFace(family, source, descriptors)),
    // The main process downloads the Google Fonts families among them that the app lacks.
    (families) => bridge.send({ type: "fonts-used", families }),
    (source) => fontUrl(resources, source),
    options.onFontFailed,
  );

  const fontFamilies = signal<FontFamilies | null>(null);
  const cachedFonts = signal<readonly CachedFontFace[]>([]);
  let askedForFonts = false;
  /** The families asked of the main process (`font-add`), by request ID. */
  const addingFonts = new Map<number, (result: FontAdded) => void>();
  let fontAddId = 0;
  const panelFonts: PanelFonts = {
    families: fontFamilies,
    cached: cachedFonts,
    load() {
      // Asked again when the installed fonts could not be listed: the window may have them now.
      const known = fontFamilies.peek();
      if (askedForFonts || (known !== null && known.installedError === null)) return;
      askedForFonts = true;
      bridge.send({ type: "font-families-read" });
    },
    preview: (family) => fontRegistry.preview(family),
    add(family) {
      const id = ++fontAddId;
      return new Promise((resolve) => {
        addingFonts.set(id, resolve);
        bridge.send({ type: "font-add", id, family });
      });
    },
  };

  let open: Open | null = null;
  const tabsReport = signal<TabsReport | null>(null);
  /** The tab whose name is a field in the bar (#168). */
  const tabEditing = signal<number | null>(null);
  /** What the Settings screen shows, while it does. */
  const settings = signal<AppSettings | null>(null);
  const settingsShown = computed(() => settings.value !== null);
  const settingsSection = signal<SettingsSectionId>("general");
  /** The server whose connection the person asked Settings about. */
  const serverAsked = signal<string | null>(null);
  const online = signal(dom.defaultView?.navigator.onLine !== false);
  /** Where the window is, in the app, and the servers it may go to. */
  const placesReport = signal<PlacesReport | null>(null);
  const copiedPlace = signal<CopiedPlace | null>(null);
  let copiedPlaceTimer: unknown = null;
  const agentsStatus = signal<AgentsStatus | null>(null);
  const agentsReport = signal<AgentsReport | null>(null);
  const copiedSnippet = signal<CopiedText | null>(null);
  let copiedTimer: unknown = null;
  /** Opens the Agents panel, or closes it: the main process has it, for every page. */
  const toggleAgents = () => bridge.send({ type: "run-action", action: "agents" });
  /** Whether the person is asked to sign in, in the place of what the window shows. */
  const isAsked = signal(false);
  function drawTabBar(): void {
    render(
      h(TabBar, {
        places: placesReport,
        end: [
          h(PaletteItem, {
            platform: isMac ? "mac" : "other",
            disabled: isAsked,
            open: () =>
              native ? bridge.send({ type: "open-palette" }) : actions.run("command-palette"),
          }),
          ...(native
            ? [
                h(SettingsItem, {
                  settings,
                  platform: isMac ? "mac" : "other",
                  toggle: () => bridge.send({ type: "run-action", action: "settings" }),
                }),
                h("span", { class: "od-tabs-line", "aria-hidden": "true" }),
                h(AgentsItem, { status: agentsStatus, disabled: isAsked, toggle: toggleAgents }),
              ]
            : []),
        ],
        report: tabsReport,
        covered: settingsShown,
        platform: isMac ? "mac" : "other",
        // The app's bar is its window's title bar: a browser has its own.
        isMac: isMac && native,
        activate(id) {
          if (!native) closeLibrary();
          bridge.send({ type: "tab-activate", id });
        },
        close: (id) => bridge.send({ type: "tab-close", id }),
        move: (id, index) => bridge.send({ type: "tab-move", id, index }),
        editing: tabEditing,
        ...(native
          ? {
              newFile: () => bridge.send({ type: "run-action", action: "new" }),
              edit: (id: number) => bridge.send({ type: "tab-edit", id }),
            }
          : {}),
        rename(id, name) {
          if (tabEditing.value !== id) return;
          tabEditing.value = null;
          // Cut far past the longest name allowed, so that what is pasted is refused as too long.
          bridge.send({
            type: "tab-rename",
            id,
            name: name === null ? null : name.slice(0, MAX_LIBRARY_PATH_LENGTH),
          });
        },
      }),
      tabBar,
    );
  }
  if (inWindow) drawTabBar();
  // For `bun run perf` and the smoke test, which compare the canvas with culling on and off: a
  // number of nodes from which the open document's page is culled (0: always, `Infinity`: never,
  // none: the default). Nothing else reads or writes it.
  if (view !== null) {
    Object.defineProperty(view, CULLING_HOOK, {
      value: (nodes?: number) => open?.editor.setCullingFrom(nodes ?? CULLING_MIN_NODES),
    });
  }
  const projectsReport = signal<ProjectsReport | null>(null);
  const projectsMessage = signal<string | null>(null);
  /** True from an action on disk until its outcome arrives. */
  const projectsPending = signal(false);
  /** Asks the main process for Home's list again. */
  const readProjects = () => bridge.send({ type: "projects-read" });
  /** Sends a Home action that changes the disk: one at a time. */
  const projectsAction = (message: Parameters<typeof bridge.send>[0]) => {
    if (projectsPending.value) return;
    projectsPending.value = true;
    bridge.send(message);
  };
  const homeFiles: HomeFiles = {
    rename: (path, name) => projectsAction({ type: "projects-rename", path, name }),
    duplicate: (path) => projectsAction({ type: "projects-duplicate", path }),
    reveal: (path) => bridge.send({ type: "projects-reveal", path }),
    trash: (paths) => projectsAction({ type: "projects-trash", paths }),
    forget: (paths) => projectsAction({ type: "projects-forget", paths }),
    newFile: () => bridge.send({ type: "run-action", action: "new" }),
    openPicker: () => bridge.send({ type: "run-action", action: "open" }),
    connectAgent() {
      connecting = true;
      // The panel has what the dialog shows: opened first, it is behind it once one is connected.
      if (agentsReport.peek() === null) toggleAgents();
      else showConnect();
    },
    chooseFolder: () => bridge.send({ type: "projects-folder" }),
    pathForFile: (file) => bridge.pathForFile?.(file) ?? "",
    say: (text) => (projectsMessage.value = text),
  };
  /** Who signed in, to a server elsewhere: the page's, or the window's once its main process says. */
  const account = signal<PageAccount | null>(options.account ?? null);
  // The tabs of the other places stay in use beside it.
  const gate = createGate(stage, tabBar);
  const isElsewhere = () =>
    !isOnThisMachine(placesReport.peek()) || (native && account.peek() !== null);
  const placeLists = signal<readonly PlaceList[]>([]);
  const homePlaces: HomePlaces = {
    open: goTo,
    settings: showServers,
    look: (origin) => bridge.send({ type: "server-look", origin }),
    signIn: askCode,
    mark: (origin, mark) => bridge.send({ type: "environment-mark", origin, ...mark }),
  };
  /** The other places are of the window alone: a page in a browser is one. */
  const homeNav: HomeNavProps | null = native
    ? {
        places: placesReport,
        platform: isMac ? "mac" : "other",
        go: homePlaces,
        chooseFolder: homeFiles.chooseFolder,
      }
    : null;
  /** Another at each place: what was typed and selected in Home was about the files of the former. */
  let homeKey = "";
  function drawHome(): void {
    const lists = h(HomeView, {
      key: homeKey,
      report: projectsReport,
      message: projectsMessage,
      pending: projectsPending,
      isMac,
      now,
      timers,
      open: (path) => bridge.send({ type: "projects-open", path }),
      thumbnailUrl(hash) {
        const { here = null } = placesReport.peek() ?? {};
        // Seen from here, it can show while its server is away.
        return here === null ? resources.thumbnail(hash) : listedThumbnailPath(here, hash);
      },
      copyMcpUrl: () => actions.run("copy-mcp-url"),
      // Those of a server elsewhere are not files of this machine.
      files: native && !isElsewhere() ? homeFiles : null,
      account,
      ...(native
        ? {
            places: {
              report: placesReport,
              go: homePlaces,
              lists: placeLists,
              search: (on: boolean) => bridge.send({ type: "places-search", on }),
              openDesign: (place: RemotePlace | null, path: string) =>
                bridge.send({ type: "place-design", place, path }),
              tabOf(place: RemotePlace | null, path: string) {
                const tab = tabsReport.value?.tabs.find(
                  (one) => one.path === path && isPlace(one.source, place),
                );
                return tab === undefined
                  ? null
                  : () => bridge.send({ type: "tab-activate", id: tab.id });
              },
              hasOpen() {
                const { here = null } = placesReport.peek() ?? {};
                return here !== null && openFrom(here.origin, here.project).length > 0;
              },
            },
          }
        : {}),
    });
    render(h(HomeFrame, { nav: homeNav, children: lists }), empty);
  }
  /** The names of the open designs of a server, or of one project of it: two of one name say theirs. */
  const openFrom = (origin: string, project?: string, unsavedOnly = false): string[] => {
    const shown = (tabsReport.peek()?.tabs ?? []).flatMap(({ name, source, unsaved }) =>
      source?.origin === origin && (project === undefined || source.project === project)
        ? [{ name, of: source.name, unsaved }]
        : [],
    );
    return shown.flatMap(({ name, of, unsaved }) =>
      unsavedOnly && !unsaved
        ? []
        : shown.some((other) => other.name === name && other.of !== of)
          ? `${name} (${of})`
          : name,
    );
  };
  if (inWindow) {
    drawHome();
    // Back to the window: files may have changed on disk meanwhile.
    view?.addEventListener("focus", () => {
      if (!empty.hidden) readProjects();
    });
  }
  /** Home searches every place: it does with nothing in the one it lists. */
  const searchesAll = () => {
    const places = placesReport.peek();
    return places !== null && hasEnvironments(places);
  };
  /** Home's search field, while it has files to search. */
  const homeSearch = () => empty.querySelector<HTMLInputElement>(".od-home-search input");
  /** Home shows while neither a document nor, in the window, another tab does. */
  function showHome(): void {
    const shown =
      inWindow &&
      open === null &&
      (tabsReport.peek()?.active ?? null) === null &&
      !settingsShown.peek();
    // Shown again, it starts without the message of its last action.
    if (shown && empty.hidden) projectsMessage.value = null;
    empty.hidden = !shown;
  }

  // --- The place Home lists -----------------------------------------------------------------------

  /** This machine's own folder, kept while Home lists another place. */
  const localFolder = signal<{ label: string; path: string } | null>(null);
  const platform = isMac ? "mac" : "other";

  function showPlaces(report: PlacesReport): void {
    const before = placesReport.peek();
    placesReport.value = report;
    const { here } = report;
    const key = here === null ? "" : `${here.origin} ${here.project}`;
    const moved = key !== homeKey || isOnThisMachine(before) !== isOnThisMachine(report);
    if (!moved) return;
    homeKey = key;
    projectsReport.value = null;
    projectsMessage.value = null;
    projectsPending.value = false;
    drawHome();
  }

  /** Home lists `place`: what is open of the others stays. */
  function goTo(place: RemotePlace | null): void {
    dialogs.hide();
    bridge.send({ type: "place-open", place });
  }

  function showServers(): void {
    settingsSection.value = "servers";
    if (!settingsShown.peek()) bridge.send({ type: "run-action", action: "settings" });
  }

  /** Signs out of a server, or forgets it, once the person knows what goes with it. */
  function askLeave(act: "sign-out" | "remove", origin: string): void {
    dialogs.show(
      h(LeaveServerDialog, {
        act,
        origin,
        here: placesReport.peek()?.here?.origin === origin,
        open: openFrom(origin),
        unsaved: openFrom(origin, undefined, true),
        platform,
        confirm() {
          dialogs.hide();
          bridge.send({ type: act === "remove" ? "server-remove" : "sign-out", origin });
        },
        close: dialogs.hide,
      }),
      dialogs.hide,
    );
  }

  const codeTried = signal<CodeTried>({ busy: false, answer: null });
  /** The last code given: what is answered of an earlier one is not of what is typed now. */
  let codeAsks = 0;
  function giveCode(given: GivenCode | null, use = false): void {
    codeAsks++;
    codeTried.value = { busy: use, answer: null };
    if (given !== null) bridge.send({ type: "server-code", ask: codeAsks, use, ...given });
  }
  /** `origin`: the server to sign in to again; `null`: one to add. */
  function askCode(origin: string | null): void {
    giveCode(null);
    dialogs.show(
      h(CodeDialog, {
        origin,
        tried: codeTried,
        places: placesReport,
        platform,
        look: giveCode,
        use: (given) => giveCode(given, true),
        close: dialogs.hide,
      }),
      dialogs.hide,
      // One being used is used all the same: its server is in the list once it is.
      () => giveCode(null),
    );
  }
  function showCodeAnswer(answer: CodeAnswer): void {
    codeTried.value = { busy: false, answer };
    if (signInAsked !== null) return showSignIn(signInAsked);
    if (answer.is !== "in") return;
    dialogs.hide();
    // The button that opened it went with the card of who has no server.
    const lost = dom.activeElement === null || dom.activeElement === dom.body;
    if (lost) settingsArea.querySelector<HTMLElement>(".od-settings")?.focus();
  }

  /** What is asked of the person in the place of what shows, while it is. */
  let signInAsked: SignInAsked | null = null;
  /**
   * What was said of a text typed over since. The question comes again with it each time the server is
   * looked at: it is not of what is there now, until that is sent.
   */
  const corrected = new Set<string>();
  function showSignIn(ask: SignInAsked | null): void {
    // The keys are for it, and a dialog would keep them.
    if (ask !== null && signInAsked === null) dialogs.hide();
    // The same is asked again each time the server is looked at: what is said of the code typed stays,
    // until it is sent.
    const goesOn = ask !== null && ask.id === signInAsked?.id && !ask.busy;
    if (ask !== signInAsked && !goesOn) giveCode(null);
    if (!goesOn) corrected.clear();
    if (ask !== null && ask.message !== null && corrected.has(ask.message)) {
      ask = { ...ask, message: null };
    }
    signInAsked = ask;
    isAsked.value = ask !== null;
    if (ask === null) {
      gate.hide();
      return actions.changed();
    }
    actions.close();
    const { id, place, busy } = ask;
    const { answer } = codeTried.peek();
    gate.show(
      h(SignIn, {
        // What was typed for one place is not kept for another.
        key: id,
        place,
        busy,
        message: answer?.is === "refused" ? answer.message : ask.message,
        why: ask.why,
        project: ask.project,
        invitation: answer?.is === "good" ? answer.invitation : null,
        signIn(token) {
          corrected.clear();
          bridge.send({ type: "sign-in", id, token });
        },
        app: { machine: thisMachine(platform), typed: lookAtTyped },
        leave: { label: `Work on ${thisMachine(platform)}`, run: () => goTo(null) },
      }),
    );
    actions.changed();
  }
  function lookAtTyped(text: string): void {
    if (signInAsked === null) return;
    const { origin } = signInAsked;
    const code = readCodeFor(origin, text);
    // What was refused is no longer what is there.
    if (signInAsked.message !== null) corrected.add(signInAsked.message);
    signInAsked = { ...signInAsked, message: null };
    giveCode(code.ok ? { origin, code: code.value } : null);
    showSignIn(signInAsked);
  }

  function showCopiedPlace(copied: CopiedPlace): void {
    if (copiedPlaceTimer !== null) timers.clearTimeout(copiedPlaceTimer);
    copiedPlace.value = copied;
    copiedPlaceTimer = timers.setTimeout(() => {
      copiedPlaceTimer = null;
      copiedPlace.value = null;
    }, COPIED_MS);
  }

  /** Escape leaves Settings, wherever the focus is: what is over them takes its own first. */
  const settingsKeys = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (actions.mode() !== null || dialogs.shown || libraryShown || isTyping(dom.activeElement))
      return;
    event.preventDefault();
    bridge.send({ type: "settings-close" });
  };

  /** Shows the Settings screen with `shows`, or takes it away for what the window shows. */
  function showSettings(shows: AppSettings | null, server: string | null): void {
    const shown = settingsShown.peek();
    if (server !== null && !shown) settingsSection.value = "servers";
    if (server !== null || shows === null) serverAsked.value = server;
    settings.value = shows;
    if (shown === (shows !== null)) return;
    settingsArea.hidden = shows === null;
    if (shows === null) {
      // Its dialogs go with it, and the library opened over it: it would hide what shows next.
      dialogs.hide();
      closeLibrary();
      const focused = settingsArea.contains(dom.activeElement) || dom.activeElement === dom.body;
      view?.removeEventListener("keydown", settingsKeys);
      render(null, settingsArea);
      settingsSection.value = "general";
      showHome();
      if (focused && !empty.hidden) empty.querySelector<HTMLElement>(".od-home")?.focus();
    } else {
      closeLibrary();
      actions.close();
      dialogs.hide();
      projectsMessage.value = null;
      view?.addEventListener("keydown", settingsKeys);
      showHome();
      render(
        h(SettingsView, {
          section: settingsSection,
          settings,
          report: projectsReport,
          message: projectsMessage,
          platform,
          setAppearance: (appearance) => bridge.send({ type: "appearance", appearance }),
          chooseFolder: homeFiles.chooseFolder,
          showShortcuts: () => actions.run("keyboard-shortcuts"),
          servers: {
            places: placesReport,
            folder: localFolder,
            copied: copiedPlace,
            open: goTo,
            copy: (what) => bridge.send({ type: "place-copy", what }),
            look: (origin: string) => bridge.send({ type: "server-look", origin }),
            pause: (origin: string) => bridge.send({ type: "server-pause", origin }),
            asked: serverAsked,
            online,
            now,
            timers,
            add: () => askCode(null),
            askCode,
            askSignOut: (origin: string) => askLeave("sign-out", origin),
            askRemove: (origin: string) => askLeave("remove", origin),
            readGuide: () => bridge.send({ type: "server-guide" }),
          },
        }),
        settingsArea,
      );
    }
    actions.changed();
  }

  /** Tells the panels' signals apart per document: a new one renders new panels. */
  let panelKey = 0;
  const libraryReport = signal<LibraryReport | null>(null);
  const libraryMessage = signal<string | null>(null);
  const libraryStep = signal<LibraryStep>("list");
  /** True from a confirmation until its outcome arrives. */
  const libraryPending = signal(false);
  let libraryShown = false;
  /**
   * While the Library screen is shown, the keys stop at it: the canvas behind, which listens on
   * the window, never gets them. Escape closes it. The palette, over it, keeps its own keys.
   */
  const libraryKeys = (event: KeyboardEvent) => {
    if (actions.mode() !== null || dialogs.shown) return;
    // Immediate: a key sent to the window itself reaches its other listeners otherwise.
    event.stopImmediatePropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      // The Agents panel is over the screen: with the focus in it, it closes first.
      if (agentsArea.contains(event.target as Node | null)) toggleAgents();
      else closeLibrary();
    }
  };

  /** What connects an agent shows once the Agents panel's report comes. */
  let connecting = false;
  const pickClient = (client: AgentClient) => bridge.send({ type: "agents-client", client });

  const copyText = (client: AgentClient, form: SetupText) =>
    bridge.send({ type: "copy-snippet", client, form });
  const setupActions: SetupActions = {
    copy: (client) => copyText(client, "request"),
    end: (agent) => bridge.send({ type: "agent-setup", agent }),
  };

  function showConnect(): void {
    connecting = false;
    dialogs.show(
      h(ConnectDialog, {
        report: agentsReport,
        copied: copiedSnippet,
        pick: pickClient,
        copy: copyText,
        setup: setupActions,
        close: dialogs.hide,
      }),
      dialogs.hide,
    );
  }

  /**
   * What they were typing or dragging is done, before the canvas goes elsewhere: a field goes with what
   * is selected, and what was typed in it with the field. False when one holds a text that is refused.
   */
  function canLeave(target: Open): boolean {
    if (open !== target) return false;
    const [refused] = settleDrafts(documentArea);
    // The notes are kept without their field, whatever there is to say of them.
    target.notes.settle();
    settleHuman(target);
    if (refused === undefined) return true;
    canvasMessage.value = { title: "Correct this first", lines: [`${refused}.`] };
    return false;
  }

  /** The design the agents' work is told of, with where the person was before they looked at it: none under Home. */
  const reviewed = computed<ReviewedDesign | null>(() => {
    const shown = panels.value;
    const target = open;
    if (shown === null || target === null) return null;
    const { away } = target;
    const { reviewing } = away;
    /** Shows `nodeIds`. `step`: the person goes through all that was done, and this is one of them. */
    function lookAt(key: string, nodeIds: readonly NodeId[], step: string | null): void {
      const { editor } = target!;
      const before = reviewing.peek();
      // From one change to the next, their own view is the one before the first; unless they went
      // elsewhere by themselves meanwhile. Going through all of them, they may look around each.
      const going = before !== null && before.step !== null;
      const was = going || editor.stillRevealed() ? before?.was : undefined;
      const from = was ?? editor.viewState();
      const shows = nodeIds.length > 0 && editor.reveal(nodeIds);
      if (nodeIds.length > 0 && !shows) {
        showStatus("What changed is hidden or locked: it cannot be shown.");
      }
      if (shows || step !== null) {
        reviewing.value = { key, was: from, step: step ?? (going ? before!.step : null) };
      }
    }
    return {
      doc: shown.doc,
      opening: () => target.session.opening(),
      changedSince: target.boards.changedSince,
      shown: computed(() => reviewing.value?.key ?? null),
      away,
      show(key, nodeIds) {
        if (canLeave(target)) lookAt(key, nodeIds, null);
      },
      showStep(step, words) {
        if (!canLeave(target)) return false;
        lookAt(step.key, stepNodes(shown.doc, step), step.key);
        away.said.value = words;
        return true;
      },
      back() {
        const from = reviewing.peek();
        if (!canLeave(target)) return;
        reviewing.value = null;
        // Said once: the summary that shows again is not news.
        away.said.value = "";
        if (from === null) return;
        target.editor.showView(from.was);
      },
    };
  });

  /** Shows the Agents panel with `content`, or takes it away; with `focus`, it gets the keys. */
  function showAgents(content: AgentsReport | null, focus: boolean): void {
    if (content === null) agentsClosing = false;
    else if (agentsClosing) return;
    const shown = !agentsArea.hidden;
    agentsReport.value = content;
    if (content === null) {
      if (!shown) return;
      dialogs.hide();
      const focused = agentsArea.contains(dom.activeElement);
      render(null, agentsArea);
      agentsArea.hidden = true;
      layout.agents.value = false;
      copiedSnippet.value = null;
      // Home's keys are its own, not the window's as the canvas's: they go back to it.
      if (focused && !empty.hidden) empty.querySelector<HTMLElement>(".od-home")?.focus();
      return;
    }
    if (!shown) {
      agentsArea.hidden = false;
      layout.agents.value = true;
      render(
        h(AgentsPanel, {
          report: agentsReport,
          design: reviewed,
          now,
          connect: showConnect,
          copied: copiedSnippet,
          setup: setupActions,
          close: toggleAgents,
        }),
        agentsArea,
      );
    }
    if (focus) {
      // The human is done with what they were typing or dragging.
      if (open !== null) settleHuman(open);
      focusAgents(agentsArea);
    }
    if (connecting) showConnect();
  }

  /** Says for a moment that a snippet was copied, or could not be. */
  function showCopied(snippet: CopiedText): void {
    if (copiedTimer !== null) timers.clearTimeout(copiedTimer);
    copiedSnippet.value = snippet;
    copiedTimer = timers.setTimeout(() => {
      copiedTimer = null;
      copiedSnippet.value = null;
    }, COPIED_MS);
  }

  const libraryCleanup: LibraryCleanupActions = {
    deleteUnused(hashes, forget) {
      if (libraryPending.value) return;
      libraryPending.value = true;
      bridge.send({ type: "library-delete", hashes, forget });
    },
    empty(hashes) {
      if (libraryPending.value) return;
      libraryPending.value = true;
      bridge.send({ type: "library-empty", hashes });
    },
  };

  /** Shows the Library screen at `step`, its report asked of the main process again. */
  function showLibrary(step: LibraryStep): void {
    if (open !== null) {
      // A gesture ends, its changes saved: the report counts what they use.
      open.editor.leaveText();
      endGesture(open, true);
    }
    libraryStep.value = step;
    if (!libraryShown) {
      libraryShown = true;
      libraryReport.value = null;
      libraryMessage.value = null;
      libraryPending.value = false;
      libraryArea.hidden = false;
      view?.addEventListener("keydown", libraryKeys, true);
      render(
        h(LibraryView, {
          report: libraryReport,
          message: libraryMessage,
          step: libraryStep,
          pending: libraryPending,
          imageUrl: (hash) => resources.libraryImage(hash),
          cleanup: native ? libraryCleanup : null,
          close: closeLibrary,
        }),
        libraryArea,
      );
    }
    bridge.send({ type: "library-read" });
    actions.changed();
  }

  function closeLibrary(): void {
    if (!libraryShown) return;
    libraryShown = false;
    view?.removeEventListener("keydown", libraryKeys, true);
    render(null, libraryArea);
    libraryArea.hidden = true;
    actions.changed();
  }

  /** The images asked of the main process (`choose-image`, `add-image`), by request ID. */
  const choosing = new Map<number, (result: ChosenImage) => void>();
  /** The images of pasted HTML asked of it (`resolve-images`). */
  const resolving = new Map<number, (results: ResolvedImage[]) => void>();
  let imageId = 0;

  function chooseImage(): Promise<ChosenImage> {
    const id = ++imageId;
    return new Promise((resolve) => {
      choosing.set(id, resolve);
      bridge.send({ type: "choose-image", id });
    });
  }

  const exportTried = signal<ExportTried>({ busy: false, problem: null });
  /** The export waited for, and what its dialog was opened with last. */
  let exportId = 0;
  let exportAs: { format: ExportFormat; scale: number } = { format: "png", scale: 2 };

  /** File › Export…: what is selected, or the artboards of the page. */
  function askExport(): void {
    if (open === null || !available("export", null)) return;
    const { editor, session } = open;
    // What is being typed is part of what is exported.
    editor.leaveText();
    const nodes = exportedNodes(session.document, editor.shownPage(), editor.selection());
    if (nodes.length === 0) return showStatus("This page has no artboard to export.");
    const mode = editor.shownMode();
    exportTried.value = { busy: false, problem: null };
    dialogs.show(
      h(ExportDialog, {
        nodes,
        selected: editor.selection().length > 0,
        initial: exportAs,
        tried: exportTried,
        run(format, scale) {
          exportAs = { format, scale };
          exportTried.value = { busy: true, problem: null };
          bridge.send({
            type: "export-nodes",
            id: ++exportId,
            request: { nodes, format, scale, mode },
          });
        },
        close: dialogs.hide,
      }),
      dialogs.hide,
      () => (exportTried.value = { busy: false, problem: null }),
    );
  }

  function exported(id: number, outcome: ExportOutcome): void {
    const problem = outcome.ok || outcome.reason === "canceled" ? null : outcome.message;
    if (id === exportId && exportTried.peek().busy) {
      exportTried.value = { busy: false, problem };
      if (outcome.ok) dialogs.hide();
      // Its dialog is gone: it is said all the same.
    } else if (problem !== null) showStatus(`Could not export: ${problem}`);
    if (outcome.ok && outcome.notice !== null) showStatus(outcome.notice);
  }

  /** The copies pasted before they were whole, asked of the main process (`layers-wait`). */
  const awaited = new Map<number, (html: string | null) => void>();
  let awaitedId = 0;

  /** The whole copies given to the main process, until it says what became of each (`layers-written`). */
  const written = new Map<string, (outcome: CopyOutcome) => void>();

  const copier: Copier = createCopier({
    target: () => open,
    imageReader(hash) {
      const address = resources.image(hash);
      return options.readImage === undefined
        ? () => readImage(address)
        : () => options.readImage!(address);
    },
    began: (copy, reads) => bridge.send({ type: "layers-copying", copy, reads }),
    whole: (copy, html, text) =>
      new Promise((resolve) => {
        written.set(copy, resolve);
        bridge.send({ type: "layers-copied", copy, html, text });
      }),
    deleteAway(session, nodeIds) {
      const run = session.execute("deleteNodes", { nodeIds }, { author: HUMAN, time: now() });
      if (!run.ok) return { ok: false, reason: run.reason, message: run.message };
      return { ok: true, output: run.output };
    },
    say: (message) => (canvasMessage.value = message),
    unsay(message) {
      if (canvasMessage.peek() === message) canvasMessage.value = null;
    },
    timers,
  });

  const inserter: Inserter = createInserter({
    target: () => open,
    copiedAs: copier.copiedAs,
    wholeCopy(copy) {
      const id = ++awaitedId;
      return new Promise((resolve) => {
        awaited.set(id, resolve);
        bridge.send({ type: "layers-wait", id, copy });
      });
    },
    hasFont: (family) => familyCheck(cachedFonts.peek(), installed)(family),
    chooseImage,
    addImage(bytes) {
      const id = ++imageId;
      return new Promise((resolve) => {
        choosing.set(id, resolve);
        bridge.send({ type: "add-image", id, bytes });
      });
    },
    resolveImages(sources) {
      const id = ++imageId;
      return new Promise((resolve) => {
        resolving.set(id, resolve);
        bridge.send({ type: "resolve-images", id, sources });
      });
    },
    say: (message) => (canvasMessage.value = message),
    timers,
  });

  /**
   * A paste on the canvas (#171): of what the clipboard holds, while a design shows and nothing else
   * takes it (a field, a text or a comment being written, what covers the canvas).
   */
  function onPaste(event: ClipboardEvent): void {
    const { clipboardData } = event;
    if (open?.writable === false || clipboardData === null || !isOfCanvas(event)) return;
    event.preventDefault();
    void inserter.paste(clipboardData);
  }
  dom.addEventListener("paste", onPaste);

  /** Copy and Cut of the selected layers (#118), where a paste is the canvas's. */
  function onCopy(event: ClipboardEvent): void {
    const { clipboardData, type } = event;
    // A text of the page that is selected is what the person sees to copy.
    if (clipboardData === null || !isOfCanvas(event) || dom.getSelection()?.isCollapsed === false)
      return;
    if (copier.copy(clipboardData, type === "cut")) event.preventDefault();
  }
  dom.addEventListener("copy", onCopy);
  dom.addEventListener("cut", onCopy);

  /** Whether an event of the clipboard is about the canvas: a design shows, and nothing else takes it. */
  function isOfCanvas({ defaultPrevented }: ClipboardEvent): boolean {
    const focus = dom.activeElement;
    if (defaultPrevented || open === null) return false;
    if (actions.mode() !== null || dialogs.shown || libraryShown || isTyping(focus)) return false;
    return signInAsked === null && !agentsArea.contains(focus);
  }

  /**
   * The text field the user types in, if one has the focus. A checkbox, a button or a slider is
   * no text field: Undo and Select All there are the document's.
   */
  function textField(
    active: Element | null = dom.activeElement,
  ): HTMLInputElement | HTMLTextAreaElement | null {
    if (active?.localName === "textarea") return active as HTMLTextAreaElement;
    if (active?.localName !== "input") return null;
    const input = active as HTMLInputElement;
    return TEXT_INPUT_TYPES.has(input.type) ? input : null;
  }

  /**
   * Whether action `id` may run now, the focus on `focus`. While a text is edited (on the canvas,
   * in a field) or the comments have the focus, no canvas action does (#77).
   */
  function available(id: RunnableActionId, focus: Element | null): boolean {
    return !(actionById(id).scope === "canvas" && isTyping(focus)) && possible(id, focus);
  }

  /** Whether a text is edited, on the canvas or in what has the focus (`focus`). */
  function isTyping(focus: Element | null): boolean {
    return (
      textField(focus) !== null ||
      open?.editor.editingText() === true ||
      inComments(focus) ||
      (focus as HTMLElement | null)?.isContentEditable === true
    );
  }

  /** Whether `id` has something to act on: `available`, whatever is being typed. */
  function possible(id: RunnableActionId, focus: Element | null): boolean {
    const field = textField(focus);
    // The Library screen covers the canvas: only what does not act on it runs.
    // A dialog covers everything.
    if (mainUnavailable.has(id as MainActionId)) return false;
    if (signInAsked !== null) return field !== null && isOfField(id) ? true : isBesideGate(id);
    if (dialogs.shown || (libraryShown && !OVER_LIBRARY.has(id)))
      return isOfField(id) && field !== null;
    const current = open;
    if (current?.writable === false && WRITING.has(id) && field === null) return false;
    switch (id) {
      case "new":
      case "open":
      case "command-palette":
      case "keyboard-shortcuts":
      case "image-library":
      case "delete-unused-images":
      case "empty-image-library":
      case "agents":
      case "settings":
        return true;
      case "search-files":
        // The list, not the field, which is drawn a moment after the list arrives.
        return (
          !empty.hidden && (searchesAll() || (projectsReport.peek()?.projects.length ?? 0) > 0)
        );
      case "rename":
      case "move-to":
      case "save-copy":
      case "export-bundle":
        return current !== null;
      case "home":
        // From Settings too, which are over it.
        return current !== null || settingsShown.peek();
      case "copy-mcp-url":
      case "back":
      case "forward":
      case "next-tab":
      case "previous-tab":
      case "tab-1":
      case "tab-2":
      case "tab-3":
      case "tab-4":
      case "tab-5":
      case "tab-6":
      case "tab-7":
      case "tab-8":
      case "tab-9":
        return true;
      case "select-all":
        // In a field, its text; in the comments, nothing.
        return field !== null || (current !== null && !inComments(focus));
      case "undo":
      case "redo": {
        // In a field, the field's, a document open or not; during a gesture, it cancels it.
        if (field !== null) return true;
        if (current === null) return false;
        const { session } = current;
        const can = id === "undo" ? session.canUndo : session.canRedo;
        return can || session.gesture !== null;
      }
      case "close":
      case "zoom-in":
      case "zoom-out":
      case "zoom-to-100":
      case "zoom-to-fit":
      case "zoom-to-selection":
        return current !== null;
      case "duplicate":
      case "delete":
        return current !== null && current.editor.selection().length > 0;
      case "move-tool":
      case "frame-tool":
      case "text-tool":
      case "comment-tool":
      case "hand-tool":
      case "place-image":
      case "export":
        return current !== null && current.editor.shownPage() !== null;
      case "align-left":
      case "align-center":
      case "align-right":
      case "align-top":
      case "align-middle":
      case "align-bottom":
      case "distribute-horizontally":
      case "distribute-vertically":
        return current?.editor.arrangeable(id) === "ok";
      case "edit-text": {
        const selected = current?.editor.selection() ?? [];
        const only = selected.length === 1 ? selected[0] : undefined;
        return only !== undefined && current?.session.document.nodes[only]?.type === "Text";
      }
    }
  }

  /** Whether `id` is the window's and not of what is behind the question to sign in. */
  function isBesideGate(id: RunnableActionId): boolean {
    if (id === "close" || id === "home") return (tabsReport.peek()?.active ?? null) !== null;
    return readMainAction(id) !== undefined && !isOfField(id);
  }

  /** Runs action `id`, which may run: the main process's through the bridge. */
  function runAction(id: RunnableActionId): void {
    const main = readMainAction(id);
    if (main !== undefined) {
      bridge.send({ type: "run-action", action: main });
      return;
    }
    if (id === "image-library") return showLibrary("list");
    if (id === "delete-unused-images") return showLibrary("delete");
    if (id === "empty-image-library") return showLibrary("empty");
    if (id === "search-files") {
      const search = homeSearch();
      search?.focus();
      search?.select();
      // A field that has the focus already is not scrolled to.
      search?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if (id === "place-image") {
      // What is being typed is done: the image goes after its text.
      open?.editor.leaveText();
      void inserter.placeImage();
      return;
    }
    if (id === "select-all") {
      const field = textField();
      if (field !== null) field.select();
      else if (!inComments(dom.activeElement)) open?.editor.run(id);
      return;
    }
    open?.editor.run(id as CanvasActionId);
  }

  function showStatus(message: string | null): void {
    // Told again, it is read out once.
    if (!status.hidden && status.textContent === message) return;
    status.textContent = message ?? "";
    status.hidden = message === null;
  }

  function closeDocument(): void {
    if (open !== null) {
      // A gesture always ends: before the document goes, its changes are saved, the text being
      // typed included.
      open.editor.leaveText();
      endGesture(open, true);
    }
    open?.endOverlap();
    open?.editor.destroy();
    open = null;
    fontRegistry.setDocument(null);
    panels.value = null;
    canvasMessage.value = null;
    hostMessage.value = null;
    documentArea.hidden = true;
    showHome();
  }

  /** Shows the document of `session`, once no other is. */
  function present(followed: Followed, held: boolean): void {
    const { generation, session, view: seen, away } = followed;
    const { writable } = session;
    // Its faces first, so the scene lays its text out with them as soon as they load.
    fontRegistry.setDocument(session.document);
    // Shown first, so the editor measures a laid out scene.
    empty.hidden = true;
    documentArea.hidden = false;
    let created: Open | undefined;
    const store = createPanelStore(session.document);
    const editor = editorFor(session, () => created, seen);
    created = {
      generation,
      session,
      writable,
      editor,
      held,
      idle: null,
      store,
      notes: createNotesDraft(store.notes, (name, input) =>
        created !== undefined && open === created ? runHuman(created, name, input) : NO_DOCUMENT,
      ),
      boards: createChangedBoards(session.document, () => session.opening()),
      selection: signal(editor.selection()),
      shownPage: signal(editor.shownPage()),
      shownMode: signal(editor.shownMode()),
      working: signal(editor.working()),
      selectedText: signal(null),
      away,
      overlap: followed.overlap,
      endOverlap: () => undefined,
    };
    created.endOverlap = showOverlaps(created);
    keepHeld(created, held);
    open = created;
    const target = created;
    canvasTool.value = editor.tool();
    canvasZoom.value = editor.zoom();
    panels.value = {
      key: ++panelKey,
      store: target.store,
      notes: target.notes,
      doc: session.document,
      selection: target.selection,
      shownPage: target.shownPage,
      shownMode: target.shownMode,
      working: target.working,
      selectedText: target.selectedText,
      writable,
      select: (ids) => target.editor.select(ids),
      showPage: (pageId) => target.editor.showPage(pageId),
      showMode(mode) {
        if (open !== target) return;
        target.editor.showMode(mode);
        target.shownMode.value = target.editor.shownMode();
      },
      run: (name, input) => (open === target ? runHuman(target, name, input) : NO_DOCUMENT),
      moveNodes: (input) => (open === target ? target.editor.moveNodes(input) : NO_DOCUMENT),
      gesture: gestureHost(session, () => (open === target ? target : undefined)),
      measure: (id) => (open === target ? target.editor.measure(id) : null),
      computed: (id) => (open === target ? target.editor.computed(id) : null),
      chooseImage,
      fonts: panelFonts,
    };
  }

  /** Keeps the choice between the person's change and what is there beside the layer both changed. */
  function showOverlaps({ editor, session, overlap }: Open): () => void {
    const { layerCard } = editor;
    return effect(() => {
      const of = overlap.shown.value;
      const had = layerCard.contains(dom.activeElement);
      const isAtLayer = of !== null && of.isAtLayer;
      const choice = isAtLayer
        ? h(OverlapChoice, {
            doc: session.document,
            of,
            actions: overlap,
            disabled: of.disabled,
            problem: of.problem,
          })
        : null;
      render(choice, layerCard);
      editor.showCardAt(isAtLayer ? of.overlap.nodes[0]! : null);
      // The button pressed is gone: the keys go on to the next choice, or back to the canvas.
      if (!had || layerCard.contains(dom.activeElement)) return;
      if (isAtLayer) layerCard.querySelector("button")?.focus({ preventScroll: true });
      else canvas.focus({ preventScroll: true });
    });
  }

  /**
   * The editor of `session`'s document, whose open document is `current()`: the editor's own
   * commands run as the human and are saved as any other change, or within a gesture.
   */
  function editorFor(
    session: HumanSession,
    current: () => Open | undefined,
    seen?: ViewState,
  ): Editor {
    return createEditor(canvas, session.document, {
      ...options.editor,
      readOnly: !session.writable,
      insets: () => canvasInsets(layout, barsHeight()),
      thread,
      now,
      resources,
      ...(seen === undefined ? {} : { view: seen }),
      runCommand(name: CommandName, input: unknown): CommandRun {
        const target = current();
        return target === undefined ? NO_DOCUMENT : runHuman(target, name, input);
      },
      gesture: gestureHost(session, current),
      working: session.working,
      claimedBy: session.claimedBy,
      commentWork: session.commentWork,
      async undoComment(id) {
        const target = current();
        if (target === undefined) return NO_DOCUMENT;
        if (!session.writable) return READ_ONLY;
        if (target.held) return HELD;
        endGesture(target, true);
        return session.undoComment(id);
      },
      onSelection(ids) {
        const target = current();
        if (target !== undefined) target.selection.value = ids;
        options.onSelection?.(ids);
        actions.changed();
      },
      onPageShown(pageId) {
        const target = current();
        if (target !== undefined) target.shownPage.value = pageId;
        // The tools need a page.
        actions.changed();
      },
      onModeShown(mode) {
        const target = current();
        if (target !== undefined) target.shownMode.value = mode;
      },
      onTool: (tool) => (canvasTool.value = tool),
      onZoom: (zoom) => (canvasZoom.value = zoom),
      onFiles: (files, place) => void inserter.drop(files, place),
      onTextSelection(selection) {
        const target = current();
        if (target === undefined) return;
        const was = target.selectedText.peek();
        const same =
          was === selection ||
          (was !== null &&
            selection !== null &&
            was.nodeId === selection.nodeId &&
            was.start === selection.start &&
            was.end === selection.end);
        if (!same) target.selectedText.value = selection;
      },
      onWorking() {
        const target = current();
        if (target === undefined) return;
        // Told after every change while marks exist: the panels hear only of a real one.
        const next = target.editor.working();
        if (!sameWorking(target.working.peek(), next)) target.working.value = next;
      },
    });
  }

  /** How many times a gesture was ended by something else than its drag. */
  const interrupted = signal(0);
  /** Ends what the human is in the middle of, kept: their typing, their gesture, their drag. */
  function settle(): string[] {
    if (open === null) return [];
    const refused = settleDrafts(documentArea);
    const notes = open.notes.settle();
    settleHuman(open);
    return notes === null ? refused : [...refused, notes];
  }

  /** The notes say it to their field: they are typed in until they are sent, unlike a gesture. */
  function keepHeld(current: Open, held: boolean): void {
    current.held = held;
    current.notes.held.value = held;
  }

  function settleHuman(current: Open): void {
    current.editor.leaveText();
    endGesture(current, true);
    interrupt(current);
  }

  /** The gesture going on is over: whatever drag it was of, on the canvas or in a panel, ends. */
  function interrupt(current: Open): void {
    current.editor.interrupt();
    interrupted.value++;
  }

  /**
   * Where the human's gestures run on `session`'s document, whose open document is `current()`:
   * the editor's drags and the panels' scrubs alike.
   */
  function gestureHost(
    session: HumanSession,
    current: () => Open | undefined,
  ): GestureHost & PanelGesture {
    return {
      interrupted,
      begin() {
        const target = current();
        if (target === undefined || target.held || !session.writable) return;
        if (session.gesture === null) session.beginGesture({ author: HUMAN, time: now() });
        touch(target);
        // Undo now cancels the gesture.
        actions.changed();
      },
      run(name, input) {
        const target = current();
        if (target === undefined) return NO_DOCUMENT;
        if (!session.writable) return READ_ONLY;
        if (target.held) return HELD;
        if (session.gesture === null) session.beginGesture({ author: HUMAN, time: now() });
        touch(target);
        actions.changed();
        const result = session.execute(name, input, { author: HUMAN, time: now() });
        if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
        if (result.patches.length > 0) show(target, result.patches);
        return { ok: true, output: result.output };
      },
      end(keep) {
        const target = current();
        if (target !== undefined) endGesture(target, keep);
      },
      touch() {
        const target = current();
        if (target !== undefined && session.gesture !== null) touch(target);
      },
      active: () => session.gesture !== null,
      history(kind) {
        const target = current();
        if (target !== undefined && !target.held && session.writable) history(target, kind);
      },
    };
  }

  /** Runs a command as the human, outside any gesture: its own history entry. */
  function runHuman(target: Open, name: CommandName, input: unknown): CommandRun {
    if (!target.session.writable) return READ_ONLY;
    if (target.held) return HELD;
    // A change outside the gesture is its own entry: the gesture ends first.
    endGesture(target, true);
    const result = target.session.execute(name, input, { author: HUMAN, time: now() });
    if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
    changed(target, result.patches);
    return { ok: true, output: result.output };
  }

  /** Input in the open gesture: it ends after `GESTURE_IDLE_MS` without more. */
  function touch(current: Open): void {
    current.session.renewGesture(now());
    if (current.idle !== null) timers.clearTimeout(current.idle);
    current.idle = timers.setTimeout(() => {
      current.idle = null;
      if (open === current) endGesture(current, true);
    }, GESTURE_IDLE_MS);
  }

  /**
   * Ends `current`'s open gesture, if any: committed, it is one history entry; cancelled, the scene
   * goes back to where it was.
   */
  function endGesture(current: Open, keep: boolean): void {
    if (current.idle !== null) {
      timers.clearTimeout(current.idle);
      current.idle = null;
    }
    const { session } = current;
    if (session.gesture === null) return;
    // A burst of typing back on the text it began with is dropped: no entry, Redo kept.
    const ended =
      keep && current.editor.keepsGesture() ? session.commitGesture() : session.cancelGesture();
    if (ended.patches.length > 0) show(current, ended.patches);
    if (ended.committed.length > 0) options.onEdited?.();
    actions.changed();
  }

  /**
   * The human's Undo or Redo, from the menu or from the text editor's keys. During a gesture, it
   * cancels the gesture and does nothing else.
   */
  function history(current: Open, kind: "undo" | "redo"): void {
    const { session } = current;
    const during = session.gesture !== null;
    const result = kind === "undo" ? session.undo() : session.redo();
    if (during) {
      if (result.ok && result.patches.length > 0) show(current, result.patches);
      interrupt(current);
      endGesture(current, false);
    } else if (result.ok) {
      // One of the host's history comes later, as a change (`followed`).
      changed(current, result.patches);
    }
  }

  /**
   * Brings the panels and the scene in line with `patches`; a store or a scene that cannot follow
   * is built again.
   */
  function show(current: Open, patches: readonly Patch[]): void {
    fontRegistry.changed(current.session.document, patches);
    current.boards.changed(patches);
    try {
      current.store.applyPatches(patches);
    } catch {
      current.store.rebuild();
    }
    try {
      current.editor.applyPatches(patches);
    } catch {
      current.editor.destroy();
      current.editor = editorFor(current.session, () => current);
      canvasTool.value = current.editor.tool();
      canvasZoom.value = current.editor.zoom();
      // The window's choice of mode outlives the editor, as long as the document has it.
      current.editor.showMode(current.shownMode.peek());
      current.selection.value = current.editor.selection();
      current.shownPage.value = current.editor.shownPage();
      current.shownMode.value = current.editor.shownMode();
      current.working.value = current.editor.working();
    }
  }

  /** After a change by the person: the panels and the scene follow. */
  function changed(current: Open, patches: readonly Patch[]): void {
    if (patches.length > 0) {
      show(current, patches);
      options.onEdited?.();
    }
    actions.changed();
  }

  /** Undo or Redo of the menu: in a text field, the field's, and the document stays. */
  function undoOrRedo(kind: "undo" | "redo"): void {
    if (textField() !== null) dom.execCommand?.(kind);
    else if (open !== null && !open.held && open.session.writable) history(open, kind);
  }

  function handle(message: MainMessage): void {
    switch (message.type) {
      case "status":
        showStatus(message.message);
        return;
      case "status-gone":
        if (message.message === null || status.textContent === message.message) showStatus(null);
        return;
      case "notice":
        notice.textContent = message.message ?? "";
        notice.hidden = message.message === null;
        return;
      case "menu":
        actions.run(message.action);
        return;
      case "unavailable":
        mainUnavailable = new Set(message.actions);
        actions.changed();
        return;
      case "history":
        undoOrRedo(message.kind);
        return;
      case "background":
        // Nobody is left to end it: an agent's write would wait for it.
        if (open !== null) settleHuman(open);
        return;
      case "tabs":
        // In the app each tab is a page, with its own Library screen; here they share this one.
        if (message.report.active !== tabsReport.peek()?.active) {
          if (!native) closeLibrary();
          // Of what was shown, and the bar stays in use above them.
          actions.close();
          dialogs.hide();
        }
        tabsReport.value = message.report;
        if (!message.report.tabs.some((tab) => tab.id === tabEditing.value))
          tabEditing.value = null;
        // What Home said is read once a document shows: it would still be there on the way back.
        if (message.report.active !== null) showStatus(null);
        showHome();
        // Closing the tab in front, or going Home from it.
        if (signInAsked !== null) actions.changed();
        return;
      case "agents-status":
        agentsStatus.value = message.status;
        return;
      case "sign-in":
        return showSignIn(message.ask);
      case "server-code":
        if (message.ask === codeAsks) showCodeAnswer(message.answer);
        return;
      case "settings":
        showSettings(message.settings, message.server ?? null);
        return;
      case "account":
        account.value = message.account && {
          name: message.account.name,
          project: message.account.project,
          ...(message.account.writes ? { newFile: homeFiles.newFile } : {}),
          signOut() {
            const origin = placesReport.peek()?.here?.origin;
            if (origin !== undefined) bridge.send({ type: "sign-out", origin });
          },
        };
        drawHome();
        return;
      case "places":
        showPlaces(message.report);
        return;
      case "place-lists":
        placeLists.value = message.lists;
        return;
      case "place-copied":
        showCopiedPlace({ what: message.what, ok: message.ok });
        return;
      case "agents":
        showAgents(message.report, message.focus);
        return;
      case "snippet-copied":
        showCopied({ client: message.client, form: message.form, ok: message.ok });
        return;
      case "tab-name":
        // Another tab's field is left, so what was typed there is its name. Removed, it gets no blur.
        if (tabEditing.value !== message.id)
          tabBar.querySelector<HTMLElement>(".od-tab-rename input")?.blur();
        tabEditing.value = message.id;
        return;
      case "image-chosen": {
        const resolve = choosing.get(message.id);
        choosing.delete(message.id);
        resolve?.(message.result);
        return;
      }
      case "export-ask":
        return askExport();
      case "exported":
        return exported(message.id, message.outcome);
      case "layers-whole": {
        const resolve = awaited.get(message.id);
        awaited.delete(message.id);
        resolve?.(message.html);
        return;
      }
      case "layers-written": {
        const resolve = written.get(message.copy);
        written.delete(message.copy);
        resolve?.(message.outcome);
        return;
      }
      case "images-resolved": {
        const resolve = resolving.get(message.id);
        resolving.delete(message.id);
        resolve?.(message.results);
        return;
      }
      case "fonts":
        fontRegistry.setFaces(message.faces);
        cachedFonts.value = message.faces;
        return;
      case "font-families":
        askedForFonts = false;
        fontFamilies.value = message.families;
        return;
      case "font-added": {
        const resolve = addingFonts.get(message.id);
        addingFonts.delete(message.id);
        resolve?.(message.result);
        return;
      }
      case "projects":
        projectsReport.value = message.report;
        if (native && !isElsewhere()) {
          const { folder: path, home } = message.report;
          localFolder.value = { path, label: folderLabel(path, home) };
        }
        // A list that answers no action (a thumbnail rendered) keeps the message, and the action
        // sent still waits for its answer.
        if (message.message !== null) {
          projectsMessage.value = message.message === "" ? null : message.message;
          projectsPending.value = false;
        }
        return;
      case "library":
        if (!libraryShown) return;
        libraryReport.value = message.report;
        libraryMessage.value = message.message;
        // After a cleanup, back to the list it changed; a plain read is no outcome.
        if (message.message !== null) {
          libraryPending.value = false;
          libraryStep.value = "list";
        }
        return;
    }
  }

  bridge.onMessage((raw) => {
    const parsed = parseMainMessage(raw);
    if (!parsed.ok) return;
    handle(parsed.value);
    // What may run follows the document, its history and the main process.
    actions.changed();
  });
  // A reload or a closing window: what the person was in the middle of is sent before the page goes.
  dom.defaultView?.addEventListener("pagehide", () => {
    if (open === null) return;
    open.editor.leaveText();
    endGesture(open, true);
  });
  bridge.send({ type: "ready" });
  if (inWindow) readProjects();
  if (inWindow && native) {
    for (const type of ["online", "offline"] as const) {
      view?.addEventListener(type, () => {
        online.value = type === "online";
        if (online.value) bridge.send({ type: "online" });
      });
    }
    // Listed once, by the window's page: what is installed does not change while the app runs.
    void (options.fonts?.list ?? (() => listInstalledFonts(view)))().then((result) =>
      bridge.send({ type: "installed-fonts", result }),
    );
  }
  return {
    follow(target) {
      // Shown again for a change of who edits it, it is still about to be closed.
      const again = open?.generation === target.generation;
      const held = again && open?.held === true;
      // A design opened (a bundle, say) is what the human wants to see.
      // What was said before is of another one, but not when the same is shown again: that its server
      // was started again, say.
      if (!again) {
        closeLibrary();
        showStatus(null);
      }
      // The document it was shown from may be another object by now: nothing more is written there.
      if (open !== null) keepHeld(open, true);
      closeDocument();
      present(target, held);
      actions.changed();
    },
    followed(patches) {
      if (open === null) return;
      show(open, patches);
      actions.changed();
    },
    stateChanged() {
      open?.editor.stateChanged();
      actions.changed();
    },
    leave() {
      closeDocument();
      showStatus(null);
      actions.changed();
    },
    stopped() {
      if (open === null) return;
      if (open.idle !== null) timers.clearTimeout(open.idle);
      open.idle = null;
      interrupt(open);
      actions.changed();
    },
    showOverlap() {
      if (open === null) return "hidden";
      if (!canLeave(open)) return "refused";
      const { editor, overlap } = open;
      const [node] = overlap.shown.peek()?.overlap.nodes ?? [];
      if (node === undefined || !editor.reveal([node])) return "hidden";
      const card = editor.layerCard;
      card.hidden = false;
      card.querySelector("button")?.focus({ preventScroll: true });
      return "shown";
    },
    pendingFields: () => [...pendingFields(documentArea), ...(open?.notes.pending() ?? [])],
    settle,
    hold() {
      const refused = settle();
      if (open !== null) keepHeld(open, true);
      return refused;
    },
    release() {
      if (open !== null) keepHeld(open, false);
    },
    history: undoOrRedo,
    viewState: () => open?.editor.viewState(),
    reloadImages: () => open?.editor.reloadImages(),
    reloadFonts: () => fontRegistry.retry(),
    failedFonts: () => fontRegistry.failed(),
    say: (message) => (hostMessage.value = message),
    said: () => hostMessage.peek(),
  };
}

/** How long an image to copy is waited for. */
const READ_IMAGE_MS = 20_000;

async function readImage(address: string): Promise<ReadImage> {
  if (address === "") return null;
  const answer = await fetch(address, {
    redirect: "error",
    signal: AbortSignal.timeout(READ_IMAGE_MS),
  });
  if (answer.status === 404) return "absent";
  return answer.ok ? new Uint8Array(await answer.arrayBuffer()) : null;
}

/** Whether `id` is of the text field that has the focus, when one has. */
const isOfField = (id: RunnableActionId) => id === "undo" || id === "redo" || id === "select-all";

/** The actions that may run while the Library screen is shown: none acts on the canvas. */
const OVER_LIBRARY: ReadonlySet<RunnableActionId> = new Set<RunnableActionId>([
  "new",
  "open",
  "close",
  "home",
  "rename",
  "move-to",
  "save-copy",
  "export-bundle",
  "command-palette",
  "keyboard-shortcuts",
  "agents",
  "settings",
  "copy-mcp-url",
  "image-library",
  "delete-unused-images",
  "empty-image-library",
  "back",
  "forward",
  "next-tab",
  "previous-tab",
  "tab-1",
  "tab-2",
  "tab-3",
  "tab-4",
  "tab-5",
  "tab-6",
  "tab-7",
  "tab-8",
  "tab-9",
]);

/** Whether `focus` is in the comments (a pin, a thread): not the canvas either. */
function inComments(focus: Element | null): boolean {
  return (focus?.closest(".od-comments, .od-thread-area") ?? null) !== null;
}

/** True when two working views name the same agents on the same artboards. */
function sameWorking(
  a: ReadonlyMap<NodeId, readonly string[]>,
  b: ReadonlyMap<NodeId, readonly string[]>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, agents] of a) {
    const other = b.get(id);
    if (other === undefined || other.length !== agents.length) return false;
    if (agents.some((agent, i) => agent !== other[i])) return false;
  }
  return true;
}
