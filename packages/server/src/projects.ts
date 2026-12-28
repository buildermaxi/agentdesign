import {
  checkProjectName,
  DESIGN_EXTENSION,
  getPages,
  openDocument,
  type ProjectEntry,
  projectName,
} from "@opendesign/core";
import { sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createFileAtomic, errorMessage, writeFileAtomic } from "./atomic-write.ts";
import { moveFile } from "./move-file.ts";
import { thumbnailArtboard } from "./thumbnail-page.ts";
import type { Thumbnails } from "./thumbnails.ts";

/**
 * What Home lists and does (#166). The projects are every `.opendesign` file
 * of the projects folder (not its subfolders) and every file the app knows: the record of who uses
 * which image (#52: each file opened, saved or created) and this record of when each was last
 * opened. No file is moved or copied to be listed. A known file that vanished is listed as
 * missing until the person removes it from the list (`forget`: the image record is left as it is,
 * so the Library screen still sees it). Its own record, `projects.json` in the app's data, holds the
 * projects folder when it was changed, the last opening of each file, the files found in the
 * projects folder (one deleted outside the app shows missing) and the files removed from the list.
 * Home acts only on files its latest listing showed present, regular files (a link to one too).
 */
export type Projects = {
  /** The projects folder: the one picked in the app, or the default. */
  folder(): string;
  /** Makes `path` the projects folder. */
  setFolder(path: string): Promise<void>;
  /** Creates the projects folder if it does not exist (before New creates a file there). */
  ensureFolder(): Promise<void>;
  /** The app opened the file at `path` (its real path): Home sorts by it. */
  opened(path: string): void;
  /**
   * Whether `path` is a file the latest listing showed present: Home acts on those only (a path
   * from the window is not trusted further).
   */
  listed(path: string): boolean;
  /**
   * Every project, in no particular order. With `thumbnails`, thumbnails not cached yet are asked
   * for in the background, and those of files no longer listed are removed.
   */
  list(options?: { thumbnails?: boolean }): Promise<ProjectEntry[]>;
  /** Renames the file at `path` to `name` plus `.opendesign`, never over another file. */
  rename(path: string, name: string): Promise<ProjectsOutcome>;
  /**
   * The file at `from` is at `to` now (its real paths): its last opening and the images it uses go
   * with it, and `from` is no longer listed.
   */
  moved(from: string, to: string): Promise<void>;
  /** Copies the file at `path` next to it, as "<name> copy", "<name> copy 2"…, never over a file. */
  duplicate(path: string): Promise<ProjectsOutcome>;
  /** Moves the files to the Trash; those that went leave the list. */
  trash(paths: readonly string[]): Promise<ProjectsOutcome>;
  /** Removes these missing files from the list; a file still there stays. */
  forget(paths: readonly string[]): Promise<ProjectsOutcome>;
  /** Resolves once the record's writes asked so far ended. */
  settled(): Promise<void>;
};

/** What a Home action did (`message`, shown in the window), and where a new file went. */
export type ProjectsOutcome = { ok: boolean; message: string; path?: string };

export type ProjectsOptions = {
  /** `projects.json`, in the app's data folder. */
  recordPath: string;
  /** The projects folder until another is picked: `~/Documents/agentdesign` in the app. */
  defaultFolder: string;
  /** The files the record of image use knows (#52). */
  knownFiles(): Iterable<string>;
  /** The cache of thumbnails; without it, no project has one. */
  thumbnails?: Thumbnails;
  /** Moves a file to the Trash (`shell.trashItem` in the app). */
  trashItem(path: string): Promise<void>;
  /**
   * A document open in a tab is saved at `path`, its file there or not: no other file is put there,
   * its next save would replace it.
   */
  isOpen?(path: string): Promise<boolean>;
  /** Makes a hard link (`fs.link` unless given: tests stand in a disk with none). */
  link?(existing: string, target: string): Promise<void>;
  /** A file was created or moved by Home with `text` on disk: recorded as using its images. */
  recordFile?(path: string, text: string): void;
  now?(): Date;
  warn?(message: string): void;
};

const RECORD_VERSION = 1;
/** A file larger than this is listed without a page count or a thumbnail: it is not read. */
export const MAX_LISTED_FILE_BYTES = 64 * 1024 * 1024;
/** How many files a listing reads at once. */
const LISTING_PARALLELISM = 16;
/** The most "copy N" names a duplicate tries. */
const MAX_COPIES = 1000;
const GONE: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

type ProjectsRecord = {
  folder: string | null;
  opened: Map<string, string>;
  forgotten: Set<string>;
  /** The files found in the projects folder: one deleted outside the app shows missing. */
  found: Set<string>;
};

/** What a file's bytes give, cached by its modification time and size. */
type FileInfo = { key: string; hash: string | null; pages: number | null; artboard: boolean };

export async function openProjects(options: ProjectsOptions): Promise<Projects> {
  const now = options.now ?? (() => new Date());
  const warn = options.warn ?? ((message: string) => console.error(message));
  const record = await readRecord(options.recordPath);
  const infos = new Map<string, FileInfo>();
  /** The files the latest listing showed present: the only ones Home acts on. */
  let present = new Set<string>();
  let writes: Promise<void> = Promise.resolve();

  function save(): Promise<void> {
    writes = writes.then(async () => {
      const written = await writeFileAtomic(options.recordPath, serializeRecord(record));
      if (!written.ok) warn(`Could not write the projects record: ${written.message}`);
    });
    return writes;
  }

  const folder = () => record.folder ?? options.defaultFolder;

  /**
   * The `.opendesign` files of the projects folder (a link counts if it leads to a file, never to a
   * folder), by their real paths, and the folder's real path.
   */
  async function scan(): Promise<{ real: string; files: string[] }> {
    const real = await fs.realpath(folder()).catch(() => folder());
    const entries = await fs.readdir(real, { withFileTypes: true }).catch(() => []);
    const designs = entries.filter(
      (entry) =>
        entry.name.endsWith(DESIGN_EXTENSION) &&
        entry.name !== DESIGN_EXTENSION &&
        // Temporary files of an atomic write, and hidden files.
        !entry.name.startsWith(".") &&
        (entry.isFile() || entry.isSymbolicLink()),
    );
    const files = await Promise.all(
      designs.map(async (entry) => {
        const path = join(real, entry.name);
        const stats = await fs.stat(path).catch(() => null);
        if (stats?.isFile() !== true) return null;
        // A file is where the folder lists it: only a link is resolved. Of a file with two names (a
        // hard link), Bun's `realpath`, which the tests run on, may give the other on macOS (#177).
        return entry.isSymbolicLink() ? fs.realpath(path).catch(() => path) : path;
      }),
    );
    return { real, files: files.filter((path) => path !== null) };
  }

  /** Whether Home may act on `path`: listed present, and a regular file now (a link to one too). */
  async function actionable(path: string): Promise<boolean> {
    if (!present.has(path)) return false;
    const stats = await fs.stat(path).catch(() => null);
    return stats?.isFile() === true;
  }

  /** The page count and content hash of the file at `path` as it is now (`stats`). */
  async function infoOf(path: string, size: number, mtimeMs: number): Promise<FileInfo> {
    const key = `${mtimeMs}:${size}`;
    const known = infos.get(path);
    if (known?.key === key) return known;
    let info: FileInfo = { key, hash: null, pages: null, artboard: false };
    if (size <= MAX_LISTED_FILE_BYTES) {
      try {
        const bytes = new Uint8Array(await fs.readFile(path));
        const opened = openDocument(new TextDecoder().decode(bytes));
        info = {
          key,
          hash: sha256(bytes),
          pages: opened.ok ? getPages(opened.document).length : null,
          artboard: opened.ok && thumbnailArtboard(opened.document) !== undefined,
        };
      } catch {
        // Unreadable now (permission, a file being replaced): listed without details.
      }
    }
    infos.set(path, info);
    return info;
  }

  async function entryOf(path: string): Promise<ProjectEntry | null> {
    const base = { path, name: projectName(path), opened: record.opened.get(path) ?? null };
    const unread = { modified: null, pages: null, empty: false, thumbnail: null };
    let stats: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stats = await fs.stat(path);
    } catch (error) {
      const gone = GONE.has(String((error as { code?: unknown }).code));
      if (gone && record.forgotten.has(path)) return null;
      // Any other failure (permission, I/O) leaves the file present, without details.
      return { ...base, ...unread, missing: gone };
    }
    // A folder (or anything else) where the file was: no design is there any more.
    if (!stats.isFile()) {
      if (record.forgotten.has(path)) return null;
      return { ...base, ...unread, missing: true };
    }
    const modified = stats.mtime.toISOString();
    const info = await infoOf(path, stats.size, stats.mtimeMs);
    const thumbnail =
      info.hash !== null && info.artboard && options.thumbnails?.has(info.hash) === true
        ? info.hash
        : null;
    const empty = info.pages !== null && !info.artboard;
    return { ...base, modified, pages: info.pages, missing: false, empty, thumbnail };
  }

  /** See `Projects.moved`. */
  async function moved(from: string, to: string): Promise<void> {
    const opened = record.opened.get(from);
    record.opened.delete(from);
    if (opened !== undefined) record.opened.set(to, opened);
    record.found.delete(from);
    record.forgotten.add(from);
    record.forgotten.delete(to);
    present.delete(from);
    present.add(to);
    infos.delete(from);
    await recordText(to);
    await save();
  }

  async function recordText(path: string): Promise<void> {
    if (options.recordFile === undefined) return;
    const text = await fs.readFile(path, "utf8").catch(() => null);
    if (text !== null) options.recordFile(path, text);
  }

  return {
    folder,
    async setFolder(path) {
      record.folder = path;
      await save();
    },
    async ensureFolder() {
      await fs.mkdir(folder(), { recursive: true }).catch(() => undefined);
    },
    opened(path) {
      record.opened.set(path, now().toISOString());
      record.forgotten.delete(path);
      void save();
    },
    listed: (path) => present.has(path),
    async list(listOptions = {}) {
      const thumbnails = listOptions.thumbnails ?? true;
      const scanned = await scan();
      // Found before in this folder, gone since: still listed, as missing.
      const found = [...record.found].filter((path) => dirname(path) === scanned.real);
      const paths = new Set([
        ...scanned.files,
        ...found,
        ...options.knownFiles(),
        ...record.opened.keys(),
      ]);
      const all = [...paths];
      const entries: (ProjectEntry | null)[] = [];
      for (let start = 0; start < all.length; start += LISTING_PARALLELISM) {
        // oxlint-disable-next-line no-await-in-loop -- bounded parallelism: a batch at a time
        const batch = await Promise.all(
          all.slice(start, start + LISTING_PARALLELISM).map((path) => entryOf(path)),
        );
        entries.push(...batch);
      }
      const listed = entries.filter((entry): entry is ProjectEntry => entry !== null);
      present = new Set(listed.filter((entry) => !entry.missing).map((entry) => entry.path));
      // Forgotten files no record names any more are dropped from the record.
      for (const path of record.forgotten) if (!paths.has(path)) record.forgotten.delete(path);
      // The files of this folder, and none of another: a folder left is no longer listed.
      const foundNow = new Set([...scanned.files, ...found]);
      if (!sameSet(foundNow, record.found)) {
        record.found = foundNow;
        void save();
      }
      // Only a listing that read every file present knows which thumbnails are stale.
      const complete = listed.every(
        (entry) => entry.missing || (infos.get(entry.path)?.hash ?? null) !== null,
      );
      if (thumbnails && options.thumbnails !== undefined) {
        // The newest first, as Home sorts them by default: the cards in sight get theirs first.
        const wanted = listed
          .filter((entry) => !entry.missing && entry.thumbnail === null)
          .flatMap((entry) => {
            const info = infos.get(entry.path);
            return info?.hash !== null && info?.artboard === true
              ? [{ entry, hash: info.hash }]
              : [];
          })
          .toSorted(
            (a, b) =>
              newest(a.entry.opened, b.entry.opened) || newest(a.entry.modified, b.entry.modified),
          );
        options.thumbnails.want(wanted.map(({ entry, hash }) => [hash, entry.path] as const));
      }
      if (thumbnails && complete && options.thumbnails !== undefined) {
        const keep = new Set<string>();
        for (const entry of listed) {
          const hash = entry.missing ? null : (infos.get(entry.path)?.hash ?? null);
          if (hash !== null) keep.add(hash);
        }
        void options.thumbnails.prune(keep);
      }
      return listed;
    },

    async rename(path, name) {
      const refused = checkProjectName(name);
      if (refused !== undefined) return { ok: false, message: `Could not rename: ${refused}` };
      const from = basename(path);
      if (!(await actionable(path))) return notListed("rename", from);
      const target = join(dirname(path), `${name}${DESIGN_EXTENSION}`);
      if (target === path) return { ok: true, message: "", path };
      const to = basename(target);
      if ((await options.isOpen?.(target)) === true) {
        return { ok: false, message: `Could not rename ${from}: ${to} is open in a tab.` };
      }
      const done = await moveFile(path, target, options.link && { link: options.link });
      if (!done.ok) {
        const why = done.reason === "taken" ? `${to} already exists.` : done.message;
        return { ok: false, message: `Could not rename ${from}: ${why}` };
      }
      await moved(path, target);
      return { ok: true, message: `Renamed ${from} to ${to}.`, path: target };
    },

    moved,

    async duplicate(path) {
      const from = basename(path);
      if (!(await actionable(path))) return notListed("duplicate", from);
      let text: string;
      try {
        text = await fs.readFile(path, "utf8");
      } catch (error) {
        return { ok: false, message: `Could not duplicate ${from}: ${errorMessage(error)}` };
      }
      const name = projectName(path);
      for (let copy = 1; copy <= MAX_COPIES; copy++) {
        const target = join(
          dirname(path),
          `${name} copy${copy === 1 ? "" : ` ${copy}`}${DESIGN_EXTENSION}`,
        );
        // oxlint-disable-next-line no-await-in-loop -- each name is tried once the previous is taken
        if ((await options.isOpen?.(target)) === true) continue;
        // oxlint-disable-next-line no-await-in-loop -- each name is tried once the previous is taken
        const created = await createFileAtomic(target, text);
        if (created.ok) {
          record.forgotten.delete(target);
          present.add(target);
          // oxlint-disable-next-line no-await-in-loop -- once, after the copy was created
          await recordText(target);
          // oxlint-disable-next-line no-await-in-loop -- once, after the copy was created
          await save();
          return { ok: true, message: `Duplicated ${from} as ${basename(target)}.`, path: target };
        }
        if (!created.exists) {
          return { ok: false, message: `Could not duplicate ${from}: ${created.message}` };
        }
      }
      return { ok: false, message: `Could not duplicate ${from}: every copy name is taken.` };
    },

    async trash(paths) {
      const failed: string[] = [];
      let trashed = 0;
      for (const path of paths) {
        // oxlint-disable-next-line no-await-in-loop -- one at a time, as the system's Trash does
        if (!(await actionable(path))) {
          failed.push(`${basename(path)} (not a design Home lists)`);
          continue;
        }
        try {
          // oxlint-disable-next-line no-await-in-loop -- one at a time, as the system's Trash does
          await options.trashItem(path);
          trashed++;
          record.opened.delete(path);
          record.found.delete(path);
          record.forgotten.add(path);
          present.delete(path);
          infos.delete(path);
        } catch (error) {
          failed.push(`${basename(path)} (${errorMessage(error)})`);
        }
      }
      await save();
      const parts = trashed > 0 ? [`Moved ${count(trashed)} to the Trash.`] : [];
      if (failed.length > 0) parts.push(`Could not move ${failed.join(", ")} to the Trash.`);
      return { ok: failed.length === 0, message: parts.join(" ") };
    },

    async forget(paths) {
      let removed = 0;
      for (const path of paths) {
        // oxlint-disable-next-line no-await-in-loop -- a few paths, each checked as it is now
        const gone = await fs.stat(path).then(
          // A folder where the file was is no design either.
          (stats) => !stats.isFile(),
          (error: unknown) => GONE.has(String((error as { code?: unknown }).code)),
        );
        if (!gone) continue;
        record.opened.delete(path);
        record.found.delete(path);
        record.forgotten.add(path);
        removed++;
      }
      await save();
      const kept = paths.length - removed;
      return {
        ok: true,
        message:
          `Removed ${count(removed)} from the list.` +
          (kept > 0
            ? ` ${count(kept)} kept: ${kept === 1 ? "it is" : "they are"} there again.`
            : ""),
      };
    },
    settled: () => writes,
  };
}

function notListed(action: string, name: string): ProjectsOutcome {
  return { ok: false, message: `Could not ${action} ${name}: it is not a design Home lists.` };
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

/** Newest first, `null` last. */
function newest(a: string | null, b: string | null): number {
  return a === b ? 0 : a === null ? 1 : b === null ? -1 : Date.parse(b) - Date.parse(a);
}

function count(files: number): string {
  return `${files} file${files === 1 ? "" : "s"}`;
}

async function readRecord(path: string): Promise<ProjectsRecord> {
  const empty: ProjectsRecord = {
    folder: null,
    opened: new Map(),
    forgotten: new Set(),
    found: new Set(),
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path, "utf8"));
  } catch {
    // Missing or unreadable: a new record. Nothing in it is needed to keep any file safe.
    return empty;
  }
  if (typeof parsed !== "object" || parsed === null) return empty;
  const { version, folder, opened, forgotten, found } = parsed as { [key: string]: unknown };
  if (version !== RECORD_VERSION) return empty;
  if (typeof folder === "string" && folder !== "") empty.folder = folder;
  if (typeof opened === "object" && opened !== null && !Array.isArray(opened)) {
    for (const [file, time] of Object.entries(opened)) {
      if (typeof time === "string" && !Number.isNaN(Date.parse(time))) empty.opened.set(file, time);
    }
  }
  if (Array.isArray(forgotten)) {
    for (const file of forgotten) if (typeof file === "string") empty.forgotten.add(file);
  }
  if (Array.isArray(found)) {
    for (const file of found) if (typeof file === "string") empty.found.add(file);
  }
  return empty;
}

function serializeRecord(record: ProjectsRecord): string {
  const opened: { [path: string]: string } = {};
  for (const path of [...record.opened.keys()].toSorted()) {
    opened[path] = record.opened.get(path) as string;
  }
  return `${JSON.stringify(
    {
      version: RECORD_VERSION,
      folder: record.folder,
      opened,
      forgotten: [...record.forgotten].toSorted(),
      found: [...record.found].toSorted(),
    },
    null,
    2,
  )}\n`;
}
