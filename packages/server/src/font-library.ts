import { type FontFaceStyle, fontFamilyKey, isGoogleFamilyName } from "@opendesign/core";
import { type AddedFamily, type FontFailure, fontFailure, sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import {
  type AtomicWriteOps,
  errorMessage,
  type WriteResult,
  writeFileAtomic,
} from "./atomic-write.ts";
import { withLock } from "./file-lock.ts";
import {
  type CachedFace,
  type CachedFamily,
  FONT_INDEX_FILE,
  FONT_INDEX_VERSION,
  type FontType,
  isFontWeight,
  MAX_FONT_FILE_BYTES,
  readFontIndex,
} from "./font-cache.ts";
import { GOOGLE_FONTS_CATALOG } from "./google-fonts-catalog.ts";

/**
 * The Google Fonts cache on disk (#70, #136): one file per face in `folder`, named by the
 * SHA-256 of its bytes, and `index.json`, which says which family and face each file is. Per app,
 * not per document, like images. A family is downloaded when it is asked for by name, or when a
 * style names it (`createFontService`), all its faces at once, from the CSS API of Google Fonts
 * (no key): the files then work offline.
 */

/** A family of the catalog the app ships: the faces Google Fonts has of it. */
export type CatalogFamily = { family: string; faces: FontFaceStyle[] };

export type FontLibrary = {
  readonly folder: string;
  /** The families that can be downloaded, by family key (`fontFamilyKey`). */
  readonly catalog: ReadonlyMap<string, CatalogFamily>;
  /** Every cached family, in the order they were added. */
  families(): CachedFamily[];
  /** The cached family named `family`, in any case. */
  find(family: string): CachedFamily | undefined;
  /** The face whose file is `hash`. */
  get(hash: string): CachedFace | undefined;
  /** The bytes of `hash`, checked against it: `null` when missing or damaged. */
  read(hash: string): Promise<Uint8Array | null>;
  /**
   * Downloads every face of Google Fonts family `name` (any case) the CSS API serves
   * (`servedFaces`) into the cache, unless it is there already. Two calls for one family share one download. Never throws.
   */
  add(name: string): Promise<AddedFamily | FontFailure>;
  /** Calls `listener` after each family added, or forgotten because a file of it is damaged. */
  onChange(listener: () => void): void;
  /** Waits for the families being added and the index writes. */
  settled(): Promise<void>;
};

const HASH = /^[0-9a-f]{64}$/;

/** The CSS API that answers with a family's `@font-face` rules. */
export const GOOGLE_FONTS_CSS_URL = "https://fonts.googleapis.com/css2";
/** Where the font files of that CSS are: no file is downloaded from anywhere else. */
export const GOOGLE_FONTS_FILE_ORIGIN = "https://fonts.gstatic.com";
/** The longest one request may take: the CSS, or one face's file. */
export const FONT_DOWNLOAD_TIMEOUT_MS = 30_000;
/** The largest CSS answer read. */
const MAX_CSS_BYTES = 1024 * 1024;
/** How many families `unknown-family` suggests. */
const SUGGESTIONS = 5;

export type OpenFontLibraryOptions = {
  /** The families that can be downloaded: the catalog the app ships unless given. */
  catalog?: ReadonlyMap<string, CatalogFamily>;
  /** The CSS API; tests and the smoke test give a local stand-in. */
  cssUrl?: string;
  /** The origins font files may come from. */
  fileOrigins?: readonly string[];
  /** See `FONT_DOWNLOAD_TIMEOUT_MS`. */
  timeoutMs?: number;
  ops?: AtomicWriteOps;
  warn?: (message: string) => void;
};

/** Reads the catalog's text: one family per line, `Name:400,400i,700`. Bad lines are left out. */
export function parseCatalog(text: string): Map<string, CatalogFamily> {
  const catalog = new Map<string, CatalogFamily>();
  for (const line of text.split("\n")) {
    const [family = "", list = ""] = line.split(":");
    if (!isGoogleFamilyName(family)) continue;
    const faces: FontFaceStyle[] = [];
    for (const face of list.split(",")) {
      const match = /^(\d{1,4})(i?)$/.exec(face);
      const weight = Number(match?.[1]);
      if (match === null || !isFontWeight(weight)) continue;
      faces.push({ weight, style: match[2] === "i" ? "italic" : "normal" });
    }
    if (faces.length > 0) catalog.set(fontFamilyKey(family), { family, faces });
  }
  return catalog;
}

let shippedCatalog: Map<string, CatalogFamily> | undefined;
/** The catalog the app ships, read once. */
export function googleCatalog(): ReadonlyMap<string, CatalogFamily> {
  shippedCatalog ??= parseCatalog(GOOGLE_FONTS_CATALOG);
  return shippedCatalog;
}

/** The type a font file's first bytes say, or `undefined` when they are no font. */
export function fontType(bytes: Uint8Array): FontType | undefined {
  if (bytes.length < 12) return undefined;
  const tag = String.fromCodePoint(...bytes.subarray(0, 4));
  if (tag === "\0\x01\0\0" || tag === "true") return "font/ttf";
  if (tag === "OTTO") return "font/otf";
  if (tag === "wOFF") return "font/woff";
  if (tag === "wOF2") return "font/woff2";
  return undefined;
}

/** The weights the CSS API serves a static file for: 1 and 1000 exist only on a variable axis. */
const MIN_SERVED_WEIGHT = 100;
const MAX_SERVED_WEIGHT = 900;

/**
 * The faces of `family` the CSS API serves (it leaves weights 1 and 1000 out of its answer, as with
 * Nunito or Sofia Sans): those asked for and expected back.
 */
export function servedFaces(family: CatalogFamily): FontFaceStyle[] {
  return family.faces.filter(
    (face) => face.weight >= MIN_SERVED_WEIGHT && face.weight <= MAX_SERVED_WEIGHT,
  );
}

/**
 * The CSS API's URL for every face of `family` it serves (`servedFaces`): `ital,wght@0,400;1,700`,
 * sorted as the API wants. A family name is letters, digits and spaces (`isGoogleFamilyName`):
 * spaces become `+`.
 */
export function cssRequestUrl(cssUrl: string, family: CatalogFamily): string {
  const tuples = servedFaces(family)
    .map((face) => [face.style === "italic" ? 1 : 0, face.weight] as const)
    .toSorted((a, b) => a[0] - b[0] || a[1] - b[1])
    .map(([italic, weight]) => `${italic},${weight}`);
  return `${cssUrl}?family=${family.family.replaceAll(" ", "+")}:ital,wght@${tuples.join(";")}`;
}

/** One `@font-face` rule of the CSS API's answer. */
export type FaceRule = FontFaceStyle & { url: string };

/**
 * The `@font-face` rules of a CSS API answer: `undefined` if one is not as expected (a style,
 * weight or `src` missing, a `unicode-range`, two rules for one face). Never throws.
 */
export function readFaceRules(css: string): FaceRule[] | undefined {
  const rules: FaceRule[] = [];
  const blocks = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)];
  if (blocks.length === 0) return undefined;
  for (const [, body = ""] of blocks) {
    const declarations = new Map<string, string>();
    for (const part of body.split(";")) {
      const colon = part.indexOf(":");
      if (colon < 0) continue;
      declarations.set(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim());
    }
    if (declarations.has("unicode-range")) return undefined;
    const style = declarations.get("font-style");
    const weight = Number(declarations.get("font-weight"));
    const url = /^url\(\s*['"]?([^'")\s]+)['"]?\s*\)/.exec(declarations.get("src") ?? "")?.[1];
    if ((style !== "normal" && style !== "italic") || !isFontWeight(weight) || url === undefined) {
      return undefined;
    }
    if (rules.some((rule) => rule.weight === weight && rule.style === style)) return undefined;
    rules.push({ weight, style, url });
  }
  return rules;
}

/**
 * Opens the cache in `folder`, created if missing. Removes the temporary files of writes that never
 * finished. A family of the index with a face whose file is missing is forgotten: asked again, it
 * is downloaded again.
 */
export async function openFontLibrary(
  folder: string,
  options: OpenFontLibraryOptions = {},
): Promise<FontLibrary> {
  const warn = options.warn ?? ((message) => console.error(message));
  const catalog = options.catalog ?? googleCatalog();
  const cssUrl = options.cssUrl ?? GOOGLE_FONTS_CSS_URL;
  const fileOrigins = options.fileOrigins ?? [GOOGLE_FONTS_FILE_ORIGIN];
  const timeoutMs = options.timeoutMs ?? FONT_DOWNLOAD_TIMEOUT_MS;
  await fs.mkdir(folder, { recursive: true });
  const indexPath = join(folder, FONT_INDEX_FILE);
  const names = await fs.readdir(folder);
  await Promise.all(
    names
      .filter((name) => name.startsWith(".") && name.endsWith(".tmp"))
      .map((name) => fs.rm(join(folder, name), { force: true }).catch(() => undefined)),
  );

  /** By family key. */
  const families = new Map<string, CachedFamily>();
  const present = new Set(names.filter((name) => HASH.test(name)));
  const indexed = await readFontIndex(indexPath);
  for (const family of indexed ?? []) {
    if (family.faces.every((face) => present.has(face.hash))) {
      families.set(fontFamilyKey(family.family), family);
    }
  }
  const byHash = new Map<string, CachedFace>();
  const reindex = () => {
    byHash.clear();
    for (const family of families.values()) {
      for (const face of family.faces) byHash.set(face.hash, face);
    }
  };
  reindex();
  /** Families this instance found damaged: another instance's index never brings them back. */
  const damaged = new Set<string>();

  const listeners: (() => void)[] = [];
  let indexWrites: Promise<WriteResult> = Promise.resolve({ ok: true });
  /**
   * Writes the index while holding the lock other instances of the app take for theirs, merged with
   * the one on disk: a family another instance added meanwhile, whose files are all there, is kept
   * and joins this one's. Resolves with the write's result.
   */
  const writeIndex = () => {
    indexWrites = indexWrites.then(async () => {
      let adopted = false;
      const written = await withLock(indexPath, async () => {
        adopted = await adoptFamilies(families, damaged, folder, indexPath);
        if (adopted) reindex();
        const text = `${JSON.stringify({ version: FONT_INDEX_VERSION, families: [...families.values()] }, null, 2)}\n`;
        return writeFileAtomic(indexPath, text, options.ops);
      });
      if (!written.ok) warn(`Could not write the font cache's index: ${written.message}`);
      if (adopted) for (const listener of listeners) listener();
      return written;
    });
    return indexWrites;
  };
  if (indexed === null || families.size !== indexed.length) await writeIndex();

  /** The downloads running, by family key. */
  const adding = new Map<string, Promise<AddedFamily | FontFailure>>();

  /**
   * Forgets the families with a face in file `hash`, found missing or damaged: asked again, they
   * are downloaded again.
   */
  const forget = (hash: string) => {
    const lost = [...families].filter(([, family]) => family.faces.some((f) => f.hash === hash));
    if (lost.length === 0) return;
    for (const [key, family] of lost) {
      families.delete(key);
      damaged.add(key);
      warn(`A file of font family \`${family.family}\` is missing or damaged: it is forgotten.`);
    }
    reindex();
    void writeIndex();
    for (const listener of listeners) listener();
  };

  const read = async (hash: string): Promise<Uint8Array | null> => {
    if (!HASH.test(hash) || !byHash.has(hash)) return null;
    let bytes: Uint8Array | null;
    try {
      bytes = new Uint8Array(await fs.readFile(join(folder, hash)));
    } catch {
      bytes = null;
    }
    if (bytes !== null && sha256(bytes) === hash) return bytes;
    forget(hash);
    return null;
  };

  /** Whether every file of `family` is there and undamaged; a damaged one forgets it. */
  const intact = async (family: CachedFamily) => {
    const files = await Promise.all(family.faces.map((face) => read(face.hash)));
    return files.every((bytes) => bytes !== null);
  };

  /** GET `url`, no redirect, cut past `limit` bytes; a failure says what went wrong. */
  const download = async (url: string, limit: number): Promise<Uint8Array | FontFailure> => {
    let response: Response;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      response = await fetch(url, { redirect: "error", signal });
    } catch (error) {
      return fontFailure(
        "download-failed",
        `\`${url}\` could not be reached: ${errorMessage(error)}`,
      );
    }
    if (!response.ok || response.body === null) {
      return fontFailure("download-failed", `\`${url}\` answered ${response.status}.`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) {
          await response.body.cancel().catch(() => undefined);
          return fontFailure("download-failed", `\`${url}\` is larger than ${limit} bytes.`);
        }
        chunks.push(chunk);
      }
    } catch (error) {
      return fontFailure("download-failed", `\`${url}\` was cut: ${errorMessage(error)}`);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };

  /**
   * How many adds running hold each file: a failed add removes the files it wrote, but never one
   * another add holds, or one of a cached family.
   */
  const claims = new Map<string, number>();
  const release = (hash: string) => {
    const left = (claims.get(hash) ?? 1) - 1;
    if (left === 0) claims.delete(hash);
    else claims.set(hash, left);
  };

  /**
   * Downloads one face's file and keeps it; its `CachedFace`, or why not. The file is claimed in
   * `held` (released by the caller), and listed in `wrote` when this call wrote it.
   */
  const downloadFace = async (
    rule: FaceRule,
    held: string[],
    wrote: string[],
  ): Promise<CachedFace | FontFailure> => {
    let url: URL;
    try {
      url = new URL(rule.url);
    } catch {
      return fontFailure(
        "download-failed",
        `The font server gave an invalid URL: \`${rule.url}\`.`,
      );
    }
    if (!fileOrigins.includes(url.origin)) {
      return fontFailure("download-failed", `The font server sent a file from \`${url.origin}\`.`);
    }
    const bytes = await download(url.href, MAX_FONT_FILE_BYTES);
    if (!(bytes instanceof Uint8Array)) return bytes;
    const type = fontType(bytes);
    if (type === undefined) {
      return fontFailure("download-failed", `\`${url.href}\` is not a font file.`);
    }
    const hash = sha256(bytes);
    claims.set(hash, (claims.get(hash) ?? 0) + 1);
    held.push(hash);
    if (!(await holds(join(folder, hash), hash))) {
      const written = await writeFileAtomic(join(folder, hash), bytes, options.ops);
      if (!written.ok) {
        return fontFailure("storage-failed", `A font file could not be saved: ${written.message}`);
      }
      wrote.push(hash);
    }
    return { weight: rule.weight, style: rule.style, hash, type };
  };

  /** Downloads `entry`; on failure, removes the files it wrote that nothing else uses. */
  const addNow = async (entry: CatalogFamily): Promise<AddedFamily | FontFailure> => {
    const held: string[] = [];
    const wrote: string[] = [];
    const added = await fetchFamily(entry, held, wrote);
    for (const hash of held) release(hash);
    if (!added.ok && wrote.length > 0) {
      // Under the index's lock: another instance may have cached a family with one of these files.
      await withLock(indexPath, async () => {
        const indexedHashes = new Set(
          ((await readFontIndex(indexPath)) ?? []).flatMap((each) => each.faces.map((f) => f.hash)),
        );
        const unused = wrote.filter(
          (hash) => !byHash.has(hash) && !claims.has(hash) && !indexedHashes.has(hash),
        );
        await Promise.all(
          unused.map((hash) => fs.rm(join(folder, hash), { force: true }).catch(() => undefined)),
        );
        return { ok: true };
      });
    }
    return added;
  };

  /** Downloads every face of `entry` and keeps the family, once the index says so. */
  const fetchFamily = async (
    entry: CatalogFamily,
    held: string[],
    wrote: string[],
  ): Promise<AddedFamily | FontFailure> => {
    const expected = servedFaces(entry);
    if (expected.length === 0) {
      return fontFailure(
        "download-failed",
        `Google Fonts serves no static file of \`${entry.family}\`: its weights exist only on a variable axis.`,
      );
    }
    const css = await download(cssRequestUrl(cssUrl, entry), MAX_CSS_BYTES);
    if (!(css instanceof Uint8Array)) return css;
    const rules = readFaceRules(new TextDecoder().decode(css));
    if (rules === undefined || !sameFaces(rules, expected)) {
      return fontFailure(
        "download-failed",
        `The font server's answer for \`${entry.family}\` is not the CSS expected` +
          (rules === undefined ? "." : ": it does not have every face asked for."),
      );
    }
    const faces: CachedFace[] = [];
    for (const rule of rules) {
      // oxlint-disable-next-line no-await-in-loop -- one file at a time: a family has a few dozen
      const face = await downloadFace(rule, held, wrote);
      if ("ok" in face) return face;
      faces.push(face);
    }
    faces.sort(
      (a, b) => a.weight - b.weight || (a.style === b.style ? 0 : a.style === "italic" ? 1 : -1),
    );
    const key = fontFamilyKey(entry.family);
    const family: CachedFamily = { family: entry.family, faces };
    families.set(key, family);
    damaged.delete(key);
    reindex();
    const written = await writeIndex();
    if (!written.ok) {
      // Not in the index, the family would be gone at the next start: it is not kept now either.
      if (families.get(key) === family) families.delete(key);
      reindex();
      return fontFailure(
        "storage-failed",
        `The font cache's index could not be saved: ${written.message}`,
      );
    }
    for (const listener of listeners) listener();
    return { ok: true, family: entry.family, faces: faces.map(styleOf), downloaded: true };
  };

  /** The cached family if its files are intact, else downloaded. */
  const addFamily = async (entry: CatalogFamily): Promise<AddedFamily | FontFailure> => {
    const cached = families.get(fontFamilyKey(entry.family));
    if (cached !== undefined && (await intact(cached))) {
      return {
        ok: true,
        family: cached.family,
        faces: cached.faces.map(styleOf),
        downloaded: false,
      };
    }
    return addNow(entry);
  };

  return {
    folder,
    catalog,
    families: () => [...families.values()],
    find: (family) => families.get(fontFamilyKey(family)),
    get: (hash) => byHash.get(hash),
    read,
    add(name) {
      const key = fontFamilyKey(name.trim());
      const entry = catalog.get(key);
      if (entry === undefined) return Promise.resolve(unknownFamily(name, catalog));
      const running = adding.get(key);
      if (running !== undefined) return running;
      const added = addFamily(entry).finally(() => adding.delete(key));
      adding.set(key, added);
      return added;
    },
    onChange(listener) {
      listeners.push(listener);
    },
    async settled() {
      for (;;) {
        const writes = indexWrites;
        // oxlint-disable-next-line no-await-in-loop -- waits again only for what started meanwhile
        await Promise.all([...adding.values(), writes]);
        if (adding.size === 0 && writes === indexWrites) return;
      }
    },
  };
}

/**
 * Adds to `families` those of the index on disk it lacks, written by another instance of the app,
 * when every file of theirs is there (checked against its hash for a family this instance found
 * damaged), in the order of the index. Whether any was.
 */
async function adoptFamilies(
  families: Map<string, CachedFamily>,
  damaged: Set<string>,
  folder: string,
  indexPath: string,
): Promise<boolean> {
  const found = await readFontIndex(indexPath);
  const others = (found ?? []).filter((family) => !families.has(fontFamilyKey(family.family)));
  const complete = await Promise.all(
    others.map(async (family) => {
      // A family found damaged here comes back only once its files are checked: repaired.
      const check = damaged.has(fontFamilyKey(family.family))
        ? (face: CachedFace) => holds(join(folder, face.hash), face.hash)
        : (face: CachedFace) =>
            fs.access(join(folder, face.hash)).then(
              () => true,
              () => false,
            );
      const there = await Promise.all(family.faces.map(check));
      return there.every(Boolean);
    }),
  );
  const adopted = others.filter((_, i) => complete[i] === true);
  for (const family of adopted) damaged.delete(fontFamilyKey(family.family));
  if (adopted.length === 0) return false;
  // In the order of the index on disk, then this instance's families it lacks.
  const ours = new Map(families);
  const take = new Set(adopted);
  families.clear();
  for (const family of found ?? []) {
    const key = fontFamilyKey(family.family);
    const own = ours.get(key);
    if (own !== undefined) {
      families.set(key, own);
      ours.delete(key);
    } else if (take.has(family)) families.set(key, family);
  }
  for (const [key, family] of ours) families.set(key, family);
  return true;
}

/** Whether the file at `path` holds the bytes whose SHA-256 is `hash`. */
async function holds(path: string, hash: string): Promise<boolean> {
  try {
    return sha256(new Uint8Array(await fs.readFile(path))) === hash;
  } catch {
    return false;
  }
}

/** Whether `rules` are exactly the faces `expected`, in any order. */
function sameFaces(rules: readonly FontFaceStyle[], expected: readonly FontFaceStyle[]): boolean {
  const wanted = new Set(expected.map(faceKey));
  return rules.length === wanted.size && rules.every((rule) => wanted.has(faceKey(rule)));
}

function faceKey(face: FontFaceStyle): string {
  return `${face.weight} ${face.style}`;
}

function styleOf(face: CachedFace): FontFaceStyle {
  return { weight: face.weight, style: face.style };
}

function unknownFamily(name: string, catalog: ReadonlyMap<string, CatalogFamily>): FontFailure {
  const key = fontFamilyKey(name.trim());
  const close =
    key === ""
      ? []
      : [...catalog.values()].filter((each) => fontFamilyKey(each.family).includes(key));
  const hint =
    close.length === 0
      ? ""
      : ` Families with that name in them: ${close
          .slice(0, SUGGESTIONS)
          .map((each) => `\`${each.family}\``)
          .join(", ")}.`;
  return fontFailure("unknown-family", `\`${name}\` is not a Google Fonts family.${hint}`);
}
