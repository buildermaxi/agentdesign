import { type RenderPage, sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { thumbnailPage } from "./thumbnail-page.ts";

/**
 * The thumbnails of Home's cards (#166): the first artboard of a design's first
 * page, rendered in the hidden render window, shrunk, and cached as `<sha256>.png` in a folder of
 * the app's data (never in the design), named by the SHA-256 of the design file's bytes. A file that
 * changes gets a new hash, so a new thumbnail; one cached is never rendered again. Renders run one
 * at a time, each waiting for the previous one: an agent's capture never waits behind a whole list.
 */
export type Thumbnails = {
  readonly folder: string;
  /** Whether the thumbnail of the file whose bytes hash to `hash` is cached. */
  has(hash: string): boolean;
  /** Its bytes, or `null` when it is not cached (or cannot be read). */
  read(hash: string): Promise<Uint8Array | null>;
  /**
   * Renders the thumbnails of `files` (each `[hash, path]`: the file at `path`, whose bytes hashed
   * to `hash` when it was listed) in the background, in that order, in place of those asked before
   * and not rendered yet: the latest listing goes first. Each hash renders once, never again after
   * it failed in this run of the app, and not at all if its file changed since (its next listing
   * asks for the new hash).
   */
  want(files: readonly (readonly [hash: string, path: string])[]): void;
  /**
   * Removes the cached thumbnails whose hash is not in `keep`: no listed file has those bytes. It
   * runs once the renders asked so far ended, and not at all if another listing asked for
   * thumbnails meanwhile (that listing knows better). A hash removed may render again.
   */
  prune(keep: ReadonlySet<string>): Promise<void>;
  /** `listener` runs after each thumbnail is cached. */
  onRendered(listener: (hash: string) => void): void;
  /** Resolves once the renders and the prunes asked so far ended. */
  settled(): Promise<void>;
  /** How many renders ran in this run of the app (cached or failed): for the tests. */
  readonly renders: number;
};

export type ThumbnailsOptions = {
  folder: string;
  /**
   * Renders node `nodeId` of the render page `page` as a PNG, away from the user's screen (the
   * render window's capture); `null` when it could not.
   */
  capture(page: RenderPage, nodeId: string): Promise<Uint8Array | null>;
  /** Shrinks a captured PNG to a card's size; given as is unless set (tests). */
  shrink?(png: Uint8Array): Uint8Array | null | Promise<Uint8Array | null>;
  warn?(message: string): void;
};

const HASH = /^[0-9a-f]{64}$/;
const THUMBNAIL_FILE = /^([0-9a-f]{64})\.png$/;

export async function openThumbnails(options: ThumbnailsOptions): Promise<Thumbnails> {
  const { folder, capture } = options;
  const shrink = options.shrink ?? ((png: Uint8Array) => png);
  const warn = options.warn ?? ((message: string) => console.error(message));
  await fs.mkdir(folder, { recursive: true }).catch(() => undefined);
  const cached = new Set<string>();
  for (const name of await fs.readdir(folder).catch(() => [] as string[])) {
    const hash = THUMBNAIL_FILE.exec(name)?.[1];
    if (hash !== undefined) cached.add(hash);
  }
  /** Rendered (or failed) in this run: each hash renders once, a failed one is not tried again. */
  const done = new Set<string>();
  /** What the latest listing wants and is not rendered yet, in its order. */
  let pending = new Map<string, string>();
  const listeners: ((hash: string) => void)[] = [];
  /** The render loop, while it runs. */
  let running: Promise<void> | null = null;
  let renders = 0;
  /** Counts the calls of `want`: a prune asked before the latest one is stale. */
  let wants = 0;
  /** The prunes asked so far, for `settled`: a listing does not wait for its own. */
  let prunes: Promise<void> = Promise.resolve();

  /** Resolves once the render loop is idle: a listing may restart it once it ended. */
  async function idle(): Promise<void> {
    const loop = running;
    if (loop === null) return;
    await loop;
    await idle();
  }

  /**
   * Renders what is pending, one at a time, the first wanted first. It marks itself ended as soon
   * as nothing is pending, so a `want` right after starts it again.
   */
  async function drain(): Promise<void> {
    try {
      for (;;) {
        const next = pending.entries().next();
        if (next.done === true) return;
        const [hash, path] = next.value;
        pending.delete(hash);
        done.add(hash);
        try {
          // oxlint-disable-next-line no-await-in-loop -- one render at a time, by design
          await render(hash, path);
        } catch (error) {
          warn(`Could not render a thumbnail: ${error instanceof Error ? error.message : error}`);
        }
      }
    } finally {
      running = null;
    }
  }

  async function render(hash: string, path: string): Promise<void> {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await fs.readFile(path));
    } catch {
      return;
    }
    // Changed since it was listed: its next listing asks for the new bytes' thumbnail.
    if (sha256(bytes) !== hash) {
      done.delete(hash);
      return;
    }
    renders++;
    // Its top is cut out once captured (`shrink`), not by the capture: the window's pages render whole.
    const shown = thumbnailPage(new TextDecoder().decode(bytes));
    if (shown === null) return;
    const png = await capture(shown.page, shown.nodeId);
    const small = png === null ? null : await shrink(png);
    if (small === null) return;
    const written = await writeFileAtomic(join(folder, `${hash}.png`), small);
    if (!written.ok) {
      warn(`Could not cache a thumbnail: ${written.message}`);
      return;
    }
    cached.add(hash);
    for (const listener of listeners) listener(hash);
  }

  /** See `Thumbnails.prune`. */
  async function prune(keep: ReadonlySet<string>): Promise<void> {
    const asked = wants;
    await idle();
    // A later listing asked for thumbnails since: its own prune follows, with what it lists.
    if (wants !== asked) return;
    const stale = [...cached].filter((hash) => !keep.has(hash));
    await Promise.all(
      stale.map(async (hash) => {
        cached.delete(hash);
        // Rendered once, removed: it renders again if a file with those bytes is listed again.
        done.delete(hash);
        await fs.rm(join(folder, `${hash}.png`), { force: true }).catch(() => undefined);
      }),
    );
  }

  return {
    folder,
    has: (hash) => cached.has(hash),
    async read(hash) {
      if (!HASH.test(hash) || !cached.has(hash)) return null;
      try {
        return new Uint8Array(await fs.readFile(join(folder, `${hash}.png`)));
      } catch {
        cached.delete(hash);
        return null;
      }
    },
    want(files) {
      wants++;
      pending = new Map();
      for (const [hash, path] of files) {
        if (HASH.test(hash) && !cached.has(hash) && !done.has(hash)) pending.set(hash, path);
      }
      if (running === null && pending.size > 0) running = drain();
    },
    prune(keep) {
      const pruned = prune(keep);
      // Its result is dropped: kept, each would hold the one before, for as long as the app runs.
      prunes = Promise.all([prunes, pruned]).then(() => undefined);
      return pruned;
    },
    onRendered: (listener) => void listeners.push(listener),
    async settled() {
      const asked = prunes;
      await idle();
      await asked;
    },
    get renders() {
      return renders;
    },
  };
}
