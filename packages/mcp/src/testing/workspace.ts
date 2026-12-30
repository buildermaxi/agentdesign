import {
  assetHash,
  type Author,
  type CommandName,
  createDocument,
  createSession,
  DESIGN_EXTENSION,
  listAssetReferences,
  openDocument,
  projectName,
  type Session,
  summarizeChanges,
} from "@opendesign/core";
import {
  type AppService,
  type CreatedFileResult,
  fileFailure,
  type FileResult,
  type KnownFile,
  type LastSave,
} from "../app.ts";
import { createMemoryAssetStore } from "../assets.ts";
import { type ChangeFeed, createChangeFeed } from "../changes.ts";
import type { OpenDocument, OpenDocuments } from "../documents.ts";
import { createMemoryCanvas, createMemoryHost, type DocumentHost } from "../host.ts";
import { startMcpServer } from "../server.ts";
import { createTransactions } from "../transactions.ts";
import type { BundleContents, TraceHost } from "./host-trace.ts";
import { requestReached } from "./reached.ts";

const HUMAN: Author = { kind: "human" };
const FOLDER = "/memory/designs";
const PROJECTS = "/memory/projects";

/** A document open in the workspace: `createMemoryHost` on its session, and its file. */
type Open = {
  path: string;
  formerPaths: string[];
  session: Session;
  feed: ChangeFeed;
  /** `DocumentHost.current`'s token: another at each opening. */
  token: string;
  document: OpenDocument;
  /** The file's text as last read or written here: a save replaces nothing else. */
  known: string;
  lastSave: LastSave;
  /** The human was told that the last changes are not on disk: closing again discards them. */
  warned: boolean;
};

export type MemoryWorkspaceOptions = {
  /** Draws the ID suffix of each session and of each new file: base 36, never the same twice. */
  newSuffix(): string;
};

/**
 * The app as the MCP sees it, with neither Electron nor a disk: several documents, each a `core`
 * session behind `createMemoryHost`, their files and bundles in a map, and the real server and
 * transactions over HTTP. It is the memory host of the trace (`runHostTrace`), and only does what
 * the trace asks of a host: no renderer, no fonts, and a file is saved only when asked.
 */
export async function createMemoryWorkspace({
  newSuffix,
}: MemoryWorkspaceOptions): Promise<TraceHost & { close(): Promise<void> }> {
  const disk = new Map<string, string | BundleContents>();
  const images = createMemoryAssetStore();
  const transactions = createTransactions({ clock: () => now });
  let now = 0;
  let open: Open[] = [];
  /** What the human looks at: a file an agent opens stays behind it. */
  let active: Open | null = null;
  let openings = 0;

  const at = (path: string) => open.find((file) => file.path === path);
  function opened(path: string): Open {
    const file = at(path);
    if (file === undefined) throw new Error(`${path} is not open.`);
    return file;
  }

  function load(path: string, text: string): FileResult {
    const read = openDocument(text);
    if (!read.ok) return fileFailure("invalid-file", read.message);
    const session = createSession({ document: read.document, sessionSuffix: newSuffix() });
    const token = `opening-${++openings}`;
    const feed = createChangeFeed({ id: token });
    const inner = createMemoryHost(session, () => now, createMemoryCanvas(), feed);
    const host: DocumentHost = {
      ...inner,
      current: async () => ({ ok: true, document: token }),
    };
    const file: Open = {
      path,
      formerPaths: [],
      session,
      feed,
      token,
      document: {
        get path() {
          return file.path;
        },
        get formerPaths() {
          return file.formerPaths;
        },
        host,
        file: async () =>
          open.includes(file)
            ? { path: file.path, document: token, lastSave: file.lastSave }
            : null,
      },
      known: text,
      lastSave: null,
      warned: false,
    };
    open = [...open, file];
    return { ok: true, path };
  }

  function openFile(path: string): FileResult {
    if (at(path) !== undefined) return { ok: true, path };
    const text = disk.get(path);
    if (typeof text !== "string") return fileFailure("read-failed", `\`${path}\` is not there.`);
    return load(path, text);
  }

  function create(path: string): CreatedFileResult {
    // An agent that has the former path of an open document would write in the new file instead.
    const taken = disk.has(path) || open.some((file) => file.formerPaths.includes(path));
    if (taken) return fileFailure("already-exists", `\`${path}\` already exists.`);
    const session = createSession({ document: createDocument(), sessionSuffix: newSuffix() });
    const page = session.execute("createPage", { name: "Page 1" }, { author: HUMAN, time: 0 });
    if (!page.ok) throw new Error(page.message);
    disk.set(path, session.serialize());
    const made = openFile(path);
    return made.ok ? { ...made, pageId: page.output.pageId } : made;
  }

  function save(file: Open): boolean {
    const text = file.session.serialize();
    if (text === file.known) return true;
    if (disk.get(file.path) !== file.known) {
      file.lastSave = { ok: false, message: "it changed on disk." };
      return false;
    }
    disk.set(file.path, text);
    file.known = text;
    file.lastSave = { ok: true };
    return true;
  }

  /** Undo and Redo of the human, told to who waits for changes as the app's window does. */
  function history(file: Open, kind: "undo" | "redo") {
    const result = file.session[kind]();
    if (!result.ok) return { ok: false as const, reason: result.reason };
    file.feed.record(HUMAN, summarizeChanges(result.patches), now);
    return { ok: true as const };
  }

  const app: AppService = {
    version: "memory",
    open: async (path) => openFile(path),
    create: async (path) => create(path),
    createNew: async (name) => create(`${PROJECTS}/${name ?? "Untitled"}${DESIGN_EXTENSION}`),
    async files(): Promise<KnownFile[]> {
      return [...disk].flatMap(([path, text]) => {
        if (typeof text !== "string") return [];
        const read = openDocument(text);
        return {
          path,
          name: projectName(path),
          modified: new Date(now).toISOString(),
          pages: read.ok ? Object.keys(read.document.pages).length : null,
          missing: false,
        };
      });
    },
  };
  const documents: OpenDocuments = {
    list: () => open.map(({ document }) => document),
    active: () => active?.document ?? null,
    resolvePath: async (path) => path,
  };

  const server = await startMcpServer({
    services: { documents, assets: images.store, app, transactions },
    port: 0,
  });
  if (!server.ok) throw new Error(server.message);

  return {
    url: server.url,
    folder: FOLDER,
    projectsFolder: PROJECTS,
    async setTime(ms) {
      now = ms;
    },
    text: async (path) => opened(path).session.serialize(),
    save: async (path) => save(opened(path)),
    requestReached: (path, request) => requestReached(opened(path).document.host, request),
    human: {
      async goTo(path) {
        active = opened(path);
      },
      run: async (path, command: CommandName, input) =>
        opened(path).document.host.execute(command, input, HUMAN),
      undo: async (path) => history(opened(path), "undo"),
      redo: async (path) => history(opened(path), "redo"),
      async rename(path, name) {
        const file = opened(path);
        if (!save(file)) throw new Error(`The last changes of ${path} are not on disk.`);
        const to = `${path.slice(0, path.lastIndexOf("/"))}/${name}${DESIGN_EXTENSION}`;
        disk.set(to, file.known);
        disk.delete(path);
        file.formerPaths = [...file.formerPaths, path];
        file.path = to;
      },
      async close(path) {
        const file = opened(path);
        if (!save(file) && !file.warned) {
          file.warned = true;
          return false;
        }
        const index = open.indexOf(file);
        open = open.filter((other) => other !== file);
        if (active === file) active = open[index] ?? open[index - 1] ?? null;
        transactions.documentGone(file.token);
        file.feed.end();
        return true;
      },
      async exportBundle(path) {
        const file = opened(path);
        if (!save(file)) throw new Error(`The last changes of ${path} are not on disk.`);
        const used = listAssetReferences(file.session.document).flatMap(
          (src) => assetHash(src) ?? [],
        );
        const bundle = `${path}.zip`;
        disk.set(bundle, {
          design: file.known,
          images: [...new Set(used)].filter((hash) => images.images.has(hash)).toSorted(),
        });
        return bundle;
      },
      async openBundle(path) {
        const bundle = disk.get(path);
        if (typeof bundle !== "object") throw new Error(`No bundle at ${path}.`);
        const design = path.replace(/\.zip$/, "");
        if (disk.has(design)) throw new Error(`${design} is taken.`);
        disk.set(design, bundle.design);
        const extracted = openFile(design);
        if (!extracted.ok) throw new Error(extracted.message);
        active = opened(design);
        return design;
      },
    },
    async readBundle(path) {
      const bundle = disk.get(path);
      if (typeof bundle !== "object") throw new Error(`No bundle at ${path}.`);
      return bundle;
    },
    disk: {
      async read(path) {
        const text = disk.get(path);
        return typeof text === "string" ? text : null;
      },
      async write(path, text) {
        disk.set(path, text);
      },
      async copy(from, to) {
        const file = disk.get(from);
        if (file === undefined) throw new Error(`Nothing at ${from}.`);
        disk.set(to, file);
      },
    },
    close: () => server.close(),
  };
}
