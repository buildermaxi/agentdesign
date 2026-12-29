import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * `replacing`: the write failed as the new file took its place. A network file system can answer so
 * for a replacement it made: only reading the file again tells.
 */
export type WriteResult = { ok: true } | { ok: false; message: string; replacing?: true };

/** The last word before a file is replaced: why it may not be, or `null`. */
export type ReplaceGuard = () => Promise<string | null>;

/** The file operations `writeFileAtomic` uses. Tests replace some to inject failures. */
export type AtomicWriteOps = {
  open: typeof fs.open;
  rename: typeof fs.rename;
  rm: typeof fs.rm;
  stat: typeof fs.stat;
};

const NODE_OPS: AtomicWriteOps = { open: fs.open, rename: fs.rename, rm: fs.rm, stat: fs.stat };

/**
 * Writes `data` (text as UTF-8, or bytes) to `path` so that `path` is always a complete file, the previous one or the new
 * one: a temporary file in the same folder, flushed to disk, then renamed over `path`. On failure
 * the temporary file is removed and `path` is left as it was. Never throws.
 *
 * A symbolic link is followed: its target is replaced and the link stays.
 *
 * `guard` is asked once the new text is on disk beside `path`, right before it takes its place. What
 * another program does between its answer and the rename is not seen: no file system operation
 * Node has replaces a file only if it is still the one that was read.
 */
export async function writeFileAtomic(
  linkOrPath: string,
  data: string | Uint8Array,
  ops: AtomicWriteOps = NODE_OPS,
  guard?: ReplaceGuard,
): Promise<WriteResult> {
  let path: string;
  try {
    path = await fs.realpath(linkOrPath);
  } catch (error) {
    // A file that does not exist yet is written where asked; a broken link is not replaced.
    const link = await fs.lstat(linkOrPath).then(
      (stats) => stats.isSymbolicLink(),
      () => false,
    );
    if (link)
      return { ok: false, message: `${linkOrPath} is a broken link: ${errorMessage(error)}` };
    path = linkOrPath;
  }
  const folder = dirname(path);
  const temporary = temporaryFor(path);
  let created = false;
  let replacing = false;
  try {
    // Keeps the permissions of the file it replaces.
    const mode = await ops.stat(path).then(
      (stats) => stats.mode & 0o777,
      () => 0o666,
    );
    const handle = await ops.open(temporary, "wx", mode);
    created = true;
    try {
      await handle.writeFile(data, typeof data === "string" ? "utf8" : undefined);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const refused = (await guard?.()) ?? null;
    if (refused !== null) {
      await ops.rm(temporary, { force: true }).catch(() => undefined);
      return { ok: false, message: refused };
    }
    replacing = true;
    await ops.rename(temporary, path);
  } catch (error) {
    if (created) await ops.rm(temporary, { force: true }).catch(() => undefined);
    const message = messageAbout(path, temporary, error);
    return replacing ? { ok: false, message, replacing } : { ok: false, message };
  }
  // The file is replaced: reporting a failure now would make a retry look needed when the new
  // text is already in place. The folder sync only adds durability against a power loss.
  await syncFolder(folder, ops).catch(() => undefined);
  return { ok: true };
}

/**
 * A hidden name next to `path`, for its text until it is complete: `.opendesign-<random>.tmp`. Its
 * length never depends on `path`'s, so any name the file system takes can be written (#238).
 */
export function temporaryFor(path: string): string {
  return join(dirname(path), `.opendesign-${randomBytes(12).toString("hex")}.tmp`);
}

/** What `createFileAtomic` gives: `exists` says the path was taken, and nothing was written. */
export type CreateResult = { ok: true } | { ok: false; exists: boolean; message: string };

/** The file operations `createFileAtomic` uses. Tests replace some to inject failures. */
export type CreateFileOps = Pick<AtomicWriteOps, "open" | "rm"> & { link: typeof fs.link };

const CREATE_OPS: CreateFileOps = { open: fs.open, rm: fs.rm, link: fs.link };

/** `link` errors that mean the file system has no hard links, rather than a taken path. */
const NO_LINKS: ReadonlySet<string> = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Creates the file at `path` with `data`, never over anything already there (a file, a folder, a
 * link, broken or not): `exists` then. The file appears complete: a temporary file in the same
 * folder is written and flushed, then hard-linked to `path`, which fails if `path` exists. On a
 * file system with no hard links, the file is created exclusively and written in place. `mode` is
 * its permissions, before the process's mask. Never
 * throws; on failure no file is left behind.
 */
export async function createFileAtomic(
  path: string,
  data: string | Uint8Array,
  ops: CreateFileOps = CREATE_OPS,
  mode = 0o666,
): Promise<CreateResult> {
  const folder = dirname(path);
  const temporary = temporaryFor(path);
  try {
    await writeNew(temporary, data, ops, mode);
  } catch (error) {
    // Not the path asked: a temporary name already taken is not a reason to give up the path.
    return { ok: false, exists: false, message: messageAbout(path, temporary, error) };
  }
  try {
    try {
      await ops.link(temporary, path);
    } catch (error) {
      if (!NO_LINKS.has(errorCode(error))) throw error;
      // No hard links here: created exclusively, then written. A crash midway can leave it short.
      await writeNew(path, data, ops, mode);
    }
  } catch (error) {
    const message = messageAbout(path, temporary, error);
    return { ok: false, exists: errorCode(error) === "EEXIST", message };
  } finally {
    await ops.rm(temporary, { force: true }).catch(() => undefined);
  }
  await syncFolder(folder, ops).catch(() => undefined);
  return { ok: true };
}

/** Writes and flushes a file that must not exist yet; removes it if that fails once created. */
async function writeNew(
  path: string,
  data: string | Uint8Array,
  ops: Pick<AtomicWriteOps, "open" | "rm">,
  mode: number,
) {
  const handle = await ops.open(path, "wx", mode);
  let closed = false;
  try {
    await handle.writeFile(data, typeof data === "string" ? "utf8" : undefined);
    await handle.sync();
    closed = true;
    // A close can report a write that failed late: the file is then not trusted either.
    await handle.close();
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await ops.rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/**
 * Flushes the folder entry of the rename, so an acknowledged write survives a power loss. Folders
 * cannot be opened on Windows, where the rename itself is durable enough: skipped there.
 */
export async function syncFolder(
  folder: string,
  ops: Pick<AtomicWriteOps, "open"> = NODE_OPS,
): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await ops.open(folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Why writing `path` failed: the caller asked for that file, and knows nothing of `temporary`. A
 * failure to put the one in place of the other names both: `path` alone is left.
 */
function messageAbout(path: string, temporary: string, error: unknown): string {
  return errorMessage(error)
    .replace(`'${temporary}' -> `, "")
    .replaceAll(temporary, () => path);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
