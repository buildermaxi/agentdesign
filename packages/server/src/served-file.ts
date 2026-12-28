import { dirname } from "node:path";
import type { WriteResult } from "./atomic-write.ts";
import type { SaveOutcome } from "./document.ts";
import type { DraftKeeper } from "./draft-keeper.ts";
import { linked } from "./drafts.ts";
import { backupBeforeMigration, type ReadResult } from "./files.ts";
import { type HowToWrite, saveDesign, type SaveFailure, type SaveResult } from "./save-design.ts";

/**
 * The file of one opening of a design (#263): how it is saved, and what a save that failed means for
 * the one who asked for it. The document has its path, which a move changes, and its known text.
 */
export type ServedFile = {
  read(path: string): Promise<ReadResult>;
  /**
   * Puts `text` in the file at `path` while it holds `known`. On failure, `message` is for the
   * agent: what the file holds, and what to do.
   */
  save(path: string, known: string, text: string): Promise<SaveOutcome>;
  /** Why the file cannot be read, while a save may have changed it: its outcome is still unknown. */
  unknown(path: string): Promise<string | null>;
  /** The save running goes well, but `message`: an image it uses is not in the library. */
  warn(message: string): void;
};

/** How the store reaches the disk. Tests replace some to inject failures. */
export type StoreAccess = {
  readFile(path: string): Promise<ReadResult>;
  writeFile(path: string, text: string, how?: HowToWrite): Promise<WriteResult>;
};

export type ServedFileOptions = {
  /** Its schema version when it is older than the app's: it is copied aside before its first write. */
  migratedFrom: number | null;
  access: StoreAccess;
  /**
   * Whether `path`, a file or a folder, is still where it was, no link in its place: asked before
   * the lock is put beside the design, which a link would lead elsewhere.
   */
  stillLeadsTo(path: string): Promise<boolean>;
  /**
   * Where the version of a refused save is kept, for a host that takes the change back. `null` for
   * one whose document still has it: a failure is then told as it is.
   */
  drafts: DraftKeeper | null;
};

/** Said by a host whose document keeps the change, and whose person can put it elsewhere. */
const CHANGED_ON_DISK =
  "it changed on disk since this app read or saved it, and is not written over. " +
  "Save a Copy… keeps the version shown.";

export function openServedFile(options: ServedFileOptions): ServedFile {
  const { access, drafts } = options;
  let { migratedFrom } = options;
  /** The text of a save whose outcome is unknown: the file may hold it. */
  let uncertain: string | null = null;
  let warning: string | null = null;

  /** Puts `text` in the file; nothing is written, not even a lock, where a link would lead. */
  async function replace(path: string, known: string, text: string): Promise<SaveResult> {
    const folder = dirname(path);
    if (!(await options.stillLeadsTo(folder))) {
      return { ok: false, outcome: "rejected", conflict: false, message: linked(folder) };
    }
    return saveDesign({
      path,
      known,
      // Taken back, it is not what the next save replaces: the file is read again first.
      uncertain: drafts === null ? uncertain : null,
      text,
      read: () => access.readFile(path),
      async before() {
        if (migratedFrom === null) return { ok: true };
        const backup = await backupBeforeMigration(path, migratedFrom);
        if (backup.ok) migratedFrom = null;
        return backup;
      },
      write: (how) => access.writeFile(path, text, how),
    });
  }

  async function explain(path: string, failure: SaveFailure, draft: string): Promise<string> {
    if (failure.outcome === "unknown") {
      return (
        `\`${path}\` may or may not hold the change: its disk failed while it was saved ` +
        `(${failure.message}), and cannot be read now. Do not make the change again yet: ` +
        `open_file reads the file, and what is there then is what was saved. ${draft}`
      );
    }
    if (failure.conflict) {
      const now = await access.readFile(path);
      const why =
        uncertain !== null && now.ok && now.text === uncertain
          ? "an earlier change whose outcome was unknown did reach the file."
          : "another program changed the file since it was read or saved here, and it is not " +
            "written over.";
      return (
        `The change could not be saved to \`${path}\`, so it was not made: ${why} open_file reads ` +
        `the file as it is now. ${draft}`
      );
    }
    return (
      `The change could not be saved to \`${path}\`, so it was not made: ${failure.message} ` +
      `Once that is fixed, make it again. ${draft}`
    );
  }

  return {
    read: access.readFile,
    async save(path, known, text) {
      warning = null;
      const saved = await replace(path, known, text);
      if (saved.ok) {
        uncertain = null;
        await drafts?.saved(path, text);
        return warning === null ? saved : { ok: true, warning };
      }
      const undrafted = saved.conflict ? CHANGED_ON_DISK : saved.message;
      const message =
        drafts === null ? undrafted : await explain(path, saved, await drafts.keep(path, text));
      if (saved.outcome === "unknown") uncertain = text;
      return { ok: false, unknown: saved.outcome === "unknown", message };
    },
    async unknown(path) {
      if (uncertain === null) return null;
      const read = await access.readFile(path);
      return read.ok || read.missing === true ? null : read.message;
    },
    warn(message) {
      warning = message;
    },
  };
}
