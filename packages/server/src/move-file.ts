import { constants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, dirname } from "node:path";
import { errorMessage, syncFolder, temporaryFor } from "./atomic-write.ts";
import { withDesignLock } from "./file-lock.ts";

/**
 * Gives a file another path (#166, #168): Home's rename, and that of
 * a document open in a tab.
 */
export type MoveResult = { ok: true } | { ok: false; reason: "taken" | "failed"; message: string };

export type MoveOptions = {
  /** Replaces what is at the new path: a save dialog asked. Refused as `taken` otherwise. */
  replace?: boolean;
} & Partial<MoveOps>;

/** The file operations that tests replace: a disk with no hard links, another disk, a refusal. */
export type MoveOps = {
  link(existing: string, target: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
};

/** `link` errors that a copy gets around: a disk with no hard links, or another disk. */
const COPY_INSTEAD: ReadonlySet<string> = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EXDEV",
]);

/**
 * Moves the file at `from` to `to`: complete at one of them at any time, and never left at both
 * unless the old name cannot be removed and neither can the new one. Without `replace`, whatever is
 * at `to` stays and the move is refused, even when it appeared meanwhile. No process of agentdesign
 * saves at either path meanwhile (`withDesignLock`). Never throws.
 */
export async function moveFile(
  from: string,
  to: string,
  options: MoveOptions = {},
): Promise<MoveResult> {
  const { link = fs.link, rename = fs.rename, unlink = fs.unlink } = options;
  const ops: MoveOps = { link, rename, unlink };
  if ((await statOf(from)) === null) return failed("it is gone.");
  const move = () => moveLocked(from, to, options.replace === true, ops);
  if (from === to) return MOVED;
  // Always in the same order: two moves that cross never wait for each other.
  const [first, second] = [from, to].toSorted() as [string, string];
  const moved = await withDesignLock(first, () => withDesignLock(second, move));
  return moved.ok || "reason" in moved ? moved : failed(moved.message);
}

async function moveLocked(
  from: string,
  to: string,
  replace: boolean,
  ops: MoveOps,
): Promise<MoveResult> {
  const { rename, unlink } = ops;
  const source = await statOf(from);
  if (source === null) return failed("it is gone.");
  const existing = await statOf(to);
  const same = existing !== null && existing.ino === source.ino && existing.dev === source.dev;
  try {
    if (same && !(await isAnotherName(from, to))) {
      // Another case of its name, on a disk that does not tell them apart: a plain rename.
      await rename(from, to);
    } else if (!replace) {
      // Another name of the same file (a hard link) is another file to the user: taken too.
      if (existing !== null) return TAKEN;
      await moveToFree(from, to, ops);
    } else if (existing?.isDirectory() === true) {
      return failed("a folder is there.");
    } else if (same) {
      // A rename onto another name of the same file does nothing and keeps both.
      await unlink(from);
    } else {
      await moveOver(from, to, ops);
    }
  } catch (error) {
    if (codeOf(error) === "EEXIST" && !replace) return TAKEN;
    return failed(errorMessage(error));
  }
  await syncFolder(dirname(to)).catch(() => undefined);
  return MOVED;
}

const MOVED: MoveResult = { ok: true };
const TAKEN: MoveResult = { ok: false, reason: "taken", message: "a file is already there." };
const failed = (message: string): MoveResult => ({ ok: false, reason: "failed", message });
const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code);
/** What is at `path` itself: a symbolic link is not the file it leads to. */
const statOf = (path: string): Promise<Stats | null> => fs.lstat(path).catch(() => null);

/**
 * Whether `to`, where the file at `from` is too, is a name of its own (a hard link), and not `from`
 * in another case on a disk that ignores it: its folder then lists `from` alone.
 */
async function isAnotherName(from: string, to: string): Promise<boolean> {
  if (from.toLowerCase() !== to.toLowerCase()) return true;
  const [folder, folderTo] = await Promise.all([dirname(from), dirname(to)].map(realFolder));
  if (folder !== folderTo) return true;
  return basename(from) !== basename(to) && (await fs.readdir(dirname(to))).includes(basename(to));
}

const realFolder = (path: string) => fs.realpath(path);

/** A hard link or an exclusive copy, then the old name goes: neither replaces anything. */
async function moveToFree(from: string, to: string, ops: MoveOps): Promise<void> {
  try {
    await ops.link(from, to);
  } catch (error) {
    if (!COPY_INSTEAD.has(codeOf(error))) throw error;
    await fs.copyFile(from, to, constants.COPYFILE_EXCL);
    try {
      await syncFile(to);
    } catch (failure) {
      await fs.rm(to, { force: true }).catch(() => undefined);
      throw failure;
    }
  }
  try {
    await ops.unlink(from);
  } catch (error) {
    // The file is not left there twice.
    await fs.rm(to, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * A rename; onto another disk, a copy beside `to` renamed over it, then the old name goes. What was
 * at `to` is kept aside until then: it comes back if the old name cannot go.
 */
async function moveOver(from: string, to: string, ops: MoveOps): Promise<void> {
  try {
    await ops.rename(from, to);
    return;
  } catch (error) {
    if (codeOf(error) !== "EXDEV") throw error;
  }
  const temporary = temporaryFor(to);
  try {
    await fs.copyFile(from, temporary, constants.COPYFILE_EXCL);
    await syncFile(temporary);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  let aside: string | null = null;
  let replaced = false;
  try {
    aside = await keepAside(to, ops);
    await ops.rename(temporary, to);
    replaced = true;
    await ops.unlink(from);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    if (aside !== null) {
      // If it cannot be put back, it stays under its name aside.
      await ops.rename(aside, to);
      // Still there when `to` was never replaced: both were names of one file.
      await fs.rm(aside, { force: true }).catch(() => undefined);
    } else if (replaced) {
      await fs.rm(to, { force: true }).catch(() => undefined);
    }
    throw error;
  }
  if (aside !== null) await fs.rm(aside, { force: true }).catch(() => undefined);
}

/** Gives what is at `path` a second, hidden name beside it; its only one on a disk with no links. */
async function keepAside(path: string, ops: MoveOps): Promise<string | null> {
  const aside = temporaryFor(path);
  try {
    await ops.link(path, aside);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    if (!COPY_INSTEAD.has(codeOf(error))) throw error;
    await ops.rename(path, aside);
  }
  return aside;
}

/** Flushes a copy before the file it was made from goes. */
async function syncFile(path: string): Promise<void> {
  // Windows flushes only what is open for writing, which a read-only design refuses elsewhere.
  const handle = await fs.open(path, process.platform === "win32" ? "r+" : "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
