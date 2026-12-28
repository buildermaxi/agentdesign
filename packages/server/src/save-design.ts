import type { ReplaceGuard, WriteResult } from "./atomic-write.ts";
import { withDesignLock } from "./file-lock.ts";
import type { ReadResult } from "./files.ts";

/**
 * Why a design was not saved. `rejected`: the file does not hold the text. `unknown`: it could not be
 * told, and it may. `conflict`: another program changed the file since `known`, and it is theirs.
 */
export type SaveFailure = {
  ok: false;
  outcome: "rejected" | "unknown";
  conflict: boolean;
  message: string;
};
export type SaveResult = { ok: true } | SaveFailure;

/** How a design's file is put on disk; see `FileAccess.writeFile`. */
export type HowToWrite = {
  /** Never over anything already there. */
  create?: boolean;
  /** See `writeFileAtomic`. */
  guard?: ReplaceGuard;
};

export type SaveDesign = {
  /** The design's file, symbolic links resolved. */
  path: string;
  /** The file's text as last read or written here: only that is replaced. `null`: never read. */
  known: string | null;
  /**
   * The text of an earlier save here whose outcome is `unknown`, for a caller that kept it: found in
   * the file, it is replaced too.
   */
  uncertain?: string | null;
  text: string;
  /** Reads the file as it is now. Never throws. */
  read(): Promise<ReadResult>;
  /** Before the file is replaced: the copy a migration keeps. Not asked when the file is gone. */
  before?(): Promise<WriteResult>;
  write(how: HowToWrite): Promise<WriteResult>;
  /** `withDesignLock` unless given: tests with no disk. */
  lock?: typeof withDesignLock;
};

const CHANGED = "it changed on disk since it was last read or saved here, and is not written over.";

/**
 * Replaces a design's text, which must still be `known`: the one save path of the app and of
 * `agentdesign serve` (#263). Held to:
 *
 * - **Between processes of agentdesign**, the check and the replacement are one step: each holds the
 *   design's lock (`withDesignLock`), so the second to save finds what the first wrote.
 * - **Another program** is seen by the check, then again once the new text is on disk beside the
 *   file. What it writes after that second look, before the rename that follows, is lost.
 * - **A file gone** is written again (#167), created exclusively: one put there meanwhile stays.
 * - **After a failure**, the file is read again to say whether it holds the text.
 */
export async function saveDesign(save: SaveDesign): Promise<SaveResult> {
  const lock = save.lock ?? withDesignLock;
  const saved = await lock(save.path, async (stillHeld): Promise<SaveResult> => {
    const found = await save.read();
    if (!found.ok && found.missing !== true) return failed(unreadable(found.message));
    // Put there by a save whose outcome was unknown, or by another program: nothing to write.
    if (found.ok && found.text === save.text) return { ok: true };
    const ours = [save.known, save.uncertain ?? null];
    if (found.ok && !ours.includes(found.text)) return CONFLICT;
    let changed = false;
    const guard = async () => {
      if (!(await stillHeld())) return "another process of agentdesign took its turn to save.";
      const now = await save.read();
      if (!now.ok && now.missing !== true) return unreadable(now.message);
      changed = found.ok ? !now.ok || now.text !== found.text : now.ok;
      return changed ? CHANGED : null;
    };
    if (found.ok) {
      const ready = (await save.before?.()) ?? { ok: true };
      if (!ready.ok) return failed(ready.message);
    }
    const written = await save.write(found.ok ? { guard } : { create: true });
    if (written.ok) return written;
    if (changed) return CONFLICT;
    // Refused before the file was touched: it is as it was.
    if (found.ok && written.replacing !== true) return failed(written.message);
    const now = await save.read();
    if (now.ok && now.text === save.text) return { ok: true };
    if (now.ok) return found.ok && now.text === found.text ? failed(written.message) : CONFLICT;
    if (now.missing === true) return failed(written.message);
    return { ...failed(written.message), outcome: "unknown" };
  });
  // Only the lock fails with no outcome: nothing was done.
  return saved.ok || "outcome" in saved ? saved : failed(saved.message);
}

const unreadable = (message: string) =>
  `it could not be read to check that nothing changed it on disk: ${message}`;
const failed = (message: string): SaveFailure => ({
  ok: false,
  outcome: "rejected",
  conflict: false,
  message,
});
const CONFLICT: SaveFailure = { ...failed(CHANGED), conflict: true };
