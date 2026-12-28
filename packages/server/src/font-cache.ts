import {
  type FontFaceStyle,
  fontFamilyKey,
  isGoogleFamilyName,
  MAX_FONT_WEIGHT,
  MIN_FONT_WEIGHT,
} from "@opendesign/core";
import * as fs from "node:fs/promises";

/**
 * What the Google Fonts cache on disk holds, and how a render page gets it: read by the app, which
 * fills the cache (`openFontLibrary` in `desktop`), and by the server, which only reads it.
 */

/** The file types a face may be, read from its first bytes. */
export type FontType = "font/ttf" | "font/otf" | "font/woff" | "font/woff2";

/** A face of the cache: its weight and style, and the file holding it, named by its SHA-256. */
export type CachedFace = FontFaceStyle & { hash: string; type: FontType };
export type CachedFamily = { family: string; faces: CachedFace[] };

/** The file of the cache's folder that says which family and face each other file is. */
export const FONT_INDEX_FILE = "index.json";
export const FONT_INDEX_VERSION = 1;
/** The largest face file kept: CJK families pass 10 MB a face. */
export const MAX_FONT_FILE_BYTES = 32 * 1024 * 1024;

const HASH = /^[0-9a-f]{64}$/;
const FONT_TYPES: ReadonlySet<string> = new Set([
  "font/ttf",
  "font/otf",
  "font/woff",
  "font/woff2",
]);

export function isFontWeight(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= MIN_FONT_WEIGHT &&
    (value as number) <= MAX_FONT_WEIGHT
  );
}

/** The families of the index at `path`, or `null` when unreadable. Bad entries are left out. */
export async function readFontIndex(path: string): Promise<CachedFamily[] | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path, "utf8"));
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== FONT_INDEX_VERSION ||
    !Array.isArray(parsed.families)
  ) {
    return null;
  }
  const families: CachedFamily[] = [];
  const keys = new Set<string>();
  for (const value of parsed.families) {
    if (!isRecord(value) || !isGoogleFamilyName(value.family) || !Array.isArray(value.faces)) {
      continue;
    }
    const faces = value.faces.map(readFace);
    const key = fontFamilyKey(value.family);
    if (faces.length === 0 || keys.has(key) || faces.some((face) => face === undefined)) continue;
    keys.add(key);
    families.push({ family: value.family, faces: faces as CachedFace[] });
  }
  return families;
}

export function readFace(value: unknown): CachedFace | undefined {
  if (!isRecord(value)) return undefined;
  const { weight, style, hash, type } = value;
  if (!isFontWeight(weight) || (style !== "normal" && style !== "italic")) return undefined;
  if (typeof hash !== "string" || !HASH.test(hash)) return undefined;
  if (typeof type !== "string" || !FONT_TYPES.has(type)) return undefined;
  return { weight, style, hash, type: type as FontType };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Where a render page finds a face of the cache, on its own origin. */
export const RENDER_FONT_PATH = "/fonts/";

/**
 * The font stylesheet of a render page: one `@font-face` per face of the cache, its file on the
 * page's own origin. Written from the cache's index, never from document content: family names are
 * letters, digits and spaces (`isGoogleFamilyName`), and hashes are hexadecimal. A face downloads
 * only when the page uses it.
 */
export function fontStylesheet(families: readonly CachedFamily[]): string {
  return families
    .flatMap(({ family, faces }) =>
      faces.map(
        ({ weight, style, hash }) =>
          `@font-face { font-family: "${family}"; font-style: ${style}; font-weight: ${weight}; ` +
          `src: url("${RENDER_FONT_PATH}${hash}"); }\n`,
      ),
    )
    .join("");
}
