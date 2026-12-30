import {
  type AgentServerOffReason,
  type InstalledFonts,
  SCHEMA_VERSION,
  SYNC_FEATURES,
  SYNC_PROTOCOLS,
} from "@opendesign/core";
import {
  type CallObserver,
  type FileResult,
  type Renderer,
  type RunningMcpServer,
  startMcpServer,
  type ToolServices,
} from "@opendesign/mcp";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createAgentActivity } from "./agent-activity.ts";
import {
  type AssetUsage,
  openAssetUsage,
  recordingAccess,
  USAGE_FILE,
  writeDesignFile,
} from "./asset-usage.ts";
import { createDocumentActions } from "./document-actions.ts";
import { createExportFiles } from "./export-files.ts";
import type { ServedDocument } from "./document.ts";
import type { PausedDocuments } from "./document-service.ts";
import { readTextFile, resolvePath } from "./files.ts";
import type { ServedFolder } from "./folder.ts";
import { type FontLibrary, openFontLibrary } from "./font-library.ts";
import { cachedFaces, createFontService, createInstalledFonts, fontFamilies } from "./fonts.ts";
import { handoverActions } from "./handover.ts";
import { createHostRoutes } from "./host-http.ts";
import type {
  ActionHandlers,
  ActionOutput,
  HostDocument,
  HostIdentity,
  Said,
} from "./host-protocol.ts";
import { createImageImport } from "./image-import.ts";
import { type ImageLibrary, openImageLibrary } from "./image-library.ts";
import { createLibraryCleanup, type LibraryCleanup } from "./library-cleanup.ts";
import { renderResources } from "./library.ts";
import { openProjects, type Projects } from "./projects.ts";
import { createSyncMount } from "./sync-http.ts";
import { createSyncHub } from "./sync-hub.ts";
import { openThumbnails, type Thumbnails } from "./thumbnails.ts";
import {
  awayMessage,
  createWorkspace,
  type Workspace,
  type WorkspaceOptions,
} from "./workspace.ts";

/** The app's folders and files, and what tests give in place of the network. */
export type AppHostSettings = {
  version: string;
  /** The MCP's port. `0` lets the system pick one (tests). */
  port: number;
  /** The image library. */
  assets: string;
  /** The Google Fonts cache. */
  fonts: string;
  /** Where Google Fonts are downloaded from: Google unless given (tests). */
  googleFonts?: { cssUrl: string; fileOrigins: readonly string[] };
  thumbnails: string;
  /** Home's record. */
  record: string;
  /** Home's folder until another is picked. */
  folder: string;
};

/** What only the process with the window does for this one. */
export type NativeSide = {
  /** Captures in the app's hidden render window. */
  renderer: Renderer;
  /** A card's thumbnail, from a captured artboard. `null` for bytes that are no image. */
  shrink(png: Uint8Array): Promise<Uint8Array | null>;
  trash(path: string): Promise<void>;
  /**
   * An agent opened the document: it gets a tab, behind what the window shows. Resolves once it has
   * it.
   */
  agentOpened(document: HostDocument): Promise<void>;
  /**
   * The document is about to close here: ends what the person is doing in its page, which is held
   * until `resume` or `closed`. Gives why something of it would be lost, or `null`.
   */
  settle(document: HostDocument): Promise<string | null>;
  /** It goes on: so does its page. */
  resume(document: HostDocument): void;
  /** The document closed here for a reason of its own, `message`: so does its tab. */
  closed(document: HostDocument, message: string): void;
  /** Tells the person `message`, about the design at `path`. */
  report(message: string, path: string): void;
};

/** Whether agents reach this server at the address they are set to. */
export type AgentsAddress =
  | { on: true; url: string }
  | { on: false; reason: AgentServerOffReason; message: string };

/** What the person was told is lost, for the app to end without it. */
export type Discarded = { document: string; change: number };
export type Unsaved = Discarded & { path: string; message: string };

export type AppHost = {
  /** Where the app's process reaches it, whatever became of the agents' port. */
  readonly origin: string;
  readonly agents: AgentsAddress;
  readonly identity: HostIdentity;
  readonly workspace: Workspace;
  readonly library: ImageLibrary;
  readonly usage: AssetUsage;
  readonly fonts: FontLibrary;
  readonly projects: Projects;
  readonly thumbnails: Thumbnails;
  readonly cleanup: LibraryCleanup;
  /** What the window shows: a document, or Home (`null`). */
  shown(document: string | null): void;
  /** The fonts of the machine, as the window lists them. */
  installedFonts(result: InstalledFonts): void;
  /**
   * Ends it, every last change on disk. When some cannot be, nothing closes and they are given, but
   * for those `discard` names at that same change.
   */
  quit(discard: readonly Discarded[]): Promise<{ ok: true } | { ok: false; unsaved: Unsaved[] }>;
};

/** Tests only: how designs are read and written, and when it is. */
export type AppHostTests = Partial<
  Pick<WorkspaceOptions, "readFile" | "writeFile" | "clock" | "timers" | "transactions">
>;

/** How long the documents are left alone before Home's list says what became of them. */
const WORK_PAUSE_MS = 2000;

const describe = ({ documentId: id, path }: ServedDocument): HostDocument => ({ id, path });

/**
 * The server of the app's documents (#268): every document, its history, the agents, the library
 * and Home's list, in a process of its own that a window's pages are only views of. It writes a
 * change soon after it is made, not before it answers, and says when it could not.
 */
export async function startAppHost(
  settings: AppHostSettings,
  native: NativeSide,
  tests: AppHostTests = {},
): Promise<AppHost> {
  const { version, assets } = settings;
  const library = await openImageLibrary(assets);
  const usage = await openAssetUsage(join(assets, USAGE_FILE), {
    libraryEmpty: library.entries().size === 0,
    lost: (hashes) => library.lost(hashes),
    onLost: (path, message) => native.report(message, path),
  });
  const resources = renderResources(library, settings.fonts);
  const imageImport = createImageImport({ library, version });
  const fonts = await openFontLibrary(settings.fonts, settings.googleFonts ?? {});
  const installed = createInstalledFonts();
  // One for the tools and the window: a family downloads once, whoever names it.
  const fontService = createFontService(fonts, installed);
  const thumbnails = await openThumbnails({
    folder: settings.thumbnails,
    async capture(page, nodeId) {
      const captured = await native.renderer.capture({
        ...page,
        nodeId,
        scale: 1,
        background: "white",
      });
      return captured.ok ? captured.bytes : null;
    },
    shrink: native.shrink,
  });
  const projects = await openProjects({
    recordPath: settings.record,
    defaultFolder: settings.folder,
    knownFiles: () => usage.files().keys(),
    thumbnails,
    trashItem: native.trash,
    recordFile: (path, text) => void usage.record(path, text),
    async isOpen(path) {
      const taker = service.taker(await resolvePath(path));
      return taker !== undefined && taker.how !== "former";
    },
  });
  /** The whole disk, as the person's own: new files go in the projects folder. */
  const anywhere: ServedFolder = {
    get root() {
      return projects.folder();
    },
    resolve: async (path) => ({ ok: true, path: await resolvePath(path) }),
    stillLeadsTo: async (path) => (await resolvePath(path)) === path,
  };
  const workspace = createWorkspace(anywhere, {
    version,
    usage,
    savesFirst: false,
    autosaves: true,
    keepsPaths: "told",
    ignoresCase: process.platform === "darwin" || process.platform === "win32",
    whenFull: "close one first",
    onWork() {
      routes.changed("work");
      listAfterWork();
    },
    ...tests,
  });
  const { service, transactions } = workspace;
  /**
   * An agent works in files that Home, in front, has cards of: they are listed again once the work
   * pauses. Not at each save: a card is without its thumbnail while the next one renders.
   */
  let workTimer: ReturnType<typeof setTimeout> | undefined;
  function listAfterWork(): void {
    clearTimeout(workTimer);
    workTimer = setTimeout(() => routes.changed("files"), WORK_PAUSE_MS);
    workTimer.unref();
  }
  let shown: string | null = null;
  /** Home was listed while a document was shown: its thumbnails were not asked for. */
  let listedUnseen = false;

  const activity = createAgentActivity({
    documentOf(on) {
      const document =
        typeof on === "string" ? service.at(on) : service.find((on as ServedDocument).documentId);
      return document === undefined ? undefined : { ...describe(document), served: document };
    },
    onChange: () => routes.changed("agents"),
    onWork: () => routes.changed("work"),
  });
  const observe: CallObserver = activity.observe;

  /** The documents a cleanup holds, while it does. */
  let held: PausedDocuments | null = null;
  const cleanup = createLibraryCleanup({
    library,
    usage,
    async window() {
      const staged = transactions.assetReferences();
      if (held !== null) {
        const documents = held.documents.map(({ path, text }) => ({ path, text: text() }));
        return { documents, staged };
      }
      const { list, cached } = service.documents;
      const documents = await Promise.all(
        [...list(), ...cached()].map(async (document) => {
          // Its last changes reach the record, unless they cannot be saved: its text counts too.
          await document.save();
          const now = await document.snapshot();
          return { path: document.path, text: now?.text ?? null };
        }),
      );
      return { documents, staged };
    },
    async hold<T>(body: () => Promise<T>): Promise<T> {
      let done: { value: T } | undefined;
      const outcome = await workspace.whileHeld(async (paused) => {
        held = paused;
        try {
          done = { value: await body() };
        } finally {
          held = null;
        }
      });
      if (done !== undefined) return done.value;
      throw new Error(outcome?.message ?? "The documents could not be held.");
    },
  });

  /** What an agent opened or created: it has its path, and the person sees its tab. */
  async function toldAgent<R extends FileResult>(result: Promise<R>): Promise<R> {
    const answer = await result;
    const document = answer.ok ? service.at(answer.path) : undefined;
    if (document === undefined) return answer;
    document.tellPath();
    projects.opened(document.path);
    // Home may be in front, and stays there: it lists the file.
    routes.changed("files");
    await native.agentOpened(describe(document));
    return answer;
  }
  /** An agent lists the files: those open among them. */
  function tellEveryPath(): void {
    for (const document of service.documents.list()) document.tellPath();
  }
  const exportFiles = createExportFiles(anywhere);
  const services: ToolServices = {
    documents: {
      ...workspace.documents,
      active() {
        const document = shown === null ? undefined : service.find(shown);
        return document === undefined ? null : workspace.told(document);
      },
    },
    transactions,
    assets: imageImport,
    renderer: native.renderer,
    fonts: fontService,
    files: exportFiles,
    app: {
      version,
      open: (path) => toldAgent(workspace.app.open(path)),
      create: (path) => toldAgent(workspace.app.create(path)),
      async createNew(name) {
        await projects.ensureFolder();
        return toldAgent(workspace.app.createNew(name));
      },
      async files() {
        // Before and after: one renamed meanwhile is listed at either path.
        tellEveryPath();
        // An agent's listing renders no thumbnail: the window asks for them when Home shows.
        const listed = await projects.list({ thumbnails: false });
        tellEveryPath();
        return listed.map(({ path, name, modified, pages, missing }) => ({
          path,
          name,
          modified,
          pages,
          missing,
        }));
      },
    },
  };

  const files = recordingAccess({ readFile: readTextFile, writeFile: writeDesignFile }, usage);
  const handover = handoverActions({
    workspace,
    resources,
    record: (path, text) => usage.record(path, text),
  });
  const actions: Required<ActionHandlers> = {
    ...createDocumentActions({
      workspace,
      folder: anywhere,
      library,
      usage,
      images: imageImport,
      exporting: { files: exportFiles, renderer: native.renderer, fonts: fontService },
      writeFile: files.writeFile,
      owned: true,
      prepareFolder: projects.ensureFolder,
      onOpened: ({ path }) => projects.opened(path),
      async onMoved(document, from) {
        activity.moved(document.documentId, document.path);
        await projects.moved(from, document.path);
        routes.changed("files");
      },
    }),
    async duplicate({ path }) {
      // An open design is copied with its last changes.
      const saved = await service.at(await resolvePath(path))?.save();
      if (saved?.ok === false) {
        const name = basename(path);
        return {
          message: `${name} was not copied: its last changes are not on disk (${saved.message}).`,
        };
      }
      return said(await projects.duplicate(path));
    },
    "rename-file": ({ path, name }) =>
      whenClosed([path], async () => renamed(await projects.rename(path, name))),
    trash: ({ paths }) => whenClosed(paths, async () => said(await projects.trash(paths))),
    forget: async ({ paths }) => said(await projects.forget(paths)),
    async folder({ path }) {
      await projects.setFolder(await resolvePath(path));
      return { ok: true };
    },
    "delete-images": ({ hashes, forget }) => cleanup.deleteUnused(hashes, forget),
    "empty-library": ({ hashes }) => cleanup.empty(hashes),
    "font-families": () => fontFamilies(fonts, installed),
    async "add-font"({ family }) {
      const added = await fontService.addGoogleFamily(family);
      return added.ok ? { ok: true } : { ok: false, message: added.message };
    },
    async "want-fonts"({ families }) {
      void fontService.fetch(families);
      return { ok: true };
    },
    async release({ path }) {
      const document = service.at(await resolvePath(path));
      if (document === undefined) return handover.release({ path });
      const was = describe(document);
      const name = basename(was.path);
      let released: ActionOutput<"release"> | null = null;
      try {
        const lost = await native.settle(was);
        released =
          lost === null
            ? await handover.release({ path })
            : { ok: false, reason: "unsaved", message: `${name} was not handed over: ${lost}.` };
      } finally {
        if (released?.ok !== true) native.resume(was);
      }
      if (released.ok) native.closed(was, `${name} was handed over to another agentdesign server.`);
      return released;
    },
    take: handover.take,
  };

  /** Runs `body` while no file opens, unless one of `paths` is open or another server's: Home leaves those alone. */
  async function whenClosed(
    paths: readonly string[],
    body: () => Promise<Renamed>,
  ): Promise<Renamed> {
    const done = await workspace.exclusive(async (): Promise<Renamed> => {
      // Compared by real path: a link to an open file is the open file.
      const real = await Promise.all(paths.map((path) => resolvePath(path)));
      const away = real.find(workspace.isAway);
      if (away !== undefined) return { message: awayMessage(away) };
      const open = [...paths, ...real].find((path) => service.at(path) !== undefined);
      if (open !== undefined)
        return { message: `${basename(open)} is open in a tab: close it first.` };
      return body();
    });
    return renamed(done);
  }

  const identity: HostIdentity = {
    name: "agentdesign",
    version,
    protocols: [...SYNC_PROTOCOLS],
    schema: SCHEMA_VERSION,
    environment: service.environmentId,
    kind: "app",
    get folder() {
      return projects.folder();
    },
  };
  const routes = createHostRoutes({
    identity,
    actions,
    addImage: (bytes) => library.add(bytes),
  });
  fonts.onChange(() => routes.changed("fonts"));
  thumbnails.onRendered(() => routes.changed("files"));
  const hub = createSyncHub({ service, viewFile: workspace.view, features: SYNC_FEATURES });
  const mount = createSyncMount(hub, {
    resources,
    lists: {
      async files() {
        // Thumbnails render for a Home in sight only: a document hides it.
        const inSight = shown === null;
        if (!inSight) listedUnseen = true;
        const listed = await projects.list({ thumbnails: inSight });
        return { folder: projects.folder(), home: homedir(), projects: listed };
      },
      thumbnail: (hash) => thumbnails.read(hash),
      library: () => cleanup.report(),
      libraryImage: resources.image,
      fonts: async () => cachedFaces(fonts.families()),
      font: resources.font,
      agents: async () => ({
        agents: activity.agents(
          service.documents
            .list()
            .map(({ path, workingAgents }) => ({ path, agents: workingAgents })),
        ),
        calls: activity.calls(),
      }),
      work: async () => activity.work(service.documents.list()),
    },
    page: null,
    host: routes,
  });

  const { server, agents } = await listen(settings.port, {
    services,
    mount,
    onCall: observe,
    place: { kind: "app" },
  });
  return {
    origin: new URL(server.url).origin,
    agents,
    identity,
    workspace,
    library,
    usage,
    fonts,
    projects,
    thumbnails,
    cleanup,
    shown(document) {
      shown = document;
      // Those of Home not rendered yet wait for it to show again.
      if (document !== null) return thumbnails.want([]);
      // The window says what it shows by its process and asks for lists over HTTP: a list may come
      // first. It is made again, for the thumbnails.
      if (listedUnseen) routes.changed("files");
      listedUnseen = false;
    },
    installedFonts: installed.set,
    async quit(discard) {
      let ended: Promise<unknown> | undefined;
      let unsaved: Unsaved[] = [];
      await workspace.whileHeld(async (paused) => {
        unsaved = paused.unsaved
          .map(({ document, message }) => ({
            document: document.documentId,
            change: document.change,
            path: document.path,
            message,
          }))
          .filter(
            (one) =>
              !discard.some(
                ({ document, change }) => document === one.document && change === one.change,
              ),
          );
        if (unsaved.length > 0) return;
        // The views are told that the server stops, not that their documents closed.
        hub.stop();
        paused.end();
        // Waited for once nothing is held: it waits for this to end.
        ended = workspace.close({ discard: true });
      });
      if (unsaved.length > 0) return { ok: false, unsaved };
      await (ended ?? workspace.close({ discard: true }));
      await server.close();
      // The last writes reached the disk: what they reference too, and the library's index. A font
      // still downloading is not waited for: its family is downloaded again when asked.
      await Promise.all([usage.flush(), library.settled(), projects.settled()]);
      return { ok: true };
    },
  };
}

const said = ({ message }: { message: string }): Said => ({ message });
type Renamed = Said & { path?: string };
const renamed = ({ message, path }: Renamed): Renamed =>
  path === undefined ? { message } : { message, path };

/**
 * Serves on `port`, or on any free one when that fails: the window still needs its documents, and
 * agents are told of no address they are not set to.
 */
async function listen(
  port: number,
  options: Omit<Parameters<typeof startMcpServer>[0], "port">,
): Promise<{ server: RunningMcpServer; agents: AgentsAddress }> {
  const first = await startMcpServer({ ...options, port });
  if (first.ok) return { server: first, agents: { on: true, url: first.url } };
  const taken = first.reason === "port-in-use";
  const message = taken
    ? `The MCP server is off: port ${port} on 127.0.0.1 is already in use, maybe by another ` +
      "agentdesign window. Agents cannot reach this window. To connect them, close the " +
      "program using the port, then restart agentdesign."
    : `The MCP server is off: ${first.message}`;
  const server = await startMcpServer({ ...options, port: 0 });
  if (!server.ok) throw new Error(server.message);
  return { server, agents: { on: false, reason: taken ? "port-taken" : "failed", message } };
}
