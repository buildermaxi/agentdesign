import { type ImageType, isImageType, readImageHeader } from "@opendesign/core";
import {
  type AddedImage,
  checkImage,
  type ImageFailure,
  imageFailure,
  sha256,
} from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { type AtomicWriteOps, errorMessage, writeFileAtomic } from "./atomic-write.ts";
import { isJson } from "./files.ts";

/** What the index knows of one image. */
export type LibraryEntry = {
  type: ImageType;
  /** Size in bytes. */
  bytes: number;
  width: number;
  height: number;
  /** When it was added, as an ISO 8601 date. */
  added: string;
};

/**
 * The image library on disk (#52): one file per image in `folder`,
 * named by the SHA-256 of its bytes, and `index.json`. The index is a cache of the folder: opening
 * the library checks it against the files and rebuilds what is missing or wrong, so a lost or
 * corrupt index is not a lost library.
 */
export type ImageLibrary = {
  readonly folder: string;
  /**
   * Keeps `bytes` once checked (`checkImage`, refused past `maxBytes`), written atomically. The
   * same bytes added again are stored once and keep their first date. Never throws.
   */
  add(bytes: Uint8Array, maxBytes?: number): Promise<AddedImage | ImageFailure>;
  /** The index entry of `hash`, or `undefined` when the library does not hold it. */
  get(hash: string): LibraryEntry | undefined;
  /**
   * The bytes of `hash`, checked against it: `null` when the library does not hold it, or its file
   * is missing or damaged (adding the image again repairs it). One that another process added since
   * this library was opened is found, and known from then on.
   */
  read(hash: string): Promise<Uint8Array | null>;
  /** Every image, by hash. */
  entries(): ReadonlyMap<string, LibraryEntry>;
  /**
   * Deletes the images `hashes` (files and index entries), after the adds in progress. Gives the
   * hashes it deleted, and a message per image it could not: those stay. Never throws.
   */
  remove(hashes: Iterable<string>): Promise<RemoveResult>;
  /**
   * Of `hashes`, those the library holds whose file is gone: deleted by another instance of the
   * app since (#235). They are forgotten, as the next start would. Never throws.
   */
  lost(hashes: Iterable<string>): Promise<string[]>;
  /** Waits for the images being added, and for the index writes, those they start included. */
  settled(): Promise<void>;
};

/** What `remove` did: the hashes deleted, and why the others could not be. */
export type RemoveResult = { removed: string[]; failed: { hash: string; message: string }[] };

export const INDEX_FILE = "index.json";
const INDEX_VERSION = 1;
const HASH = /^[0-9a-f]{64}$/;
/** The temporary files of `writeFileAtomic`, today's name and the one before #238. */
const TEMPORARY =
  /^\.(?:opendesign-[0-9a-f]+|(?:[0-9a-f]{64}|index\.json|usage\.json)\.[0-9a-f]+)\.tmp$/;
/** A temporary file this old is no write of another process still running. */
const ABANDONED_MS = 60 * 60_000;
/** The errors that mean nothing is at a path; any other leaves the image counted as there. */
const GONE: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

export type OpenImageLibraryOptions = {
  /** The file operations of the writes; tests replace some to inject failures. */
  ops?: AtomicWriteOps;
  /** Reports what went wrong without stopping anything: an index that cannot be written. */
  warn?: (message: string) => void;
};

/** The bytes of the image `hash` of the library at `folder`, `null` when they are not there whole. */
async function readImageFile(folder: string, hash: string): Promise<Uint8Array | null> {
  if (!HASH.test(hash)) return null;
  const bytes = await fs.readFile(join(folder, hash)).catch(() => null);
  return bytes === null || sha256(bytes) !== hash ? null : new Uint8Array(bytes);
}

/** The images of the library at `folder`, for a process that only reads them: another one keeps it. */
export const libraryFiles = (folder: string): Pick<ImageLibrary, "folder" | "read"> => ({
  folder,
  read: (hash) => readImageFile(folder, hash),
});

/**
 * Opens the library in `folder`, created if missing. Removes the temporary files of writes that
 * never finished, then makes the index match the image files: entries with no file are dropped,
 * files with no entry (or whose entry does not match them) are read again. A file whose name is not
 * the SHA-256 of its bytes, or that is no supported image, is left out.
 */
export async function openImageLibrary(
  folder: string,
  options: OpenImageLibraryOptions = {},
): Promise<ImageLibrary> {
  const warn = options.warn ?? ((message) => console.error(message));
  await fs.mkdir(folder, { recursive: true });
  const indexPath = join(folder, INDEX_FILE);
  const names = await fs.readdir(folder);

  await Promise.all(
    names
      .filter((name) => TEMPORARY.test(name))
      .map(async (name) => {
        // Another process may be adding an image now: the app and `agentdesign serve` share the library.
        const stats = await fs.stat(join(folder, name)).catch(() => null);
        if (stats === null || Date.now() - stats.mtimeMs < ABANDONED_MS) return;
        await fs.rm(join(folder, name), { force: true }).catch(() => undefined);
      }),
  );

  const indexed = await readIndex(indexPath);
  const entries = new Map<string, LibraryEntry>();
  let changed = indexed === null;
  for (const name of names.filter((file) => HASH.test(file)).toSorted()) {
    const path = join(folder, name);
    // oxlint-disable-next-line no-await-in-loop -- one file at a time: a rebuild reads whole images
    const stats = await fs.stat(path).catch(() => null);
    if (stats === null || !stats.isFile()) continue;
    const known = indexed?.get(name);
    if (known !== undefined && known.bytes === stats.size) {
      entries.set(name, known);
      continue;
    }
    changed = true;
    // oxlint-disable-next-line no-await-in-loop -- one file at a time: a rebuild reads whole images
    const entry = await readEntry(path, name, stats);
    if (entry !== null) entries.set(name, entry);
  }
  if (indexed !== null && indexed.size !== entries.size) changed = true;

  let indexWrites: Promise<void> = Promise.resolve();
  const writeIndex = () => {
    const text = serializeIndex(entries);
    indexWrites = indexWrites.then(async () => {
      const written = await writeFileAtomic(indexPath, text, options.ops);
      if (!written.ok) warn(`Could not write the image library's index: ${written.message}`);
    });
    return indexWrites;
  };
  if (changed) await writeIndex();

  /** The adds not finished yet: each may still write its image and the index. */
  const adding = new Set<Promise<unknown>>();
  /**
   * The end of the last removal asked. An add asked after it waits for it: run during the removal,
   * it could find its image still there, answer that it is held, and lose it a moment later. A
   * removal waits for the adds asked before it, never for later ones: neither waits for the other.
   */
  let removing: Promise<unknown> = Promise.resolve();
  const read = async (hash: string): Promise<Uint8Array | null> => {
    const bytes = await readImageFile(folder, hash);
    if (bytes === null || entries.has(hash)) return bytes;
    // Added by another process since this one started.
    const path = join(folder, hash);
    const stats = await fs.stat(path).catch(() => null);
    const entry = stats === null ? null : await readEntry(path, hash, stats);
    if (entry === null) return null;
    entries.set(hash, entry);
    return bytes;
  };

  const add = async (bytes: Uint8Array, maxBytes?: number): Promise<AddedImage | ImageFailure> => {
    const checked = checkImage(bytes, maxBytes);
    if (!checked.ok) return checked;
    const { hash, type, width, height } = checked;
    const added = (): AddedImage => ({
      ok: true,
      src: `asset://${hash}`,
      type,
      width,
      height,
      bytes: bytes.byteLength,
    });
    // Already held, unless its file was damaged since: then these bytes repair it.
    if ((await read(hash)) !== null) return added();
    const written = await writeFileAtomic(join(folder, hash), bytes, options.ops);
    if (!written.ok) {
      return imageFailure("storage-failed", `The image could not be saved: ${written.message}`);
    }
    // Another add of the same bytes may have finished meanwhile: its date stays.
    if (!entries.has(hash)) {
      entries.set(hash, {
        type,
        bytes: bytes.byteLength,
        width,
        height,
        added: new Date().toISOString(),
      });
      // The image is on disk: an index that fails to save is rebuilt at the next start.
      void writeIndex();
    }
    return added();
  };

  return {
    folder,
    add(bytes, maxBytes) {
      const adds = removing.then(() => add(bytes, maxBytes));
      adding.add(adds);
      void adds.then(() => adding.delete(adds));
      return adds;
    },
    get: (hash) => (HASH.test(hash) ? entries.get(hash) : undefined),
    read,
    entries: () => entries,
    remove(hashes) {
      // An add asked before may write the very image: it ends first, then the deletion wins.
      const removal = Promise.all([removing, ...adding]).then(() => remove(hashes));
      removing = removal.catch(() => undefined);
      return removal;
    },
    async lost(hashes) {
      const gone: string[] = [];
      await Promise.all(
        [...new Set(hashes)].map(async (hash) => {
          if (!HASH.test(hash) || !entries.has(hash)) return;
          const present = await fs.stat(join(folder, hash)).then(
            (stats) => stats.isFile(),
            (error: unknown) => !GONE.has(String((error as { code?: unknown }).code)),
          );
          if (present || !entries.has(hash)) return;
          entries.delete(hash);
          gone.push(hash);
        }),
      );
      if (gone.length > 0) await writeIndex();
      return gone.toSorted();
    },
    async settled() {
      // An add finishing may start an index write: wait until nothing new started meanwhile.
      for (;;) {
        const writes = indexWrites;
        const removals = removing;
        // oxlint-disable-next-line no-await-in-loop -- waits again only for what started meanwhile
        await Promise.all([...adding, writes, removals]);
        if (adding.size === 0 && writes === indexWrites && removals === removing) return;
      }
    },
  };

  async function remove(hashes: Iterable<string>): Promise<RemoveResult> {
    const result: RemoveResult = { removed: [], failed: [] };
    for (const hash of new Set(hashes)) {
      if (!HASH.test(hash) || !entries.has(hash)) continue;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one file after the other
        await fs.rm(join(folder, hash), { force: true });
        entries.delete(hash);
        result.removed.push(hash);
      } catch (error) {
        result.failed.push({ hash, message: errorMessage(error) });
      }
    }
    // The files are gone: an index that fails to save is rebuilt at the next start.
    if (result.removed.length > 0) await writeIndex();
    return result;
  }
}

/** What is at `path`: an index of agentdesign, another program's JSON, or neither. */
export async function indexKind(path: string): Promise<"ours" | "foreign" | "none"> {
  const text = await fs.readFile(path, "utf8").catch(() => "");
  if (!isJson(text)) return "none";
  const parsed: unknown = JSON.parse(text);
  const entries = await readIndex(path);
  const listed = isRecord(parsed) && isRecord(parsed.images) ? Object.keys(parsed.images) : [];
  return entries !== null && (entries.size > 0 || listed.length === 0) ? "ours" : "foreign";
}

/** The index's entries, or `null` when it is missing or unreadable: then it is rebuilt. */
async function readIndex(path: string): Promise<Map<string, LibraryEntry> | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== INDEX_VERSION || !isRecord(parsed.images)) {
    return null;
  }
  const entries = new Map<string, LibraryEntry>();
  for (const [hash, value] of Object.entries(parsed.images)) {
    const entry = readIndexEntry(value);
    // One bad entry is read again from its file, not trusted.
    if (HASH.test(hash) && entry !== null) entries.set(hash, entry);
  }
  return entries;
}

function isSize(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function readIndexEntry(value: unknown): LibraryEntry | null {
  if (!isRecord(value)) return null;
  const { type, bytes, width, height, added } = value;
  if (!isImageType(type) || !isSize(bytes) || !isSize(width) || !isSize(height)) return null;
  if (typeof added !== "string" || Number.isNaN(Date.parse(added))) return null;
  return { type, bytes, width, height, added };
}

/** Reads one image file into an entry, dated by its last change; `null` if it is no valid image. */
async function readEntry(
  path: string,
  hash: string,
  stats: { size: number; mtime: Date },
): Promise<LibraryEntry | null> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await fs.readFile(path));
  } catch (error) {
    console.error(`Could not read ${path}: ${errorMessage(error)}`);
    return null;
  }
  if (sha256(bytes) !== hash) return null;
  const header = readImageHeader(bytes);
  if (!header.ok) return null;
  return {
    type: header.type,
    bytes: stats.size,
    width: header.width,
    height: header.height,
    added: stats.mtime.toISOString(),
  };
}

function serializeIndex(entries: ReadonlyMap<string, LibraryEntry>): string {
  const images: Record<string, LibraryEntry> = {};
  for (const hash of [...entries.keys()].toSorted()) {
    images[hash] = entries.get(hash) as LibraryEntry;
  }
  return `${JSON.stringify({ version: INDEX_VERSION, images }, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
