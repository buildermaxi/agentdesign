import {
  BUILD_VERSION,
  getPages,
  type LibraryReport,
  openDocument,
  projectName,
  type ProjectsReport,
  SCHEMA_VERSION,
  SYNC_BEAT_MS,
  SYNC_FEATURES,
  SYNC_PROTOCOLS,
} from "@opendesign/core";
import {
  type AppFile,
  type AppService,
  type AssetStore,
  type CallObserver,
  FILE_EXTENSION,
  fileFailure,
  type FileReferences,
  type ImageFailure,
  type AddedImage,
  type ListedDesign,
  NO_SUCH_DESIGN,
  type OpenDocument,
  type OpenDocuments,
  type Renderer,
  type ToolServices,
} from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AccessStore, Project } from "./access-store.ts";
import { createAgentActivity } from "./agent-activity.ts";
import { type AddressRule, refusedRemoteAddress } from "./address-rule.ts";
import { type ChromiumRenderer, createChromiumRenderer } from "./chromium.ts";
import { openDesigns } from "./designs.ts";
import { RECOVERY_FOLDER } from "./drafts.ts";
import type { ServedDocument } from "./document.ts";
import { readTextFile } from "./files.ts";
import { serveFolder } from "./folder.ts";
import { createHostRoutes } from "./host-http.ts";
import { createHostLists } from "./host-lists.ts";
import { createImageImport, type ResolveHost } from "./image-import.ts";
import { checkProjectFolder, projectData } from "./project-folder.ts";
import { createSyncMount, type SyncMount } from "./sync-http.ts";
import { createSyncHub } from "./sync-hub.ts";
import { designsIn } from "./workspace.ts";

/**
 * One project of a remote server: its folder, its image library, its fonts, its renders, its
 * documents and the views on them. No two projects share any of them, so what one of its callers
 * names (an ID, a transaction, an image's hash) is looked for in this project and nowhere else.
 *
 * Its designs are named `opendesign://<project>/<document>/<file name>`, where the name is only to be
 * read: the IDs alone say which design it is. No path of the machine is told, and none is taken.
 */
export type RemoteProject = {
  /**
   * What the tools of one caller reach the project with. `downloads`: what holds its images.
   * `allowed`: whether it still may write, asked just before what it asked is made.
   */
  services(downloads: DownloadGate, allowed: () => boolean): ToolServices;
  /** Told of each call of its agents. */
  onCall: CallObserver;
  /** Its designs, and which are open or looked at. */
  designs(): Promise<ListedDesign[]>;
  sync: SyncMount;
  /** Keeps an image someone sent. */
  addImage(bytes: Uint8Array): Promise<AddedImage | ImageFailure>;
  /** Waits for the writes running, then ends everything open. */
  close(): Promise<void>;
};

/** Runs a download in its caller's share of them, or says why not. */
export type DownloadGate = (
  download: () => Promise<AddedImage | ImageFailure>,
) => Promise<AddedImage | ImageFailure>;

export type RemoteProjectOptions = {
  project: Project;
  store: AccessStore;
  /** The server's data folder: the project's images and fonts are in it. */
  data: string;
  imageBytes: number;
  /** Tests only. */
  renderer?: ChromiumRenderer;
  /** Tests only: how an image's host is found, and which addresses are refused. */
  network?: { resolveHost?: ResolveHost; refuses?: AddressRule };
};

const REFERENCE = /^opendesign:\/\/([0-9a-f]+)\/([0-9a-f]+)(?:\/[^/]*)?$/;
/** The project that `reference` is written with; `undefined` when it is no reference. */
export const projectOfReference = (reference: string): string | undefined =>
  REFERENCE.exec(reference)?.[1];
/** The design of ID `id` in the project `projectId`, its file at `path`. */
const referenceIn = (projectId: string, id: string, path: string) =>
  `opendesign://${projectId}/${id}/${basename(path)}`;
/** `path` as the store has it: relative to the project's folder, `root`. */
const pathIn = (root: string, path: string) => relative(root, path).split(sep).join("/");
/** A project nobody captures from this long needs no browser. */
const RENDERER_IDLE_MS = 5 * 60_000;
/** Something that reads as a path of this machine. */
const ANY_PATH = /(?:^|[\s"'`(=:])(?:\/[^\s/]|[A-Za-z]:[\\/])/;

export async function openRemoteProject(
  options: RemoteProjectOptions,
): Promise<{ ok: true; project: RemoteProject } | { ok: false; message: string }> {
  const { project, store, data } = options;
  // Again, though they were when it was added: a link may lead elsewhere now.
  const others = store.projects().filter(({ id }) => id !== project.id);
  const checked = await checkProjectFolder(project.folder, data, others);
  if (!checked.ok) return checked;
  if (checked.folder !== project.folder) {
    return { ok: false, message: `${project.folder} now leads to ${checked.folder}.` };
  }
  const served = await serveFolder(project.folder);
  if (!served.ok) return served;
  const { root } = served.folder;

  const own = projectData(data, project.id);
  const inFolder = (path: string) => pathIn(root, path);
  /** The design of ID `id`, at `path` in the folder. */
  const referenceTo = (id: string, path: string) => referenceIn(project.id, id, path);
  /** Only a newly created or discovered file, or a recovery copy, gets a new ID. */
  function register(path: string): string {
    try {
      const reference = referenceTo(store.documentId(project.id, inFolder(path)), path);
      references.set(path, reference);
      return reference;
    } catch (error) {
      // The project was just removed: what is still open in it keeps its name until it is closed.
      const known = references.get(path);
      if (known === undefined) throw error;
      return known;
    }
  }
  /**
   * A view can resume by its in-memory document ID after a rebuild removed its file.
   * Keep its last name for replies only. A request still needs a current catalogue row.
   */
  const references = new Map<string, string>();
  function referenceOf(path: string): string {
    const id = store.knownDocument(project.id, inFolder(path));
    if (id !== undefined) return referenceTo(id, path);
    const previous = references.get(path);
    if (previous === undefined) throw new Error("An open design has no project reference.");
    return previous;
  }

  /** The path of the design `reference` names, or `undefined` when it names none of this project. */
  function pathOf(reference: string): string | undefined {
    const [, projectId, id] = REFERENCE.exec(reference) ?? [];
    if (id === undefined || projectId !== project.id) return undefined;
    const path = store.documentPath(project.id, id);
    if (path === undefined) return undefined;
    const absolute = join(root, path);
    references.set(absolute, referenceTo(id, path));
    return absolute;
  }
  const checks: FileReferences = {
    // The same for everything else: another project's reference, a path, whether it is there or not.
    check: (file) => (pathOf(file) === undefined ? NO_SUCH_DESIGN : undefined),
  };

  /** `message` with no path of this machine. A design is said by its reference, where it has one. */
  function say(message: string): string {
    const named = message.replaceAll(/`([^`]+)`/g, (whole, path: string) => {
      if (!path.startsWith(root + sep) || !path.endsWith(FILE_EXTENSION)) return whole;
      const id = path.includes(RECOVERY_FOLDER)
        ? store.documentId(project.id, inFolder(path))
        : store.knownDocument(project.id, inFolder(path));
      return id === undefined ? whole : `\`${referenceTo(id, path)}\``;
    });
    return named
      .replaceAll(root + sep, "")
      .replaceAll(root, "the project's folder")
      .replaceAll(own + sep, "")
      .replaceAll(own, "the project's data");
  }

  const opened = await openDesigns(served.folder, {
    version: BUILD_VERSION,
    assets: join(own, "assets"),
    fonts: join(own, "fonts"),
    onWork: () => host.changed("work"),
    say,
  });
  if (!opened.ok) return opened;
  const { designs } = opened;
  const { workspace, resources, library } = designs;
  const { service, transactions } = workspace;

  /** Each document as the clients see it: always the same one, as they are compared. */
  const shown = new WeakMap<OpenDocument, OpenDocument>();
  /** And the document that each is. */
  const shownOf = new WeakMap<OpenDocument, OpenDocument>();
  function show(document: OpenDocument): OpenDocument {
    const known = shown.get(document);
    if (known !== undefined) return known;
    const shows: OpenDocument = {
      get path() {
        return document.path === null ? null : referenceOf(document.path);
      },
      get name() {
        return basename(document.path ?? "");
      },
      get formerPaths() {
        return (document.formerPaths ?? []).map(referenceOf);
      },
      host: document.host,
      async file(): Promise<AppFile | null> {
        const file = await document.file();
        if (file === null) return null;
        const { path, drafts } = file;
        return {
          ...file,
          path: referenceOf(path),
          name: basename(path),
          ...(drafts === undefined ? {} : { drafts: drafts.map(register) }),
        };
      },
    };
    shown.set(document, shows);
    shownOf.set(shows, document);
    return shows;
  }
  // An open view may outlive its catalogue row. Never issue it a new ID just for being open.
  const listed = (path: string) => store.knownDocument(project.id, inFolder(path)) !== undefined;
  const visible = (document: OpenDocument) => document.path !== null && listed(document.path);
  const documents: OpenDocuments = {
    list: () => service.documents.list().filter(visible).map(show),
    cached: () => (service.documents.cached?.() ?? []).filter(visible).map(show),
    active() {
      const active = service.documents.active();
      return active !== null && visible(active) ? show(active) : null;
    },
    // With another name after its IDs, or none, it is the same design.
    async resolvePath(given) {
      const path = pathOf(given);
      return path === undefined ? given : referenceOf(path);
    },
  };

  const appFor = (allowed: () => boolean): AppService => ({
    version: workspace.app.version,
    async open(reference) {
      const path = pathOf(reference);
      if (path === undefined) return NO_SUCH_DESIGN;
      const result = await workspace.app.open(path);
      return result.ok ? { ok: true, path: referenceOf(result.path) } : result;
    },
    // Its tool takes a name only (`FileReferences`).
    create: async () => fileFailure("invalid-path", "Give a name, not a path."),
    async createNew(name) {
      const created = await workspace.app.createNew(name, allowed);
      if (!created.ok) return created;
      host.changed("files");
      return { ...created, path: register(created.path) };
    },
    async files() {
      const found = await workspace.app.files();
      return found
        .filter(({ path, missing }) => !missing || listed(path))
        .map(({ path, name, modified, pages, missing }) => ({
          path: missing ? referenceOf(path) : register(path),
          name,
          modified,
          pages,
          missing,
        }));
    },
  });

  const images = createImageImport({
    library,
    version: BUILD_VERSION,
    files: false,
    maxBytes: options.imageBytes,
    refuses: refusedRemoteAddress,
    ...options.network,
  });
  /** An image, or why not, with no path in it. */
  const answered = (added: AddedImage | ImageFailure) =>
    added.ok ? added : { ...added, message: say(added.message) };

  const chromium =
    options.renderer ?? createChromiumRenderer({ resources, idleMs: RENDERER_IDLE_MS });
  const renderer: Renderer = {
    capture: async (request) => unnamed(await chromium.capture(request)),
    measure: async (request) => unnamed(await chromium.measure(request)),
    accessibility: async (request) => unnamed(await chromium.accessibility(request)),
    print: async (request) => unnamed(await chromium.print(request)),
  };

  const hub = createSyncHub({
    service,
    async viewFile(reference, viewed) {
      const path = pathOf(reference);
      return path === undefined ? NO_SUCH_DESIGN : workspace.view(path, viewed);
    },
    pathOf: ({ path }) => referenceOf(path),
    say: (message) => withoutPaths(say(message), "The file could not be written"),
    features: SYNC_FEATURES,
  });
  const lists = createHostLists({
    folder: root,
    designs: workspace.designs,
    designAt: workspace.designAt,
    async readDesign(path) {
      const read = (await served.folder.stillLeadsTo(path)) ? await readTextFile(path) : null;
      return read?.ok === true ? read.text : null;
    },
    library,
    resources,
    renderer,
  });
  /** What is listed at `path`, as the clients name it; `undefined` for one that is gone. */
  const shownAt = (path: string, missing: boolean) =>
    missing ? (listed(path) ? referenceOf(path) : undefined) : register(path);
  async function files(): Promise<ProjectsReport> {
    const { projects } = await lists.files();
    return {
      folder: project.name,
      // Nothing is shown from it.
      home: "/",
      projects: projects.flatMap((each) => {
        const path = shownAt(each.path, each.missing);
        return path === undefined ? [] : [{ ...each, path }];
      }),
    };
  }
  async function libraryReport(): Promise<LibraryReport> {
    const report = await lists.library();
    const names = new Map<string, string>();
    for (const { path, vanished } of report.files) {
      const shows = shownAt(path, vanished);
      if (shows !== undefined) names.set(path, shows);
    }
    return {
      ...report,
      images: report.images.map((image) => ({
        ...image,
        usedBy: image.usedBy.flatMap((path) => names.get(path) ?? []),
      })),
      files: report.files.flatMap(({ path, vanished }) => {
        const shows = names.get(path);
        return shows === undefined ? [] : [{ path: shows, vanished }];
      }),
    };
  }
  const activity = createAgentActivity({
    documentOf(on) {
      const path = typeof on === "string" ? pathOf(on) : shownOf.get(on)?.path;
      const document = typeof path === "string" ? service.at(path) : undefined;
      if (document === undefined) return undefined;
      return { id: document.documentId, path: referenceOf(document.path), served: document };
    },
    onChange: () => host.changed("agents"),
    onWork: () => host.changed("work"),
  });
  const host = createHostRoutes({
    identity: {
      name: "agentdesign",
      version: BUILD_VERSION,
      protocols: [...SYNC_PROTOCOLS],
      schema: SCHEMA_VERSION,
      environment: service.environmentId,
      kind: "project",
      folder: project.name,
    },
    actions: (caller) => ({
      async open({ path: reference }) {
        const path = pathOf(reference);
        if (path === undefined) return NO_SUCH_DESIGN;
        const there = await workspace.documentFor(path);
        return there.ok ? { ok: true, document: named(there.document) } : there;
      },
      async new() {
        const created = await workspace.newDocument(() => caller.may("write"));
        if (!created.ok) return created;
        register(created.document.path);
        host.changed("files");
        return { ok: true, document: named(created.document) };
      },
    }),
    // A dead link is found out by the silence of what is always said.
    aliveMs: SYNC_BEAT_MS,
    say: (message) => withoutPaths(say(message), "It could not be done"),
  });
  const named = ({ documentId, path }: ServedDocument) => ({
    id: documentId,
    path: referenceOf(path),
  });
  const sync = createSyncMount(hub, {
    resources,
    lists: {
      ...lists,
      files,
      library: libraryReport,
      agents: async () => ({
        agents: activity.agents(
          service.documents
            .list()
            .filter(visible)
            .map(({ path, workingAgents }) => ({ path: referenceOf(path), agents: workingAgents })),
        ),
        calls: activity.calls(),
      }),
      work: async () => activity.work(service.documents.list().filter(visible)),
    },
    page: null,
    host,
  });

  return {
    ok: true,
    project: {
      services(downloads, allowed) {
        const assets: AssetStore = {
          add: async (source, added) =>
            // What the call holds already is counted with it.
            /^\s*data:/i.test(source)
              ? answered(await images.add(source, { ...added, allowed }))
              : downloads(async () => answered(await images.add(source, { ...added, allowed }))),
          has: (hash) => images.has(hash),
        };
        return {
          documents,
          transactions,
          app: appFor(allowed),
          renderer,
          assets,
          images: resources,
          references: checks,
        };
      },
      onCall: activity.observe,
      async designs() {
        // As one that is not open (`designsOfClosed`): with no folder, it has no designs to tell of.
        if (!(await served.folder.stillLeadsTo(root))) throw new Error(`${root} leads elsewhere.`);
        await fs.readdir(root);
        const known = await appFor(() => false).files();
        const open = new Set(documents.list().map(({ path }) => path));
        const active = documents.active()?.path;
        return known.map(({ pages, ...file }) =>
          Object.assign(file, {
            pages: async () => pages,
            open: open.has(file.path),
            active: file.path === active,
          }),
        );
      },
      sync,
      addImage: async (bytes) => answered(await library.add(bytes, options.imageBytes)),
      async close() {
        hub.stop();
        await designs.close();
        await sync.close();
        await chromium.close();
      },
    },
  };
}

/** How many pages the designs of projects that are not open have, by project and path, each as its file was. */
export type PageCounts = Map<string, Map<string, { stamp: string; pages: number | null }>>;

let reading: Promise<unknown> = Promise.resolve();
/** `read` once those asked before it are done, and what else waits had its turn: each holds everyone else. */
function inTurn<T>(read: () => T): Promise<T> {
  const done = reading.then(() => setImmediate()).then(read);
  reading = done.catch(() => undefined);
  return done;
}

/**
 * The designs of `project`, which is not open: its folder is read, and none of its files until their pages
 * are asked for, then again only once they changed (`counts`). Throws when the folder is not there, or no
 * longer the project's.
 */
export async function designsOfClosed(
  { id: projectId, folder }: Project,
  store: AccessStore,
  counts: PageCounts = new Map(),
): Promise<ListedDesign[]> {
  const served = await serveFolder(folder);
  if (!served.ok) throw new Error(served.message);
  const { root, stillLeadsTo } = served.folder;
  if (root !== folder) throw new Error(`${folder} now leads to ${root}.`);
  const paths = await designsIn(root, (unread, error) => {
    if (unread === root) throw error;
  });
  const known = counts.get(projectId) ?? new Map<string, { stamp: string; pages: number | null }>();
  counts.set(projectId, known);
  const there = new Set(paths);
  for (const path of known.keys()) if (!there.has(path)) known.delete(path);
  const listed = paths.map(async (path): Promise<ListedDesign[]> => {
    const stats = await fs.stat(path).catch(() => null);
    // Gone since.
    if (stats === null) return [];
    const stamp = `${stats.ino} ${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}`;
    return [
      {
        path: referenceIn(projectId, store.documentId(projectId, pathIn(root, path)), path),
        name: projectName(path),
        modified: stats.mtime.toISOString(),
        missing: false,
        open: false,
        active: false,
        async pages() {
          if (!(await stillLeadsTo(path))) return null;
          const before = known.get(path);
          if (before?.stamp === stamp) return before.pages;
          const read = await readTextFile(path);
          if (!read.ok) return null;
          const pages = await inTurn(() => {
            const design = openDocument(read.text);
            return design.ok ? getPages(design.document).length : null;
          });
          known.set(path, { stamp, pages });
          return pages;
        },
      },
    ];
  });
  return (await Promise.all(listed)).flat();
}

/** `result`, unless it tells where something is on this machine: that is said in the log alone. */
function unnamed<T extends { ok: boolean }>(result: T): T {
  if (result.ok || !("message" in result)) return result;
  return {
    ...result,
    message: withoutPaths(String(result.message), "The server could not render"),
  };
}

/** `message`, or `instead` when it tells where something is on this machine. */
function withoutPaths(message: string, instead: string): string {
  if (!ANY_PATH.test(message)) return message;
  console.error(`${instead}: ${message}`);
  return `${instead}: its owner finds why in its log.`;
}
