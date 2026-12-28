import { type ImageType, MAX_IMAGE_BYTES, readImageHeader } from "@opendesign/core";
import { sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import {
  type CachedFamily,
  FONT_INDEX_FILE,
  MAX_FONT_FILE_BYTES,
  readFontIndex,
} from "./font-cache.ts";
import type { ImageLibrary } from "./image-library.ts";

/** What a render page may show that is not in its HTML: images by hash, and fonts. */
export type RenderResources = {
  /** The image of SHA-256 `hash`, or `null` when there is none. Never throws. */
  image(hash: string): Promise<{ type: ImageType; bytes: Uint8Array } | null>;
  /** The downloaded font families, as they are now. Never throws. */
  families(): Promise<readonly CachedFamily[]>;
  /** The bytes of the font file of SHA-256 `hash`, or `null`. Never throws. */
  font(hash: string): Promise<Uint8Array | null>;
};

/** Nothing to show but the page: every image is missing, every font is an installed one. */
export const NO_RESOURCES: RenderResources = {
  image: async () => null,
  families: async () => [],
  font: async () => null,
};

const HASH = /^[0-9a-f]{64}$/;

export type Library = RenderResources & {
  /** Whether the image of SHA-256 `hash` is there and whole: what a render can show. */
  has(hash: string): Promise<boolean>;
};

/**
 * The images of `library` and the downloaded fonts of `fonts`, the app's folder of them, only read.
 * Each is read from the disk when asked, so what the app adds meanwhile is found, and checked
 * against its hash, so damaged bytes are never shown. A folder that is not there has none.
 */
export function renderResources(
  library: Pick<ImageLibrary, "folder" | "read">,
  fonts: string,
): Library {
  /** The images found whole, by hash: their size and times when they were. */
  const checked = new Map<string, string>();
  const image: Library["image"] = async (hash) => {
    const stats = await fileAt(join(library.folder, hash), MAX_IMAGE_BYTES);
    const bytes = stats === null ? null : await library.read(hash);
    if (bytes === null) return null;
    const header = readImageHeader(bytes);
    return header.ok ? { type: header.type, bytes } : null;
  };
  /** What a render would show: the file is read and checked, again only once it changed. */
  const whole = async (hash: string): Promise<boolean> => {
    const stats = await fileAt(join(library.folder, hash), MAX_IMAGE_BYTES);
    if (stats === null) return false;
    const stamp = `${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}`;
    if (checked.get(hash) === stamp) return true;
    const found = (await image(hash)) !== null;
    if (found) checked.set(hash, stamp);
    else checked.delete(hash);
    return found;
  };
  /** The checks asked for, one after the other: `lint` asks about every image of a design at once. */
  let checking: Promise<unknown> = Promise.resolve();
  return {
    image: async (hash) => (HASH.test(hash) ? image(hash) : null),
    families: async () => (await readFontIndex(join(fonts, FONT_INDEX_FILE))) ?? [],
    font: (hash) => readFont(fonts, hash),
    has(hash) {
      if (!HASH.test(hash)) return Promise.resolve(false);
      const answer = checking.then(() => whole(hash));
      checking = answer;
      return answer;
    },
  };
}

/** What is known of the file at `path`, or `null` when it is no file or is larger than `limit`. */
async function fileAt(path: string, limit: number) {
  const stats = await fs.stat(path).catch(() => null);
  return stats?.isFile() === true && stats.size <= limit ? stats : null;
}

/** The bytes of the font file `hash` of `folder`, or `null` unless they are that hash's. */
async function readFont(folder: string, hash: string): Promise<Uint8Array | null> {
  const path = join(folder, hash);
  if (!HASH.test(hash) || (await fileAt(path, MAX_FONT_FILE_BYTES)) === null) return null;
  const bytes = await fs.readFile(path).catch(() => null);
  return bytes !== null && sha256(bytes) === hash ? new Uint8Array(bytes) : null;
}
