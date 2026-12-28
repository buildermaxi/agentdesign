import {
  type CachedFontFace,
  faceOfStyleName,
  type FontFamilies,
  type FontFaceStyle,
  fontFamilyKey,
  type InstalledFonts,
} from "@opendesign/core";
import {
  type CatalogEntry,
  FONT_WAIT_MS,
  type FontList,
  type FontService,
  type ListedFamily,
  MAX_CATALOG_MATCHES,
  sortMatches,
} from "@opendesign/mcp";
import { type CachedFamily } from "./font-cache.ts";
import { type CatalogFamily, type FontLibrary, servedFaces } from "./font-library.ts";

/**
 * Fonts (#70, #136): the font service of the MCP tools, and the faces the canvas registers. A
 * render page gets them from a generated stylesheet on its own origin (`fontStylesheet`).
 */

/** How long a font check waits for the window's first list of installed fonts. */
export const INSTALLED_FONTS_WAIT_MS = 3000;

/** The installed fonts as the window last listed them, with a bounded wait for the first list. */
export type InstalledFontsHolder = {
  set(result: InstalledFonts): void;
  /** The last list, or `null` when none came within `waitMs`. */
  get(waitMs?: number): Promise<InstalledFonts | null>;
};

export function createInstalledFonts(): InstalledFontsHolder {
  let latest: InstalledFonts | null = null;
  const waiting = new Set<(result: InstalledFonts) => void>();
  return {
    set(result) {
      latest = result;
      for (const resolve of waiting) resolve(result);
      waiting.clear();
    },
    get(waitMs = INSTALLED_FONTS_WAIT_MS) {
      if (latest !== null) return Promise.resolve(latest);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiting.delete(done);
          resolve(null);
        }, waitMs);
        const done = (result: InstalledFonts) => {
          clearTimeout(timer);
          resolve(result);
        };
        waiting.add(done);
      });
    },
  };
}

/** Faces sorted by weight, normal before italic, each once. */
function sortedFaces(faces: Iterable<FontFaceStyle>): FontFaceStyle[] {
  const unique = new Map<string, FontFaceStyle>();
  for (const face of faces) unique.set(`${face.weight}${face.style}`, face);
  return [...unique.values()].toSorted(
    (a, b) => a.weight - b.weight || (a.style === b.style ? 0 : a.style === "italic" ? 1 : -1),
  );
}

/** The installed faces grouped by family, sorted by name. */
export function installedFamilies(result: InstalledFonts & { ok: true }): ListedFamily[] {
  const byKey = new Map<string, { family: string; faces: FontFaceStyle[] }>();
  for (const face of result.faces) {
    const key = fontFamilyKey(face.family);
    let entry = byKey.get(key);
    if (entry === undefined) {
      entry = { family: face.family, faces: [] };
      byKey.set(key, entry);
    }
    entry.faces.push(faceOfStyleName(face.style));
  }
  return [...byKey.values()]
    .map((entry) => ({ family: entry.family, faces: sortedFaces(entry.faces) }))
    .toSorted((a, b) => (a.family < b.family ? -1 : a.family > b.family ? 1 : 0));
}

/** How many Google Fonts families download in the background at once: the others wait their turn. */
export const BACKGROUND_DOWNLOADS = 3;
/** How long a family whose background download failed is not downloaded again in the background. */
export const RETRY_AFTER_MS = 5 * 60_000;

export type FontServiceOptions = {
  /** See `BACKGROUND_DOWNLOADS`. */
  concurrency?: number;
  /** See `RETRY_AFTER_MS`. */
  retryAfterMs?: number;
  /** How long `awaitDownloads` waits: `FONT_WAIT_MS` unless given. */
  waitMs?: number;
  now?: () => number;
};

/**
 * The font service of the MCP tools and of the window: the window's installed fonts and the cache.
 * A Google Fonts family a style names (`fetch`: a write of an agent, the families of the document
 * the window shows) downloads in the background, `BACKGROUND_DOWNLOADS` at a time, each once.
 */
export function createFontService(
  library: FontLibrary,
  installed: InstalledFontsHolder,
  options: FontServiceOptions = {},
): FontService {
  const concurrency = options.concurrency ?? BACKGROUND_DOWNLOADS;
  const retryAfterMs = options.retryAfterMs ?? RETRY_AFTER_MS;
  const waitMs = options.waitMs ?? FONT_WAIT_MS;
  const now = options.now ?? Date.now;
  /** By family key: the background downloads asked for, waiting or running, each until it ends. */
  const pending = new Map<string, Promise<void>>();
  /** The background downloads waiting their turn, in the order they were asked. */
  const queue: (() => void)[] = [];
  let running = 0;
  /** By family key: when its last background download failed. */
  const failed = new Map<string, number>();
  /**
   * The `fetch` calls still deciding what to download (they wait for the window's installed
   * fonts first): a capture waits for them before it looks at `pending`.
   */
  const deciding = new Set<Promise<unknown>>();
  /** Marks `key` downloading until `done` settles, unless it is already. */
  const track = (key: string, done: Promise<unknown>) => {
    if (pending.has(key)) return;
    const ended = done.then(
      () => {},
      () => {},
    );
    pending.set(key, ended);
    void ended.then(() => {
      if (pending.get(key) === ended) pending.delete(key);
    });
  };

  const pump = () => {
    while (running < concurrency) {
      const start = queue.shift();
      if (start === undefined) return;
      running++;
      start();
    }
  };
  const enqueue = (entry: CatalogFamily) => {
    const key = fontFamilyKey(entry.family);
    const done = new Promise<void>((resolve) => {
      queue.push(() => {
        void library
          .add(entry.family)
          .then((result) => {
            if (result.ok) failed.delete(key);
            else failed.set(key, now());
          })
          .finally(() => {
            running--;
            if (pending.get(key) === done) pending.delete(key);
            resolve();
            pump();
          });
      });
    });
    pending.set(key, done);
    pump();
  };
  const installedKeys = async (): Promise<Set<string>> => {
    const result = await installed.get();
    return new Set(
      result?.ok === true ? result.faces.map((face) => fontFamilyKey(face.family)) : [],
    );
  };

  /** `fetch` once the installed fonts are known: what downloads, started now or before. */
  const decide = async (families: readonly string[]): Promise<string[]> => {
    const have = await installedKeys();
    const downloading: string[] = [];
    for (const family of families) {
      const key = fontFamilyKey(family);
      if (!pending.has(key)) {
        const entry = library.catalog.get(key);
        if (entry === undefined || have.has(key) || library.find(family) !== undefined) continue;
        const failedAt = failed.get(key);
        if (failedAt !== undefined && now() - failedAt < retryAfterMs) continue;
        enqueue(entry);
      }
      downloading.push(family);
    }
    return downloading;
  };

  const cachedList = (): ListedFamily[] =>
    library.families().map((family) => ({
      family: family.family,
      faces: sortedFaces(family.faces.map(({ weight, style }) => ({ weight, style }))),
    }));
  return {
    async list(): Promise<FontList> {
      const result = await installed.get();
      const cached = cachedList();
      if (result === null) {
        return {
          installed: null,
          installedError: "The window did not list the installed fonts in time.",
          cached,
        };
      }
      if (!result.ok) return { installed: null, installedError: result.message, cached };
      return { installed: installedFamilies(result), cached };
    },
    async missing(families) {
      const have = await installedKeys();
      return families.filter(
        (family) => !have.has(fontFamilyKey(family)) && library.find(family) === undefined,
      );
    },
    async addGoogleFamily(name) {
      const adding = library.add(name);
      // A capture waits for it as for a background download; the library shares the download
      // with one already running.
      if (library.catalog.has(fontFamilyKey(name.trim()))) {
        track(fontFamilyKey(name.trim()), adding);
      }
      const added = await adding;
      if (added.ok) failed.delete(fontFamilyKey(added.family));
      return added;
    },
    fetch(families) {
      const decided = decide(families);
      deciding.add(decided);
      void decided.finally(() => deciding.delete(decided));
      return decided;
    },
    async awaitDownloads(families) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const all = (async () => {
        // A download asked for may not be in `pending` yet: its `fetch` is still deciding.
        await Promise.all(deciding);
        await Promise.all(families.flatMap((family) => pending.get(fontFamilyKey(family)) ?? []));
      })();
      await Promise.race([
        all,
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      clearTimeout(timer);
      return families.filter((family) => pending.has(fontFamilyKey(family)));
    },
    catalog(query) {
      const wanted = fontFamilyKey(query);
      const matches: CatalogEntry[] = [];
      for (const [key, entry] of library.catalog) {
        if (!key.includes(wanted)) continue;
        matches.push({
          family: entry.family,
          faces: sortedFaces(servedFaces(entry)),
          cached: library.find(entry.family) !== undefined,
        });
      }
      return {
        families: sortMatches(matches, wanted).slice(0, MAX_CATALOG_MATCHES),
        total: matches.length,
      };
    },
  };
}

/**
 * What the font picker lists: the families the window found installed (or why it could not say),
 * and the catalog, each with the faces a download brings.
 */
export async function fontFamilies(
  library: Pick<FontLibrary, "catalog">,
  installed: InstalledFontsHolder,
): Promise<FontFamilies> {
  const result = await installed.get();
  return {
    installed: result?.ok === true ? installedFamilies(result) : [],
    installedError:
      result === null
        ? "The window did not list the installed fonts in time."
        : result.ok
          ? null
          : result.message,
    google: [...library.catalog.values()].map((entry) => ({
      family: entry.family,
      faces: sortedFaces(servedFaces(entry)),
    })),
  };
}

/** Every face of the cache, as the canvas registers them. */
export function cachedFaces(families: readonly CachedFamily[]): CachedFontFace[] {
  return families.flatMap(({ family, faces }) =>
    faces.map(({ weight, style, hash }) => ({ family, weight, style, src: `font://${hash}` })),
  );
}
