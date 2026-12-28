import {
  assetHash,
  type Document,
  fontFamilyKey,
  fontFamilyList,
  fontFamilyValues,
  listAssetReferences,
  openDocument,
} from "@opendesign/core";
import { sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { join, relative } from "node:path";
import { isLibraryFolder } from "./assets-folder.ts";
import { errorMessage, writeFileAtomic } from "./atomic-write.ts";
import { withLock } from "./file-lock.ts";
import { readTextFile } from "./files.ts";
import {
  type CachedFamily,
  FONT_INDEX_FILE,
  FONT_INDEX_VERSION,
  readFontIndex,
} from "./font-cache.ts";
import { libraryFiles, openImageLibrary } from "./image-library.ts";
import { designsIn } from "./workspace.ts";

/**
 * What designs use that is not in them (#270): images and downloaded fonts, kept apart by the app and
 * by each project of a remote server. `null`: that kind is left as it is.
 */
export type Resources = { assets: string | null; fonts: string | null };

export type Copied = {
  designs: number;
  /** Used, and there now: those that were already count too. */
  images: number;
  families: string[];
  /** Used by a design and in neither place: what it shows in their place. */
  missing: { design: string; hash: string }[];
  /** Files that no design could be read from: what they use is unknown. */
  unread: { design: string; message: string }[];
};

/**
 * Copies what the designs of `folder` use from `from` to `to`, and nothing else that is there: a
 * library may hold what is no one else's to see. Changes no design and deletes nothing, so it may be
 * run again. Throws when a folder cannot be used.
 */
export async function copyResources(
  folder: string,
  from: Resources,
  to: Resources,
): Promise<Copied> {
  const copied: Copied = { designs: 0, images: 0, families: [], missing: [], unread: [] };
  /** The designs that use each image. */
  const images = new Map<string, string[]>();
  const families = new Set<string>();
  for (const path of (await designsIn(folder)).toSorted()) {
    const design = relative(folder, path);
    // oxlint-disable-next-line no-await-in-loop -- one design in memory at a time
    const read = await readTextFile(path);
    const opened = read.ok ? openDocument(read.text) : read;
    if (!opened.ok) {
      copied.unread.push({ design, message: opened.message });
      continue;
    }
    copied.designs++;
    for (const src of listAssetReferences(opened.document)) {
      const hash = assetHash(src);
      if (hash !== undefined) images.set(hash, [...(images.get(hash) ?? []), design]);
    }
    for (const family of familiesOf(opened.document)) families.add(family);
  }
  if (from.assets !== null && to.assets !== null) {
    await copyImages(images, from.assets, to.assets, copied);
  }
  if (from.fonts !== null && to.fonts !== null) {
    copied.families = await copyFonts(families, from.fonts, to.fonts);
  }
  return copied;
}

/** The families `doc` names, by key: fallbacks too, which may be what shows. */
function familiesOf(doc: Document): Set<string> {
  const keys = new Set<string>();
  const add = (value: string | undefined) => {
    if (value === undefined) return;
    for (const literal of fontFamilyValues(doc, value)) {
      for (const { name } of fontFamilyList(literal) ?? []) keys.add(fontFamilyKey(name));
    }
  };
  for (const node of Object.values(doc.nodes)) {
    add(node.styles["font-family"]);
    if (node.type !== "Text") continue;
    for (const { styles } of node.ranges ?? []) add(styles["font-family"]);
  }
  for (const token of Object.values(doc.tokens.items)) {
    if (token.type === "fontFamily") for (const value of Object.values(token.values)) add(value);
  }
  return keys;
}

async function readable(folder: string): Promise<void> {
  await fs.access(folder).catch((error: unknown) => {
    throw new Error(`Cannot read ${folder}: ${errorMessage(error)}`);
  });
}

async function copyImages(
  images: ReadonlyMap<string, readonly string[]>,
  from: string,
  to: string,
  copied: Copied,
): Promise<void> {
  // Before anything is written in either: a mistyped folder is said, not filled.
  await readable(from);
  if (!(await isLibraryFolder(to))) {
    throw new Error(`${to} holds other files, and no image library: give an empty folder.`);
  }
  const source = libraryFiles(from);
  const library = await openImageLibrary(to);
  for (const [hash, designs] of images) {
    // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
    if ((await library.read(hash)) === null) {
      // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
      const bytes = await source.read(hash);
      if (bytes === null) {
        for (const design of designs) copied.missing.push({ design, hash });
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
      const added = await library.add(bytes);
      if (!added.ok) throw new Error(`The image ${hash} was not copied: ${added.message}`);
    }
    copied.images++;
  }
  await library.settled();
}

/** Copies the downloaded families of `wanted`, and gives their names. The faces there already stay. */
async function copyFonts(wanted: ReadonlySet<string>, from: string, to: string): Promise<string[]> {
  const index = await readFontIndex(join(from, FONT_INDEX_FILE));
  // An app that downloaded no font has none.
  const cached = index ?? [];
  if (index === null) await readable(from);
  const used = cached.filter(({ family }) => wanted.has(fontFamilyKey(family)));
  if (used.length === 0) return [];
  await fs.mkdir(to, { recursive: true });
  const at = join(to, FONT_INDEX_FILE);
  // Before anything is written: a file of that name that is something else is not written over.
  if ((await readFontIndex(at)) === null && (await fs.lstat(at).catch(() => null)) !== null) {
    throw new Error(`${at} is no list of fonts: give another folder.`);
  }
  for (const { family, faces } of used) {
    for (const { hash } of faces) {
      // oxlint-disable-next-line no-await-in-loop -- one file in memory at a time
      const bytes = await fs.readFile(join(from, hash)).catch(() => null);
      if (bytes === null || sha256(bytes) !== hash) {
        throw new Error(`A file of the font ${family} is missing or damaged in ${from}.`);
      }
      // oxlint-disable-next-line no-await-in-loop -- one file in memory at a time
      const written = await writeFileAtomic(join(to, hash), bytes);
      if (!written.ok) throw new Error(`The font ${family} was not copied: ${written.message}`);
    }
  }
  const written = await withLock(at, async () => {
    const families = new Map<string, CachedFamily>();
    for (const { family, faces } of [...((await readFontIndex(at)) ?? []), ...used]) {
      const there = families.get(fontFamilyKey(family))?.faces ?? [];
      const added = faces.filter(
        ({ weight, style }) => !there.some((one) => one.weight === weight && one.style === style),
      );
      families.set(fontFamilyKey(family), { family, faces: [...there, ...added] });
    }
    const text = JSON.stringify(
      { version: FONT_INDEX_VERSION, families: [...families.values()] },
      null,
      2,
    );
    return writeFileAtomic(at, `${text}\n`);
  });
  if (!written.ok) throw new Error(`The fonts were not copied: ${written.message}`);
  return used.map(({ family }) => family);
}
