import {
  assetHash,
  type Document,
  listAssetReferences,
  openDocument,
  type OpenDocumentResult,
} from "@opendesign/core";
import * as fs from "node:fs/promises";
import {
  type AtomicWriteOps,
  createFileAtomic,
  errorMessage,
  type WriteResult,
  writeFileAtomic,
} from "./atomic-write.ts";
import { isJson, type ReadResult } from "./files.ts";
import { betweenSaves, withLock } from "./file-lock.ts";
import type { HowToWrite } from "./save-design.ts";

/**
 * Which images each known `.opendesign` file uses (#52), for the
 * cleanup of #71. Recorded from the text that is on disk: when a file is read, and after each write
 * that succeeded. Unlike the library's index, it cannot be rebuilt from the image files: a record
 * that is lost or unreadable says so (`known: false`) instead of reading as empty, and stays so.
 */
export type AssetUsage = {
  /**
   * `text` is on disk at `path` now: read from it, or written to it. `opened`: the same, for a caller
   * that has parsed it.
   */
  record(path: string, text: string, opened?: OpenDocumentResult): Promise<void>;
  /**
   * Writes the design `text` at `path` with `write`, then records it if that succeeded (#235).
   * The images it references that the record on disk does not give `path` yet are first added to
   * `path`'s entry there, under the lock: no cleanup of any instance deletes them between the
   * write and its record, nor after it while the record fails to follow. After a write that
   * fails, the entry says again what the file on disk references. Refused without writing when
   * they cannot be added: the lock or the record cannot be had. An image the library held and
   * lost since (`lost`, deleted by another instance) cannot be kept: the design is written all the
   * same, with that image missing, and `onLost` says so. `read` reads the file as `write`
   * writes it (the disk unless given).
   */
  writeDesign<R extends WriteResult>(
    path: string,
    text: string,
    write: () => Promise<R>,
    read?: () => Promise<ReadResult>,
  ): Promise<R | Refused>;
  /**
   * Every image in use: the hashes each known file references, plus those of `unsaved`, the open
   * document's text not on disk yet. `known: false` when the record was lost: then nothing may be
   * treated as unused.
   */
  inUse(unsaved: string | null): UsageReading;
  /** What each known file references, by path. */
  files(): ReadonlyMap<string, readonly string[]>;
  /**
   * Merges the record on disk into this one, without writing: the latest files of other instances
   * count, and a record lost since the start reads as lost (#71's report).
   */
  refresh(): Promise<void>;
  /**
   * Runs `body` while holding the record's lock, the record first merged with the one on disk so
   * that the latest files of other instances count (#71's cleanup). `body` may forget files (they
   * vanished) and mark the record complete (the library was emptied: nothing is left to lose);
   * the record is written before the lock is released. A file recorded again while `body` runs is
   * never forgotten: it exists. Fails without running `body` when the lock cannot be taken.
   */
  exclusive<T>(
    body: (state: UsageState) => Promise<ExclusiveOutcome<T>>,
  ): Promise<ExclusiveResult<T>>;
  /**
   * Writes again what an earlier write failed to put on disk; before the app quits. If that fails
   * too, removes the record, which then reads as lost.
   */
  flush(): Promise<void>;
  /** Waits for the writes of the record started so far. */
  settled(): Promise<void>;
};

/** A design write refused before anything was written: never a taken path. */
export type Refused = { ok: false; exists: false; message: string };

export type UsageReading = { known: boolean; hashes: ReadonlySet<string> };

/** The record as `exclusive` gives it: complete or lost, and each known file's images. */
export type UsageState = { known: boolean; files: ReadonlyMap<string, readonly string[]> };
export type ExclusiveOutcome<T> = { value: T; forget?: readonly string[]; markComplete?: boolean };
export type ExclusiveResult<T> =
  | { ok: true; value: T; written: WriteResult }
  | { ok: false; message: string };

export const USAGE_FILE = "usage.json";
const USAGE_VERSION = 1;

export type OpenAssetUsageOptions = {
  /**
   * True when the library holds no image: a missing record is then a new one, not a lost one.
   * Only a library with images can lose what used them.
   */
  libraryEmpty: boolean;
  /**
   * Of `hashes`, those the library held whose file is gone since: deleted by another instance of
   * the app. The library forgets them. None unless given.
   */
  lost?(hashes: readonly string[]): Promise<readonly string[]>;
  /**
   * A design was written at `path` with images `lost` gave: `message` says so, for the window, where
   * they were deleted by another instance.
   */
  onLost?(path: string, message: string, lost: readonly string[]): void;
  ops?: AtomicWriteOps;
  warn?: (message: string) => void;
};

/** Opens the record at `path`; see `AssetUsage`. Never throws. */
export async function openAssetUsage(
  path: string,
  options: OpenAssetUsageOptions,
): Promise<AssetUsage> {
  const warn = options.warn ?? ((message) => console.error(message));
  /** Every known file: as on disk at the last write, with this instance's changes since. */
  const files = new Map<string, string[]>();
  /**
   * The files this instance recorded and not written yet. Only those win over the record on disk:
   * another instance of the app may have recorded any other file since, including one recorded here
   * before.
   */
  const pending = new Set<string>();
  /**
   * Files this instance forgot and has not written yet: a merge with the record on disk does not
   * bring them back. Recording one again remembers it.
   */
  const forgotten = new Set<string>();
  /** When each file was last recorded, counted in records: `exclusive` never forgets a newer one. */
  let clock = 0;
  const recordedAt = new Map<string, number>();
  const found = await readRecord(path);
  // Missing: lost, unless there was nothing to lose. Unreadable: lost.
  let complete =
    found === "missing" ? options.libraryEmpty : found !== "unreadable" && found.complete;
  if (typeof found === "object") for (const [file, hashes] of found.files) files.set(file, hashes);
  /** True while the last write failed: the next record or flush writes again. */
  let failed = false;

  let writes: Promise<void> = Promise.resolve();
  const mergeFiles = (onDisk: readonly [string, string[]][]) => {
    for (const [file, hashes] of onDisk)
      if (!pending.has(file) && !forgotten.has(file)) files.set(file, hashes);
  };
  /** Merges the record on disk into this one, and gives it (`null` when it cannot be read). */
  const mergeDisk = async (): Promise<RecordFile | null> => {
    const current = await readRecord(path);
    if (typeof current === "object") {
      complete &&= current.complete;
      mergeFiles(current.files);
      return current;
    }
    complete = false;
    return null;
  };
  /**
   * Writes this record as it is, the lock held: what was pending is on disk once it succeeded,
   * unless recorded again meanwhile.
   */
  const persist = async (): Promise<WriteResult> => {
    const writing = new Map([...pending].map((file) => [file, files.get(file)]));
    const result = await writeFileAtomic(path, serializeRecord(complete, files), options.ops);
    if (result.ok) {
      for (const [file, hashes] of writing) if (files.get(file) === hashes) pending.delete(file);
      forgotten.clear();
    }
    failed = !result.ok;
    if (!result.ok) warn(`Could not write the image usage record: ${result.message}`);
    return result;
  };
  /**
   * Writes the record, merged with the one on disk, while holding the lock that other instances of
   * the app take for theirs. A record that went missing or unreadable meanwhile was lost.
   */
  const write = (merge: boolean) => {
    writes = writes.then(async () => {
      let tried = false;
      const written = await withLock(path, async () => {
        if (merge) await mergeDisk();
        tried = true;
        return persist();
      });
      // The lock was not had: nothing was written. A write that failed said so itself.
      if (!tried && !written.ok) {
        failed = true;
        warn(`Could not write the image usage record: ${written.message}`);
      }
    });
    return writes;
  };
  // A record found lost is written as such, so it stays lost once more files are recorded.
  if (found === "missing" || !complete) await write(false);

  /** Records that `hashes` are on disk at `file` now; see `record`. */
  const recordHashes = async (file: string, hashes: string[]) => {
    // Recorded now, written or not: a cleanup running meanwhile never forgets the file.
    recordedAt.set(file, ++clock);
    const previous = files.get(file);
    const unchanged = previous !== undefined && previous.join() === hashes.join();
    // Unchanged and on disk: nothing to write, unless another instance recorded it since.
    if (unchanged && !failed && !pending.has(file) && !(await changedOnDisk(path, file, hashes)))
      return;
    files.set(file, hashes);
    pending.add(file);
    forgotten.delete(file);
    await write(true);
  };

  /** What `reserve` added to a file's entry, to take back if the design is not written. */
  type Reservation = {
    file: string;
    entry: string[];
    /** The entry before, put back when the file cannot be found: its drive may be unplugged. */
    before: string[] | undefined;
    read: () => Promise<ReadResult>;
  };
  type Reserved =
    | { ok: true; reservation: Reservation | null; lost: readonly string[] }
    | { ok: false; message: string };
  /**
   * Makes the record on disk give `file` every one of `hashes`, under the lock (see
   * `writeDesign`): `reservation` is `null` when it did already, a message tells why it could not.
   * `lost` are those the library held and lost since.
   */
  const reserve = async (
    file: string,
    hashes: readonly string[],
    read: () => Promise<ReadResult>,
  ): Promise<Reserved> => {
    const lacks = (entry: readonly string[] | undefined) =>
      hashes.filter((hash) => !(entry ?? []).includes(hash));
    if (hashes.length === 0) return { ok: true, reservation: null, lost: [] };
    // On disk, and in what this instance's next write puts there: no lock needed, a cleanup
    // counts them as used, now and after that write.
    if (lacks(files.get(file)).length === 0) {
      const first = await readRecord(path);
      if (lacks(entryOf(first, file)).length === 0 && lacks(files.get(file)).length === 0) {
        return { ok: true, reservation: null, lost: [] };
      }
    }
    let outcome: Reserved = {
      ok: false,
      message: unrecorded("the image usage record could not be read"),
    };
    const run = writes.then(async () => {
      const locked = await withLock(path, async () => {
        // This instance's writes queued before are on disk, or still pending here: what is here
        // now is what the record will say.
        const onDisk = entryOf(await mergeDisk(), file);
        const before = files.get(file);
        const need = lacks(before);
        if (need.length === 0 && (!pending.has(file) || lacks(onDisk).length === 0)) {
          outcome = { ok: true, reservation: null, lost: [] };
          return { ok: true };
        }
        // Checked under the lock: no cleanup deletes one between this check and the write.
        const lost = need.length === 0 ? [] : ((await options.lost?.(need)) ?? []);
        const wasPending = pending.has(file);
        const wasForgotten = forgotten.has(file);
        const entry = [...(before ?? []), ...need];
        recordedAt.set(file, ++clock);
        files.set(file, entry);
        pending.add(file);
        forgotten.delete(file);
        const written = await persist();
        if (written.ok) {
          outcome = {
            ok: true,
            reservation: need.length === 0 ? null : { file, entry, before, read },
            lost,
          };
        } else {
          // Not on disk: this record is put back as it was, unless recorded again meanwhile.
          if (files.get(file) === entry) {
            if (before === undefined) files.delete(file);
            else files.set(file, before);
            if (!wasPending) pending.delete(file);
            if (wasForgotten) forgotten.add(file);
          }
          outcome = { ok: false, message: unrecorded(written.message) };
        }
        return written;
      });
      if (!locked.ok && !outcome.ok) outcome = { ok: false, message: unrecorded(locked.message) };
    });
    writes = run.catch(() => undefined);
    await run.catch((error: unknown) => {
      outcome = { ok: false, message: unrecorded(errorMessage(error)) };
    });
    return outcome;
  };
  /**
   * After a design write that failed: `file`'s entry is made to say what the file on disk
   * references, read under the lock, unless it changed since the reservation (recorded here, or by
   * another instance). The reservation is not simply taken back: another instance may have written
   * the same images at the same path meanwhile.
   */
  const release = ({ file, entry, before, read }: Reservation) => {
    writes = writes.then(async () => {
      const written = await withLock(path, async () => {
        await mergeDisk();
        if (files.get(file)?.join() !== entry.join()) return { ok: true };
        const onDisk = await readDesign(file, read);
        // Unreadable: the reservation stays, the images used.
        if (onDisk === "unreadable") return { ok: true };
        if (onDisk === "missing" && before === undefined) {
          files.delete(file);
          pending.delete(file);
        } else if (onDisk === "missing") {
          // Known before, missing now: forgotten only when a cleanup listing it is confirmed.
          files.set(file, before as string[]);
          pending.add(file);
        } else {
          files.set(file, onDisk);
          pending.add(file);
        }
        return persist();
      });
      if (!written.ok) warn(`Could not write the image usage record: ${written.message}`);
    });
  };

  return {
    async record(file, fileText, opened = openDocument(fileText)) {
      // Text that is no document uses no image the app could show: nothing to record.
      if (!opened.ok) return;
      await recordHashes(file, referencedHashes(opened.document));
    },
    async writeDesign(file, fileText, writeFile, read) {
      const opened = openDocument(fileText);
      // Text that is no document uses no image the app could show: nothing to record.
      if (!opened.ok) return writeFile();
      const hashes = referencedHashes(opened.document);
      const reserved = await reserve(file, hashes, read ?? (() => readFileText(file)));
      if (!reserved.ok) return { ok: false, exists: false, message: reserved.message };
      const written = await writeFile();
      if (written.ok) {
        void recordHashes(file, hashes);
        // Gone already: the design is saved all the same, and says so (#235).
        if (reserved.lost.length > 0) {
          options.onLost?.(file, lostMessage(reserved.lost), reserved.lost);
        }
      } else if (reserved.reservation !== null) release(reserved.reservation);
      return written;
    },
    exclusive<T>(body: (state: UsageState) => Promise<ExclusiveOutcome<T>>) {
      let outcome: ExclusiveResult<T> | undefined;
      const run = writes.then(async () => {
        const locked = await withLock(path, async () => {
          await mergeDisk();
          const started = clock;
          const ran = await body({ known: complete, files: new Map(files) });
          for (const file of ran.forget ?? []) {
            if ((recordedAt.get(file) ?? 0) > started) continue;
            files.delete(file);
            pending.delete(file);
            forgotten.add(file);
          }
          if (ran.markComplete === true) complete = true;
          const written = await persist();
          outcome = { ok: true, value: ran.value, written };
          return { ok: true };
        });
        if (!locked.ok && outcome === undefined) outcome = { ok: false, message: locked.message };
      });
      writes = run.catch(() => undefined);
      return run.then(
        () => outcome ?? { ok: false, message: "The image usage record could not be read." },
        (error: unknown) => ({ ok: false, message: errorMessage(error) }) as ExclusiveResult<T>,
      );
    },
    async flush() {
      await writes;
      if (!failed && pending.size === 0) return;
      await write(true);
      if (!failed) return;
      // The record on disk misses what this instance knows, yet may say it is complete: removed,
      // it reads as lost at the next start instead.
      const removed = await withLock(path, () =>
        fs.rm(path, { force: true }).then(
          (): WriteResult => ({ ok: true }),
          (error: unknown): WriteResult => ({ ok: false, message: errorMessage(error) }),
        ),
      );
      if (!removed.ok) warn(`Could not remove the stale image usage record: ${removed.message}`);
    },
    inUse(unsaved) {
      const hashes = new Set<string>();
      for (const used of files.values()) for (const hash of used) hashes.add(hash);
      if (unsaved !== null) {
        const opened = openDocument(unsaved);
        if (opened.ok) for (const hash of referencedHashes(opened.document)) hashes.add(hash);
      }
      return { known: complete, hashes };
    },
    files: () => files,
    refresh() {
      // In line with the writes, so that none runs while the record merges.
      writes = writes.then(async () => {
        await mergeDisk();
      });
      return writes;
    },
    settled: () => writes,
  };
}

/** The hashes of the library images `document` references. */
function referencedHashes(document: Document): string[] {
  return listAssetReferences(document).map((src) => assetHash(src) as string);
}

function unrecorded(message: string): string {
  return `the images it uses could not be recorded first (${message})`;
}

function lostMessage(lost: readonly string[]): string {
  const which = lost.length === 1 ? "An image it uses was" : `${lost.length} images it uses were`;
  return (
    `${which} deleted from the image library by another instance of the app just before it was ` +
    `saved (${lost.map((hash) => hash.slice(0, 12)).join(", ")}): the design shows ` +
    `${lost.length === 1 ? "it" : "them"} as missing. Adding the same image again restores it.`
  );
}

async function readFileText(file: string): Promise<ReadResult> {
  try {
    return { ok: true, text: await fs.readFile(file, "utf8") };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

/**
 * The images the design at `file` references, read with `read`, or why they cannot be known:
 * `missing` when nothing is at `file`.
 */
async function readDesign(
  file: string,
  read: () => Promise<ReadResult>,
): Promise<string[] | "missing" | "unreadable"> {
  const done = await read();
  if (done.ok) {
    const opened = openDocument(done.text);
    return opened.ok ? referencedHashes(opened.document) : [];
  }
  const gone = await fs.stat(file).then(
    () => false,
    (error: unknown) => {
      const code = (error as { code?: unknown }).code;
      return code === "ENOENT" || code === "ENOTDIR";
    },
  );
  return gone ? "missing" : "unreadable";
}

/** What `record` gives `file`, if it can be read and knows it. */
function entryOf(
  record: RecordFile | "missing" | "unreadable" | null,
  file: string,
): readonly string[] | undefined {
  return typeof record === "object" && record !== null
    ? record.files.find(([known]) => known === file)?.[1]
    : undefined;
}

/** True when the record on disk does not hold `hashes` for `file`, or cannot be read. */
async function changedOnDisk(path: string, file: string, hashes: string[]): Promise<boolean> {
  const current = await readRecord(path);
  if (typeof current !== "object") return true;
  const onDisk = current.files.find(([known]) => known === file)?.[1];
  return onDisk === undefined || onDisk.join() !== hashes.join();
}

type RecordFile = { complete: boolean; files: [string, string[]][] };

/** The record at `path`, or why it cannot be read. */
async function readRecord(path: string): Promise<RecordFile | "missing" | "unreadable"> {
  let text: string;
  try {
    text = await fs.readFile(path, "utf8");
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT" ? "missing" : "unreadable";
  }
  return parseRecord(text) ?? "unreadable";
}

function parseRecord(text: string): RecordFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { version, complete, files } = parsed as Record<string, unknown>;
  if (version !== USAGE_VERSION || typeof complete !== "boolean") return null;
  if (typeof files !== "object" || files === null || Array.isArray(files)) return null;
  const entries: [string, string[]][] = [];
  for (const [file, hashes] of Object.entries(files)) {
    const valid =
      Array.isArray(hashes) &&
      hashes.every((hash) => typeof hash === "string" && assetHash(`asset://${hash}`) === hash);
    if (!valid) return null;
    entries.push([file, hashes as string[]]);
  }
  return { complete, files: entries };
}

/** What is at `path`: a record of agentdesign, another program's JSON, or neither. */
export async function recordKind(path: string): Promise<"ours" | "foreign" | "none"> {
  const text = await fs.readFile(path, "utf8").catch(() => "");
  if (parseRecord(text) !== null) return "ours";
  return isJson(text) ? "foreign" : "none";
}

function serializeRecord(complete: boolean, files: ReadonlyMap<string, readonly string[]>): string {
  const sorted: Record<string, readonly string[]> = {};
  for (const file of [...files.keys()].toSorted()) sorted[file] = files.get(file) ?? [];
  return `${JSON.stringify({ version: USAGE_VERSION, complete, files: sorted }, null, 2)}\n`;
}

/** The file access of the document controller. */
export type FileAccess = {
  readFile(path: string): Promise<ReadResult>;
  writeFile(path: string, text: string, how?: HowToWrite): Promise<WriteResult>;
};

/** Writes a design's file: the one there replaced, or a new one never over another. */
export async function writeDesignFile(
  path: string,
  text: string,
  { create = false, guard }: HowToWrite = {},
  ops?: AtomicWriteOps,
): Promise<WriteResult> {
  return create ? createFileAtomic(path, text) : writeFileAtomic(path, text, ops, guard);
}

/**
 * `access`, with every text that reaches the disk recorded in `usage`: a file read, and a write
 * that succeeded. A file is read and recorded between two saves of other processes, never during
 * one (`betweenSaves`). A write that failed records nothing, so the file's previous images still count
 * as used; the text not written yet is the open document's, counted by `inUse`.
 */
export function recordingAccess(access: FileAccess, usage: AssetUsage): FileAccess {
  return {
    async readFile(path) {
      const done = await betweenSaves(path, async () => {
        const read = await access.readFile(path);
        if (read.ok) await usage.record(path, read.text);
        return read;
      });
      return done.ok ? done.value : done;
    },
    writeFile: (path, text, how) =>
      usage.writeDesign(
        path,
        text,
        () => access.writeFile(path, text, how),
        () => access.readFile(path),
      ),
  };
}
