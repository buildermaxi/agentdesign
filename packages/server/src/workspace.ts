import {
  assetHash,
  DESIGN_EXTENSION,
  getPages,
  listAssetReferences,
  MAX_TABS,
  openDocument,
  type OpenDocumentResult,
  projectName,
} from "@opendesign/core";
import {
  type AppService,
  type CreatedFileResult,
  checkFilePath,
  FILE_EXTENSION,
  type FileFailure,
  fileFailure,
  type FileResult,
  hostFailure,
  type HostFailure,
  type KnownFile,
  type OpenDocument,
  type OpenDocuments,
  sha256,
  type Transactions,
} from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type AssetUsage, recordingAccess, writeDesignFile } from "./asset-usage.ts";
import { createFileAtomic } from "./atomic-write.ts";
import type { ServedDocument } from "./document.ts";
import {
  createDocumentService,
  type DocumentService,
  type DocumentServiceOptions,
  type DocumentView,
  type PausedDocuments,
  type ViewOptions,
} from "./document-service.ts";
import { createDraftKeeper } from "./draft-keeper.ts";
import { RECOVERY_FOLDER } from "./drafts.ts";
import { betweenSaves } from "./file-lock.ts";
import { createFolder, readTextFile, resolvePath } from "./files.ts";
import type { ServedFolder } from "./folder.ts";
import { newDocument } from "./new-document.ts";
import { openServedFile, type ServedFile, type StoreAccess } from "./served-file.ts";
import { thumbnailArtboard } from "./thumbnail-page.ts";

/** What New names a file, then that and a number, as the app does. */
const UNTITLED = "Untitled";
/** The most names New tries. */
const MAX_UNTITLED = 1000;

/** The designs of one folder, as the MCP tools reach them, and the views people have on them. */
export type Workspace = {
  documents: OpenDocuments;
  transactions: Transactions;
  app: Omit<AppService, "createNew"> & {
    /** `allowed`: whether who asks still may, asked just before the file is made. */
    createNew(name?: string, allowed?: () => boolean): Promise<CreatedFileResult>;
  };
  service: DocumentService;
  /** The document as the tools have it: a path they read there is known to an agent from then on. */
  told(document: ServedDocument): OpenDocument;
  /** A person looks at the file at `path`: read first, unless it is in memory. */
  view(
    path: string,
    options?: ViewOptions,
  ): Promise<{ ok: true; view: DocumentView } | FileFailure>;
  /**
   * The file at `path`, read first unless it is in memory. Only cached, unless it is open already:
   * `service.open` and `service.view` keep it.
   */
  documentFor(path: string): Promise<{ ok: true; document: ServedDocument } | FileFailure>;
  /**
   * Hands the file at `path` over to another server: its document is saved, held while `check` runs,
   * then closed for everyone, its transactions with it, and the file is not opened here again until
   * `takeBack`. When it cannot be saved, or `check` says why not, the document goes on.
   */
  handOver(
    path: string,
    check: (held: { path: string; text: string }) => Promise<string | null>,
  ): Promise<{ ok: true } | FileFailure>;
  takeBack(path: string): Promise<{ ok: true } | FileFailure>;
  /** Whether another server has the file at `path`, resolved: nothing here writes there. */
  isAway(path: string): boolean;
  /**
   * An untitled file made for the person: like one they open, it is only cached until something keeps
   * it. `allowed`: as for `createNew`.
   */
  newDocument(
    allowed?: () => boolean,
  ): Promise<{ ok: true; document: ServedDocument } | FileFailure | HostFailure>;
  /** Why no other file can open now, if so. */
  full(): FileFailure | undefined;
  /** Runs `body` while no file opens or is created. Refused once the workspace closed. */
  exclusive<T>(body: () => Promise<T>): Promise<T | FileFailure>;
  /**
   * Runs `body` while every document is held as it is, its last changes on disk, and no file opens:
   * the library's cleanup, and the end of the app. `body` resumes the documents, or ends them; they
   * resume by themselves once it ended.
   */
  whileHeld<T>(body: (held: PausedDocuments) => Promise<T>): Promise<T | FileFailure>;
  /** The designs `app.files` lists, with what a page shows of each (#266). */
  designs(): Promise<readonly KnownDesign[]>;
  /** The design at `path`, which `designs` listed, as it is now; `undefined` when it is gone. */
  designAt(path: string): Promise<KnownDesign | undefined>;
  /** The design at `path` is being saved, but `message`: an image it uses is not in the library. */
  warn(path: string, message: string): void;
  /**
   * Ends the transactions, waits for the writes running, then refuses every call. Gives the
   * documents that could not be saved, which stay (`DocumentService.end`): none when each write is
   * saved before it is answered.
   */
  close(options?: { discard: boolean }): Promise<readonly ServedDocument[]>;
};

/** A design of the folder, as it is on the disk. */
export type KnownDesign = KnownFile & {
  /** The SHA-256 of its text; `null` when it could not be read. */
  hash: string | null;
  /** Its first page is known to hold no artboard. */
  empty: boolean;
  /** The hashes of the images it uses. */
  images: readonly string[];
};

/** What opening a file gives: its document too. */
type Opened = { ok: true; path: string; document: ServedDocument } | FileFailure;
type Created =
  | (Extract<Opened, { ok: true }> & Pick<ReturnType<typeof newDocument>, "pageId">)
  | FileFailure
  | HostFailure;

export type WorkspaceOptions = Partial<DocumentServiceOptions> & {
  /** What `get_document_info` tells. */
  version: string;
  /** Which images each design uses: what is read and saved is recorded there. */
  usage: AssetUsage;
  /**
   * A message of here as its clients read it: for a host that does not tell them where its files
   * are. Applied to every failure and warning given, with the paths in it.
   */
  say?: (message: string) => string;
  /** What to do once the most files are open (`MAX_TABS`). */
  whenFull?: string;
  /** Tests only: writes a design in place of `writeDesignFile`. */
  writeFile?: StoreAccess["writeFile"];
  /** Tests only: reads a design in place of `readTextFile`. */
  readFile?: StoreAccess["readFile"];
};

/** What a call naming a transaction unknown here is told, by a server that keeps none on disk. */
const MAYBE_RESTARTED =
  " If it was begun before the server restarted, its commit may have been saved: open the file and " +
  "read it before you make its changes again.";

/** Why nothing is done to the file at `path`, for a person. */
export const awayMessage = (path: string) =>
  `${basename(path)} was handed over to another agentdesign server, which alone writes it now.`;

const elsewhere = (path: string) =>
  fileFailure(
    "read-failed",
    `\`${path}\` was handed over to another agentdesign server, which alone writes it now: ` +
      "open it there.",
  );

/** Why nothing is created at `given`. It tells an agent where the document in the way is. */
function takenBy(
  { document, how }: NonNullable<ReturnType<DocumentService["taker"]>>,
  given: string,
  tells: boolean,
): FileFailure {
  const path = tells ? document.tellPath() : document.path;
  const why = {
    here: `\`${given}\` is open: it was left as it is.`,
    // An agent that has this path would write in the new file instead of the document it knows.
    former:
      `\`${given}\` was the path of \`${path}\`, renamed while open: calls that name it still ` +
      "reach that document, so nothing was created.",
    // In the way of that document's next save, or of an agent's calls.
    under: `\`${given}\` needs a folder at a path of \`${path}\`, an open document: nothing was created.`,
  };
  return fileFailure("already-exists", why[how]);
}

/**
 * Serves the designs of `folder`. A write is on disk before it is answered, unless `options` say
 * otherwise; the version of one that cannot be saved is then kept beside the design.
 */
export function createWorkspace(folder: ServedFolder, options: WorkspaceOptions): Workspace {
  const {
    version,
    usage,
    readFile = readTextFile,
    writeFile = writeDesignFile,
    savesFirst = true,
    say = (message) => message,
    whenFull = "restart the server to close them",
    ...others
  } = options;
  const service = createDocumentService({
    ...others,
    savesFirst,
    transactions: {
      ...(savesFirst ? { unknownNote: MAYBE_RESTARTED } : {}),
      ...others.transactions,
    },
  });
  const { transactions } = service;
  const said = <T extends { ok: boolean }>(result: T): T =>
    "message" in result && typeof result.message === "string"
      ? { ...result, message: say(result.message) }
      : result;
  let closed = false;
  /** What opens or creates a file runs one at a time: a file never has two documents. */
  let queue: Promise<unknown> = Promise.resolve();

  function inTurn<T>(body: () => Promise<T>): Promise<T | FileFailure> {
    const run = queue.then((): T | FileFailure | Promise<T> =>
      closed ? fileFailure("read-failed", "The server is stopping: nothing was done.") : body(),
    );
    queue = run.catch(() => undefined);
    return run;
  }

  /** Reads the file at `path`, which `folder` resolved, unless a link took its place since. */
  async function read(path: string) {
    if (await folder.stillLeadsTo(path)) return readFile(path);
    return { ok: false as const, message: `a symbolic link took the place of \`${path}\`.` };
  }

  const access = recordingAccess({ readFile: read, writeFile }, usage);
  const stillLeadsTo = (path: string) => folder.stillLeadsTo(path);
  const drafts = savesFirst
    ? createDraftKeeper({
        readFile: read,
        record: (path, text) => usage.record(path, text),
        stillLeadsTo,
        isOpen: (path) => service.at(path) !== undefined,
      })
    : null;
  /** The file of each document. */
  const stores = new WeakMap<ServedDocument, ServedFile>();

  /** The files another server has now. */
  const handedOver = new Set<string>();

  /** Reads the file at `path`, records what it uses, and serves it (`serve`). */
  async function readAndServe(path: string): Promise<Opened> {
    // As `recordingAccess` reads it, but parsed once for both: a large file takes a while.
    const done = await betweenSaves(path, async () => {
      const found = await read(path);
      if (!found.ok) return found;
      const opened = openDocument(found.text);
      await usage.record(path, found.text, opened);
      return { ok: true as const, text: found.text, opened };
    });
    const found = done.ok ? done.value : done;
    if (found.ok) return serve(path, found.text, found.opened);
    return fileFailure("read-failed", `Could not open \`${path}\`: ${found.message}`);
  }

  /** Starts serving what was read at `path`, in place of the document there if any. */
  async function serve(
    path: string,
    text: string,
    opened: OpenDocumentResult = openDocument(text),
  ): Promise<Opened> {
    if (!opened.ok) {
      return fileFailure(
        "invalid-file",
        `Could not open \`${path}\`: ${opened.message} (\`${opened.reason}\`).`,
      );
    }
    const file = openServedFile({
      migratedFrom: opened.migratedFrom,
      access: { readFile: read, writeFile: access.writeFile },
      stillLeadsTo,
      drafts,
    });
    const document = await service.load({
      path,
      document: opened.document,
      text,
      read: file.read,
      async save(at, known, saved) {
        const outcome = said(await file.save(at, known, saved));
        if (!outcome.ok || outcome.warning === undefined) return outcome;
        return { ok: true, warning: say(outcome.warning) };
      },
      ...(drafts === null ? {} : { drafts: drafts.of }),
    });
    if (document !== null) stores.set(document, file);
    if (document !== null) return { ok: true, path, document };
    // Changed here since its file was looked at: it goes on, as when nothing had been read.
    const there = service.at(path);
    if (there !== undefined) return { ok: true, path, document: there };
    return fileFailure("read-failed", `\`${path}\` was closed while it was opened: open it again.`);
  }

  /** Why no more file can open, or `undefined`. `there`: it is open already. */
  function full(there?: ServedDocument): FileFailure | undefined {
    const open = service.documents.list();
    if (open.length < MAX_TABS || (there !== undefined && open.includes(there))) return undefined;
    return fileFailure(
      "too-many-tabs",
      `${MAX_TABS} files are open, the most there can be: ${whenFull}.`,
    );
  }

  async function openFile(given: string, taking = false): Promise<Opened> {
    const resolved = await folder.resolve(given);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    if (!taking && handedOver.has(path)) return elsewhere(path);
    const there = service.at(path);
    const refused = full(there);
    if (refused !== undefined) return refused;
    if (there !== undefined) {
      const changed = await there.changedOnDisk();
      if (changed !== null) return readAndServe(path);
      const unknown = (await stores.get(there)?.unknown(path)) ?? null;
      if (unknown !== null) {
        return fileFailure("read-failed", `Could not read \`${path}\` again: ${unknown}`);
      }
      // It may have been closed meanwhile, or its move there have failed: it is read below.
      if (service.at(path) === there) return { ok: true, path, document: there };
    }
    return readAndServe(path);
  }

  /** Opens it for an agent: it stays open whoever looks at it. */
  function forAgent(opened: Opened): FileResult {
    if (!opened.ok) return opened;
    service.open(opened.document);
    return { ok: true, path: opened.path };
  }

  /** `tells`: a refusal says where the document in the way is. */
  async function createFile(given: string, allowed = () => true, tells = true): Promise<Created> {
    const resolved = await folder.resolve(given);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    const refused = full();
    if (refused !== undefined) return refused;
    if (handedOver.has(path)) return elsewhere(path);
    const taker = service.taker(path);
    if (taker !== undefined) return takenBy(taker, given, tells);
    const parent = await createFolder(dirname(path));
    const notCreated = (message: string) =>
      fileFailure("write-failed", `Could not create \`${given}\`: ${message}`);
    if (!parent.ok) return notCreated(`its folder could not be created: ${parent.message}`);
    // Asked again now that its folders are there: none of them is a link put there meanwhile.
    if (!(await folder.stillLeadsTo(path))) return notCreated("a symbolic link is in its path.");
    const { text, pageId } = newDocument();
    const made = await betweenSaves(path, async () => {
      if (!allowed()) return null;
      const result = await createFileAtomic(path, text);
      if (result.ok) await usage.record(path, text);
      return result;
    });
    const created = made.ok ? made.value : { ...made, exists: false };
    if (created === null) return hostFailure("access-ended");
    if (!created.ok) {
      return created.exists
        ? fileFailure("already-exists", `\`${given}\` already exists: it was left as it is.`)
        : notCreated(created.message);
    }
    const served = await serve(path, text);
    return served.ok ? { ...served, pageId } : served;
  }

  /** As `forAgent`. */
  function createdForAgent(created: Created): CreatedFileResult {
    if (!created.ok) return created;
    service.open(created.document);
    return { ok: true, path: created.path, pageId: created.pageId };
  }

  /** In the first untitled name that is free. */
  async function createUntitled(allowed?: () => boolean): Promise<Created> {
    for (let n = 1; n <= MAX_UNTITLED; n++) {
      const free = `${UNTITLED}${n === 1 ? "" : ` ${n}`}${DESIGN_EXTENSION}`;
      // oxlint-disable-next-line no-await-in-loop -- each name is tried once the previous is taken
      const made = await createFile(join(folder.root, free), allowed, false);
      if (made.ok || made.reason !== "already-exists") return made;
    }
    return fileFailure("already-exists", `Every "${UNTITLED}" name is taken.`);
  }

  /** The documents as the tools have them: a path read there is told to an agent. */
  const facades = new WeakMap<ServedDocument, ServedDocument>();
  function facadeOf(document: ServedDocument): ServedDocument {
    if (options.keepsPaths !== "told") return document;
    const known = facades.get(document);
    if (known !== undefined) return known;
    const facade = Object.create(document, {
      path: { get: () => document.tellPath() },
      formerPaths: { get: () => document.formerPaths },
      revision: { get: () => document.revision },
      settled: { get: () => document.settled },
    }) as ServedDocument;
    facades.set(document, facade);
    return facade;
  }

  const app: Workspace["app"] = {
    version,
    open: (path) => inTurn(async () => said(checkFilePath(path) ?? forAgent(await openFile(path)))),
    create: (path) =>
      inTurn(async () => said(checkFilePath(path) ?? createdForAgent(await createFile(path)))),
    createNew: async (name, allowed) => {
      const created = await inTurn(async (): Promise<CreatedFileResult> => {
        if (name === undefined) return createdForAgent(await createUntitled(allowed));
        const path = join(folder.root, `${name}${DESIGN_EXTENSION}`);
        return createdForAgent(await createFile(path, allowed));
      });
      return said(created);
    },
    files: async () =>
      (await designs()).map(({ path, name, modified, pages, missing }) => ({
        path,
        name,
        modified,
        pages,
        missing,
      })),
  };

  /** The designs described, by path, and the state of the file each time: a list reads the others. */
  let described = new Map<string, { stamp: string; design: KnownDesign }>();

  async function designs(): Promise<KnownDesign[]> {
    const paths = new Set(service.documents.list().flatMap(({ path }) => path ?? []));
    // Another folder may be there now, through a link: nothing of it is told.
    if (await folder.stillLeadsTo(folder.root)) {
      for (const path of await designsIn(folder.root)) paths.add(path);
    }
    const listed: typeof described = new Map();
    for (const path of paths) {
      // oxlint-disable-next-line no-await-in-loop -- one file at a time: each may be read whole
      listed.set(path, await describedNow(path));
    }
    described = listed;
    return [...listed.values()].map(({ design }) => design);
  }

  /** The file at `path` as it is now: read again only when it changed since it was described. */
  async function describedNow(path: string): Promise<{ stamp: string; design: KnownDesign }> {
    // Before it is read: a change made meanwhile is seen the next time.
    const stats = await fs.stat(path).catch(() => null);
    const stamp = `${stats?.ino} ${stats?.size} ${stats?.mtimeMs} ${stats?.ctimeMs}`;
    const known = described.get(path);
    const same = stats !== null && known?.stamp === stamp && (await folder.stillLeadsTo(path));
    return same ? known : { stamp, design: await describeFile(path) };
  }

  async function designAt(path: string): Promise<KnownDesign | undefined> {
    if (!described.has(path)) return undefined;
    const now = await describedNow(path);
    // Unless a list took its place meanwhile.
    if (described.has(path)) described.set(path, now);
    return now.design.missing ? undefined : now.design;
  }

  async function describeFile(path: string): Promise<KnownDesign> {
    const text = await read(path);
    // Refused, or not readable: nothing is told of what is there either.
    const stats = text.ok ? await fs.stat(path).catch(() => null) : null;
    const opened = text.ok ? openDocument(text.text) : undefined;
    const document = opened?.ok === true ? opened.document : null;
    return {
      path,
      name: projectName(path),
      modified: stats?.mtime.toISOString() ?? null,
      pages: document === null ? null : getPages(document).length,
      missing: !text.ok && text.missing === true,
      hash: text.ok ? sha256(Buffer.from(text.text)) : null,
      empty: document !== null && thumbnailArtboard(document) === undefined,
      images:
        document === null
          ? []
          : listAssetReferences(document).flatMap((src) => assetHash(src) ?? []),
    };
  }

  return {
    documents: {
      list: () => service.documents.list().map(facadeOf),
      cached: () => service.documents.cached().map(facadeOf),
      active() {
        const active = service.documents.active();
        return active === null ? null : facadeOf(active);
      },
      resolvePath,
    },
    transactions,
    app,
    service,
    told: facadeOf,
    designs,
    designAt,
    view: (path, viewed) =>
      inTurn(async () => {
        const opened = checkFilePath(path) ?? (await openFile(path));
        return opened.ok
          ? { ok: true as const, view: service.view(opened.document, viewed) }
          : said(opened);
      }),
    documentFor: (path) =>
      inTurn(async () => {
        const opened = checkFilePath(path) ?? (await openFile(path));
        return opened.ok ? { ok: true as const, document: opened.document } : said(opened);
      }),
    async handOver(given, check) {
      return inTurn(async (): Promise<{ ok: true } | FileFailure> => {
        const opened = await openFile(given);
        if (!opened.ok) return said(opened);
        const { path } = opened;
        const held = await service.pause(opened.document);
        try {
          const [unsaved] = held.unsaved;
          const [document] = held.documents;
          const why =
            unsaved !== undefined
              ? `its last changes are not on disk (${unsaved.message}).`
              : document === undefined
                ? "it was closed meanwhile."
                : await check({ path, text: document.text() });
          if (why !== null) {
            return said(fileFailure("write-failed", `\`${path}\` was not handed over: ${why}`));
          }
          handedOver.add(path);
          held.end();
          return { ok: true };
        } finally {
          held.resume();
        }
      });
    },
    takeBack: (path) =>
      inTurn(async () => {
        // Only this open may cross the handover guard. Even a failed open leaves ownership intact.
        const opened = checkFilePath(path) ?? (await openFile(path, true));
        if (!opened.ok) return said(opened);
        handedOver.delete(opened.path);
        return { ok: true as const };
      }),
    isAway: (path) => handedOver.has(path),
    newDocument: (allowed) =>
      inTurn(async () => {
        const created = await createUntitled(allowed);
        return created.ok ? { ok: true as const, document: created.document } : said(created);
      }),
    full: () => full(),
    exclusive: (body) => inTurn(body),
    whileHeld: (body) =>
      inTurn(async () => {
        const held = await service.pause();
        try {
          return await body(held);
        } finally {
          held.resume();
        }
      }),
    warn(path, message) {
      const document = service.at(path);
      if (document !== undefined) stores.get(document)?.warn(message);
    },
    async close(asked) {
      transactions.endAll("app-quitting");
      closed = true;
      await queue;
      const kept = await service.end(asked);
      await drafts?.retry();
      return kept;
    },
  };
}

/**
 * The design files in the folder at `path` and those under it. No link is followed, to a file or to
 * a folder: what it leads to is listed where it is, when that is in the folder served. (`readdir`'s
 * own `recursive` follows them on some runtimes.) A folder that cannot be read has none, and is told to
 * `failed`. The drafts of a design are not listed: `get_document_info` gives them with it.
 */
export async function designsIn(
  path: string,
  failed?: (folder: string, error: unknown) => void,
): Promise<string[]> {
  const entries = await fs.readdir(path, { withFileTypes: true }).catch((error: unknown) => {
    failed?.(path, error);
    return [];
  });
  const found = await Promise.all(
    entries.map(async (entry) => {
      const { name } = entry;
      if (name === RECOVERY_FOLDER) return [];
      if (entry.isDirectory()) return designsIn(join(path, name), failed);
      const design = entry.isFile() && name.endsWith(FILE_EXTENSION) && name !== FILE_EXTENSION;
      return design ? [join(path, name)] : [];
    }),
  );
  return found.flat();
}
