import { assetHash, type LibraryReport, listAssetReferences, openDocument } from "@opendesign/core";
import * as fs from "node:fs/promises";
import type { AssetUsage } from "./asset-usage.ts";
import type { ImageLibrary } from "./image-library.ts";

/**
 * The Library screen's reads and cleanups (#71, #52). An image is
 * unused only when no known file that still exists references it, no open document (saved or not)
 * does, and no transaction an agent has open does. With the record of who uses what
 * lost, nothing is unused and "Delete unused" is refused. "Empty all" deletes what it was told.
 */
export type LibraryCleanup = {
  /** What the screen shows now. */
  report(): Promise<LibraryReport>;
  /**
   * Deletes the confirmed `hashes` that are still unused, and forgets the confirmed `forget`
   * files that are still vanished, under the record's lock. A file that vanished but is not in
   * `forget` was not confirmed: its images stay used. Refused when the record is lost.
   */
  deleteUnused(hashes: readonly string[], forget: readonly string[]): Promise<CleanupResult>;
  /** Deletes the confirmed `hashes` still in the library, used or not. */
  empty(hashes: readonly string[]): Promise<CleanupResult>;
};

export type CleanupResult = { report: LibraryReport; message: string };

/** What the window holds that the record does not: the open documents and agents' transactions. */
export type WindowUse = {
  /**
   * The open documents: the file of each and its latest text (the last one saved, or written in
   * vain), `null` when it cannot be read. Its images count even when another instance saved the
   * same file without them since.
   */
  documents: readonly { path: string; text: string | null }[];
  /** The `asset://` references of the transactions agents have open. */
  staged: readonly string[];
};

export type LibraryCleanupOptions = {
  library: ImageLibrary;
  usage: AssetUsage;
  /**
   * The window's use, once the changes it made so far reached the main process (and the disk if
   * they can): called before each report and inside each cleanup. Inside a cleanup, `held` is
   * true: `hold` saved the documents already, and a save now would wait for the record's lock the
   * cleanup holds (#235), so it only reads.
   */
  window(held?: boolean): Promise<WindowUse>;
  /**
   * Runs a cleanup while the window can save nothing, so that no save lands between the check and
   * the deletion; runs it as it is unless given (tests).
   */
  hold?<T>(body: () => Promise<T>): Promise<T>;
  /** Whether the file at `path` vanished; `fs.stat` unless given (tests). */
  vanished?(path: string): Promise<boolean>;
};

const GONE: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);

/**
 * True when nothing is at `path` any more. Any other failure (no permission, an I/O error, a drive
 * that answers slowly) leaves the file counted as present: its images stay used.
 */
export async function fileVanished(path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return false;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && GONE.has(code);
  }
}

export function createLibraryCleanup(options: LibraryCleanupOptions): LibraryCleanup {
  const { library, usage } = options;
  const vanished = options.vanished ?? fileVanished;
  const hold = options.hold ?? (<T>(body: () => Promise<T>) => body());

  /**
   * The report for `files`. With `confirmed`, a vanished file frees its images only when it is
   * one of them: the others were not on the list the user confirmed.
   */
  async function compute(
    known: boolean,
    files: ReadonlyMap<string, readonly string[]>,
    confirmed?: ReadonlySet<string>,
  ): Promise<LibraryReport> {
    // Only a cleanup confirms: then the window is held.
    const window = await options.window(confirmed !== undefined);
    const open = new Set(window.documents.map((document) => document.path));
    const paths = [...files.keys()].toSorted();
    const gone = new Set<string>();
    await Promise.all(
      paths.map(async (path) => {
        // An open document's file is written again at its next save: never vanished.
        if (!open.has(path) && (await vanished(path))) gone.add(path);
      }),
    );
    const usedBy = new Map<string, string[]>();
    const used = new Set<string>();
    for (const path of paths) {
      for (const hash of files.get(path) ?? []) {
        const users = usedBy.get(hash) ?? [];
        users.push(path);
        usedBy.set(hash, users);
        if (!gone.has(path) || (confirmed !== undefined && !confirmed.has(path))) used.add(hash);
      }
    }
    const inWindow = new Set<string>();
    const references = [...window.staged];
    for (const { text } of window.documents) {
      const opened = text === null ? undefined : openDocument(text);
      if (opened?.ok === true) references.push(...listAssetReferences(opened.document));
    }
    for (const src of references) {
      const hash = assetHash(src);
      if (hash !== undefined) inWindow.add(hash);
    }
    for (const path of open) for (const hash of files.get(path) ?? []) inWindow.add(hash);

    const images = [...library.entries()]
      .map(([hash, entry]) => ({
        hash,
        type: entry.type,
        bytes: entry.bytes,
        width: entry.width,
        height: entry.height,
        added: entry.added,
        usedBy: usedBy.get(hash) ?? [],
        inWindow: inWindow.has(hash),
      }))
      // The newest first, then by hash: the same library always lists the same way.
      .toSorted((a, b) => b.added.localeCompare(a.added) || a.hash.localeCompare(b.hash));
    const unused = known
      ? images
          .filter((image) => !used.has(image.hash) && !image.inWindow)
          .map((image) => image.hash)
      : [];
    return {
      known,
      images,
      files: paths.map((path) => ({ path, vanished: gone.has(path) })),
      unused,
    };
  }

  /** The report with every instance's latest files, and the record lost if it was since. */
  const current = async () => {
    await usage.refresh();
    return compute(usage.inUse(null).known, usage.files());
  };

  return {
    report: current,

    async deleteUnused(hashes, forget) {
      const confirmed = new Set(forget);
      const outcome = await hold(() =>
        usage.exclusive(async (state) => {
          if (!state.known) return { value: null };
          // Computed again now, with every instance's latest files: a confirmed image used since
          // stays.
          const now = await compute(true, state.files, confirmed);
          const unused = new Set(now.unused);
          const eligible = hashes.filter((hash) => unused.has(hash));
          const gone = new Set(now.files.filter((file) => file.vanished).map((file) => file.path));
          const forgotten = forget.filter((path) => gone.has(path));
          const removed = await library.remove(eligible);
          return { value: { asked: hashes.length, removed, forgotten }, forget: forgotten };
        }),
      );
      if (!outcome.ok) {
        return {
          report: await current(),
          message: `Nothing was deleted: the image usage record could not be locked (${outcome.message}).`,
        };
      }
      if (outcome.value === null) {
        return { report: await current(), message: LOST_RECORD };
      }
      const { asked, removed, forgotten } = outcome.value;
      return {
        report: await current(),
        message: describeRemoval(asked, removed, forgotten.length),
      };
    },

    async empty(hashes) {
      const outcome = await hold(() =>
        usage.exclusive(async () => {
          const removed = await library.remove(hashes);
          // With no image left, the record has nothing it could have lost: complete again.
          return { value: removed, markComplete: library.entries().size === 0 };
        }),
      );
      if (!outcome.ok) {
        return {
          report: await current(),
          message: `Nothing was deleted: the image usage record could not be locked (${outcome.message}).`,
        };
      }
      return { report: await current(), message: describeRemoval(hashes.length, outcome.value) };
    },
  };
}

export const LOST_RECORD =
  "Nothing was deleted: the record of which files use which images is lost or unreadable, so " +
  "no image can be known to be unused. Empty all still works.";

function describeRemoval(
  asked: number,
  removed: { removed: string[]; failed: { hash: string; message: string }[] },
  forgotten = 0,
): string {
  const parts = [`Deleted ${count(removed.removed.length)}.`];
  const kept = asked - removed.removed.length - removed.failed.length;
  if (kept > 0) parts.push(`${count(kept)} kept: used or gone since the list was shown.`);
  if (removed.failed.length > 0) {
    const first = removed.failed[0] as { hash: string; message: string };
    parts.push(`${count(removed.failed.length)} could not be deleted (${first.message}).`);
  }
  if (forgotten > 0) parts.push(`Forgot ${forgotten} missing file${forgotten === 1 ? "" : "s"}.`);
  return parts.join(" ");
}

function count(images: number): string {
  return `${images} image${images === 1 ? "" : "s"}`;
}
