import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errorMessage, temporaryFor } from "./atomic-write.ts";

/** A lock not refreshed for this long was left by a crash. */
export const LOCK_STALE_MS = 4000;
/** How often its holder refreshes it. */
const LOCK_REFRESH_MS = 500;
/** How long a write waits for the lock before it fails, to be retried. Longer than a crash's lock. */
const LOCK_WAIT_MS = 8000;

/** Whether the lock is still its holder's: another process may have taken it for a crash's. */
export type StillHeld = () => Promise<boolean>;

/** The lock could not be had, and nothing ran. `held`: another process kept it all along. */
export type LockFailure = { ok: false; message: string; held?: true };

/**
 * Runs `run` while holding `<path>.lock`, a file created exclusively: instances of the app write a
 * file they share in turn, each merging the other's last write. See `holdLock`.
 */
export function withLock<T extends { ok: boolean }>(
  path: string,
  run: (stillHeld: StillHeld) => Promise<T>,
): Promise<T | LockFailure> {
  return holdLock(`${path}.lock`, run);
}

/**
 * As `withLock`, for the design at `path` (its real path: links lead to one lock), among a user's
 * own files: the lock is hidden, and its name never depends on the length of the design's (#238).
 */
export function withDesignLock<T extends { ok: boolean }>(
  path: string,
  run: (stillHeld: StillHeld) => Promise<T>,
): Promise<T | LockFailure> {
  return holdLock(designLockFor(path), run);
}

/**
 * Runs `run`, which reads or creates the design at `path` and records its images, between two saves
 * of other processes: during one, it would forget the images that save reserved (#263). Fails when
 * a save does not end. In a folder that takes no lock file, no process saves: it runs all the same.
 */
export async function betweenSaves<T>(
  path: string,
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  const locked = await withDesignLock(path, async () => ({
    ok: true as const,
    value: await run(),
  }));
  if (locked.ok) return locked;
  if (locked.held !== true) return { ok: true, value: await run() };
  return { ok: false, message: "it is being saved by another process of agentdesign. Try again." };
}

/** The lock file of the design at `path`, in its folder. */
export function designLockFor(path: string): string {
  const name = createHash("sha256").update(basename(path)).digest("hex").slice(0, 24);
  return join(dirname(path), `.opendesign-${name}.lock`);
}

/**
 * Runs `run` while holding the file `lock`, which holds a token of this holder and is refreshed
 * meanwhile. One not refreshed for `LOCK_STALE_MS` was left by a crash and is taken over. Its holder
 * may also have been suspended: it asks `stillHeld` before what it cannot take back. Fails when the
 * lock stays taken for `LOCK_WAIT_MS`, or cannot be created.
 */
async function holdLock<T extends { ok: boolean }>(
  lock: string,
  run: (stillHeld: StillHeld) => Promise<T>,
): Promise<T | LockFailure> {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each try waits for the lock to be free
    const refused = await take(lock, token);
    if (refused === null) break;
    if (refused !== "held") return { ok: false, message: `cannot take ${lock}: ${refused}` };
    // oxlint-disable-next-line no-await-in-loop -- each try waits for the lock to be free
    if (await takeOver(lock)) continue;
    if (Date.now() > deadline) {
      return { ok: false, message: `${lock} stays taken`, held: true };
    }
    // oxlint-disable-next-line no-await-in-loop -- each try waits for the lock to be free
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const stillHeld = async () => (await holderOf(lock)) === token;
  const refresh = setInterval(() => {
    const now = new Date();
    void fs.utimes(lock, now, now).catch(() => undefined);
  }, LOCK_REFRESH_MS);
  try {
    return await run(stillHeld);
  } finally {
    clearInterval(refresh);
    // Taken over meanwhile: it is another's to remove.
    if (await stillHeld()) await fs.rm(lock, { force: true }).catch(() => undefined);
  }
}

/** Creates `lock` for the holder `token`: `null` once done, `held` by another, or why it cannot be. */
async function take(lock: string, token: string): Promise<string | null> {
  try {
    await fs.writeFile(lock, token, { flag: "wx" });
    return null;
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") return "held";
    // Created, then not written (a full disk): never left behind.
    if ((await holderOf(lock)) === "") await fs.rm(lock, { force: true }).catch(() => undefined);
    return errorMessage(error);
  }
}

async function isStale(lock: string): Promise<boolean> {
  const stats = await fs.stat(lock).catch(() => null);
  return stats !== null && Date.now() - stats.mtimeMs > LOCK_STALE_MS;
}

const holderOf = (lock: string) => fs.readFile(lock, "utf8").catch(() => null);

/**
 * Removes `lock` if a crash left it. Moved aside first, so that of several processes that find it
 * one alone removes it, and looked at again there: a lock just taken by another is put back.
 */
async function takeOver(lock: string): Promise<boolean> {
  if (!(await isStale(lock))) return false;
  const aside = temporaryFor(lock);
  try {
    await fs.rename(lock, aside);
  } catch {
    return false;
  }
  const left = await isStale(aside);
  if (!left) await fs.link(aside, lock).catch(() => undefined);
  await fs.rm(aside, { force: true }).catch(() => undefined);
  return left;
}
