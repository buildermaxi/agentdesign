import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errorMessage, type WriteResult } from "./atomic-write.ts";

/** `missing`: nothing is at the path, or a folder on the way is not one (`ENOENT`, `ENOTDIR`). */
export type ReadResult =
  | { ok: true; text: string }
  | { ok: false; message: string; missing?: boolean };

/**
 * Opened without blocking (absent on Windows, where opening a pipe does not wait for a writer):
 * a named pipe would otherwise hold the open, and every file transition queued behind it, until
 * something writes to it.
 */
const NON_BLOCKING = constants.O_NONBLOCK ?? 0;

/** Reads a regular file as UTF-8. Anything else (a folder, a pipe, a device) fails at once. */
export async function readTextFile(path: string): Promise<ReadResult> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(path, constants.O_RDONLY | NON_BLOCKING);
    if (!(await handle.stat()).isFile()) {
      return { ok: false, message: `${path} is not a file.` };
    }
    return { ok: true, text: await handle.readFile("utf8") };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      ok: false,
      message: errorMessage(error),
      missing: code === "ENOENT" || code === "ENOTDIR",
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Where `path` leads now, symbolic links followed. For what does not exist yet, its folder's links,
 * and those of the folders above when that one is missing too: where it is once they are created.
 * A `..` after a missing folder leads back to one that exists, and whose links are followed as well.
 */
export async function resolvePath(path: string): Promise<string> {
  try {
    return await fs.realpath(path);
  } catch {
    const folder = dirname(path);
    if (folder === path) return path;
    const found = join(await resolvePath(folder), basename(path));
    return found === path ? path : resolvePath(found);
  }
}

/** Creates the folder at `path`, and those above it, where they are missing. Never throws. */
export async function createFolder(path: string): Promise<WriteResult> {
  try {
    await fs.mkdir(path, { recursive: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

/** The most backups of one schema version kept side by side: `.bak`, `-2.bak`… */
const MAX_BACKUPS = 100;

/**
 * The longest file name, in UTF-8 bytes, that every platform the app runs on takes (Windows
 * counts UTF-16 units, never more than UTF-8 bytes).
 */
const MAX_NAME_BYTES = 255;

/**
 * `path` with `ending` after it, its file name cut between characters, as little as needed, so
 * the whole name fits `MAX_NAME_BYTES`: a name the file system took keeps its backup (#238).
 */
export function withEnding(path: string, ending: string): string {
  const encoder = new TextEncoder();
  const name = basename(path);
  let room = MAX_NAME_BYTES - encoder.encode(ending).byteLength;
  if (encoder.encode(name).byteLength <= room) return `${path}${ending}`;
  let kept = "";
  for (const character of name) {
    room -= encoder.encode(character).byteLength;
    if (room < 0) break;
    kept += character;
  }
  return join(dirname(path), `${kept}${ending}`);
}

/**
 * Copies the file at `path`, as it is before its first write after a migration, to
 * `<path>.schema-<n>.bak`, its name shortened when it would not fit (`withEnding`). An existing
 * backup is never overwritten: the next free name is used.
 */
export async function backupBeforeMigration(
  path: string,
  migratedFrom: number,
): Promise<WriteResult & { backupPath?: string }> {
  for (let attempt = 1; attempt <= MAX_BACKUPS; attempt++) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const backupPath = withEnding(path, `.schema-${migratedFrom}${suffix}.bak`);
    try {
      // oxlint-disable-next-line no-await-in-loop -- tries one free name after the other, in order
      await fs.copyFile(path, backupPath, constants.COPYFILE_EXCL);
      return { ok: true, backupPath };
    } catch (error) {
      if ((error as { code?: unknown }).code === "EEXIST") continue;
      return {
        ok: false,
        message: `Could not back up the file before migrating it: ${errorMessage(error)}`,
      };
    }
  }
  return {
    ok: false,
    message: "Could not back up the file before migrating it: too many backups.",
  };
}

export function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
