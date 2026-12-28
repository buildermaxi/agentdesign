import { assetHash, type Document, listAssetReferences, openDocument } from "@opendesign/core";
import { checkImage, MAX_IMAGE_BYTES, sha256 } from "@opendesign/mcp";
import { basename, dirname, join } from "node:path";
import type { CreateResult } from "./atomic-write.ts";
import type { ImageLibrary } from "./image-library.ts";
import { openZip, writeZip, type ZipEntry, type ZipLimits, type ZipReader } from "./zip.ts";

/**
 * Bundles (#71): a design and only the images it
 * uses, in one `.opendesign.zip`. The layout is fixed: `design.opendesign` (the document's JSON, as
 * the window has it and saved, #237) and `images/<sha256>` (each image's bytes, named by their
 * hash), nothing else. A bundle is
 * outside input: its paths are never used as paths, its sizes are bounded, its images are sniffed
 * like any other and each is kept only under the hash of its actual bytes.
 */

export const BUNDLE_EXTENSION = ".opendesign.zip";
export const BUNDLE_DESIGN = "design.opendesign";
const IMAGE_ENTRY = /^images\/([0-9a-f]{64})$/;

const GIB = 1024 * 1024 * 1024;
/**
 * What a bundle may hold: a design of at most `maxDesignBytes` and its images, each within the
 * library's limits. Export refuses what opening would refuse.
 */
export type BundleLimits = ZipLimits & { maxDesignBytes: number };
export const BUNDLE_LIMITS: BundleLimits = {
  maxFileBytes: 2 * GIB,
  maxEntries: 10_000,
  maxTotalBytes: 2 * GIB,
  maxDesignBytes: 64 * 1024 * 1024,
};

export type BundleFailureReason =
  | "unreadable"
  | "invalid-bundle"
  | "unsupported"
  | "too-large"
  | "invalid-document"
  | "invalid-image"
  | "storage-failed"
  | "write-failed"
  | "canceled";
export type BundleFailure = { ok: false; reason: BundleFailureReason; message: string };

function failure(reason: BundleFailureReason, message: string): BundleFailure {
  return { ok: false, reason, message };
}

/** The bundle's path for a design at `designPath`: its name, `.opendesign.zip` for `.opendesign`. */
export function bundlePathFor(designPath: string): string {
  const name = basename(designPath).replace(/\.opendesign$/i, "");
  return join(dirname(designPath), `${name}${BUNDLE_EXTENSION}`);
}

/** Whether `path` names a bundle (or any zip, which is then read as one). */
export function isBundlePath(path: string): boolean {
  return /\.zip$/i.test(path);
}

/** Where a bundle's design is extracted: next to it, its name without `.opendesign.zip`. */
export function designPathFor(bundlePath: string): string {
  const name = basename(bundlePath).replace(/(\.opendesign)?\.zip$/i, "");
  return join(dirname(bundlePath), `${name === "" ? "Untitled" : name}.opendesign`);
}

/** The references of `document`, as hashes. */
function designHashes(document: Document): Set<string> {
  const hashes = new Set<string>();
  for (const src of listAssetReferences(document)) {
    const hash = assetHash(src);
    if (hash !== undefined) hashes.add(hash);
  }
  return hashes;
}

/** Where a bundle is written. `confirmed`: a dialog named that file, so it may be replaced. */
export type BundleTarget = { path: string; confirmed: boolean };

/**
 * The file that choosing `chosen` writes. A name without `.zip` gets `.opendesign.zip`, and that
 * file, which no dialog asked about, is never replaced.
 */
export function bundleTarget(chosen: string): BundleTarget {
  const confirmed = isBundlePath(chosen);
  return { path: confirmed ? chosen : `${chosen}${BUNDLE_EXTENSION}`, confirmed };
}

export type ExportResult =
  | { ok: true; path: string; images: number; missing: string[] }
  | { ok: false; message: string };

/**
 * Writes the bundle of the design `text` at `target` (`bundleTarget`): the text as given, and
 * each image it references that the library holds, checked against its hash. Those it does not
 * hold (or holds damaged) are left out and listed in `missing`: the design shows them as missing
 * already. What opening would refuse (`limits`) is refused here.
 */
export async function exportBundle(
  text: string,
  library: ImageLibrary,
  { path, confirmed }: BundleTarget,
  limits: BundleLimits = BUNDLE_LIMITS,
): Promise<ExportResult> {
  const opened = openDocument(text);
  if (!opened.ok) return { ok: false, message: "The file is not a design the app can open." };
  const designBytes = new TextEncoder().encode(text);
  if (designBytes.byteLength > limits.maxDesignBytes) {
    return {
      ok: false,
      message: `The design holds ${designBytes.byteLength} bytes: a bundle holds at most ${limits.maxDesignBytes}.`,
    };
  }
  const present: string[] = [];
  const missing: string[] = [];
  let total = designBytes.byteLength;
  for (const hash of [...designHashes(opened.document)].toSorted()) {
    // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
    const bytes = await library.read(hash);
    if (bytes === null) {
      missing.push(hash);
      continue;
    }
    present.push(hash);
    total += bytes.byteLength;
  }
  if (present.length + 1 > limits.maxEntries) {
    return {
      ok: false,
      message: `The design uses ${present.length} images: a bundle holds at most ${limits.maxEntries - 1}.`,
    };
  }
  if (total > limits.maxTotalBytes) {
    return {
      ok: false,
      message: `The design and its images hold ${total} bytes: a bundle holds at most ${limits.maxTotalBytes}.`,
    };
  }
  const written = await writeZip(
    path,
    [
      { name: BUNDLE_DESIGN, deflate: true, bytes: async () => designBytes },
      ...present.map((hash) => ({
        name: `images/${hash}`,
        deflate: false,
        async bytes() {
          const bytes = await library.read(hash);
          if (bytes === null) throw new Error(`the image ${hash} could no longer be read`);
          return bytes;
        },
      })),
    ],
    { replace: confirmed, maxFileBytes: limits.maxFileBytes },
  );
  if (!written.ok) {
    return {
      ok: false,
      message: written.exists
        ? `${basename(path)} already exists, and is left as it is: pick it by name to replace it.`
        : written.message,
    };
  }
  return { ok: true, path, images: present.length, missing };
}

export type OpenBundleOptions = {
  library: ImageLibrary;
  /** Creates the design's file, never over anything (`createFileAtomic`). */
  createFile(path: string, text: string): Promise<CreateResult>;
  /**
   * Asks the human where to put the design, `suggested` being taken or not writable (`problem`
   * says why); `null` when they cancel.
   */
  chooseDestination(suggested: string, problem: string): Promise<string | null>;
};

/**
 * Opens the bundle at `path`: checks all of it first (layout, sizes, the design, each image's
 * bytes against its name, each image as an image), so a bad bundle writes nothing; then adds its
 * images to the library and writes the design next to the bundle (`designPathFor`), never over an
 * existing file: the human picks another place then. Gives the design's path, to open.
 */
export async function openBundle(
  path: string,
  options: OpenBundleOptions,
): Promise<{ ok: true; path: string } | BundleFailure> {
  const opened = await openZip(path, BUNDLE_LIMITS);
  if (!opened.ok) {
    const reason = opened.reason === "invalid-zip" ? "invalid-bundle" : opened.reason;
    return failure(reason, opened.message);
  }
  const zip = opened.zip;
  try {
    return await readBundle(zip, path, options);
  } finally {
    await zip.close();
  }
}

async function readBundle(
  zip: ZipReader,
  path: string,
  options: OpenBundleOptions,
): Promise<{ ok: true; path: string } | BundleFailure> {
  let design: ZipEntry | undefined;
  const images: [string, ZipEntry][] = [];
  for (const entry of zip.entries) {
    const image = IMAGE_ENTRY.exec(entry.name);
    if (entry.name === BUNDLE_DESIGN) design = entry;
    else if (image !== null) images.push([image[1] as string, entry]);
    else return failure("invalid-bundle", `It holds an unexpected entry, ${quote(entry.name)}.`);
  }
  if (design === undefined) return failure("invalid-bundle", `It holds no ${BUNDLE_DESIGN}.`);

  const read = await zip.read(design, BUNDLE_LIMITS.maxDesignBytes);
  if (!read.ok)
    return failure(read.reason === "too-large" ? "too-large" : "invalid-bundle", read.message);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  } catch {
    return failure("invalid-document", "Its design is not UTF-8 text.");
  }
  const document = openDocument(text);
  if (!document.ok) {
    return failure("invalid-document", `Its design cannot be opened: ${document.message}`);
  }
  const used = designHashes(document.document);
  for (const [hash] of images) {
    if (!used.has(hash)) {
      return failure(
        "invalid-bundle",
        `It holds the image ${hash}, which its design does not use.`,
      );
    }
  }

  // Every image checked before any is kept: a bundle refused writes nothing.
  for (const [hash, entry] of images) {
    // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
    const checked = await readImage(zip, hash, entry);
    if (!checked.ok) return checked;
  }
  for (const [hash, entry] of images) {
    // Read again: the file could have changed since. Checked again, then kept.
    // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
    const checked = await readImage(zip, hash, entry);
    if (!checked.ok) return checked;
    // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
    const added = await options.library.add(checked.bytes);
    if (!added.ok) return failure("storage-failed", added.message);
  }

  let destination = designPathFor(path);
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one destination after the other
    const created = await options.createFile(destination, text);
    if (created.ok) return { ok: true, path: destination };
    const problem = created.exists
      ? `${basename(destination)} already exists, and is left as it is.`
      : `${basename(destination)} could not be written (${created.message}).`;
    // oxlint-disable-next-line no-await-in-loop -- the human answers one question at a time
    const chosen = await options.chooseDestination(destination, problem);
    if (chosen === null) {
      return failure("canceled", "The design was not extracted: no place was picked for it.");
    }
    destination = chosen;
  }
}

async function readImage(
  zip: ZipReader,
  hash: string,
  entry: ZipEntry,
): Promise<{ ok: true; bytes: Uint8Array } | BundleFailure> {
  const read = await zip.read(entry, MAX_IMAGE_BYTES);
  if (!read.ok) {
    return failure(read.reason === "too-large" ? "too-large" : "invalid-bundle", read.message);
  }
  if (sha256(read.bytes) !== hash) {
    return failure("invalid-image", `The image ${hash}'s bytes do not match its name.`);
  }
  const checked = checkImage(read.bytes);
  if (!checked.ok) return failure("invalid-image", `The image ${hash}: ${checked.message}`);
  return { ok: true, bytes: read.bytes };
}

/** An entry's name as shown in a message: quoted, and cut if long. */
function quote(name: string): string {
  return JSON.stringify(name.length > 80 ? `${name.slice(0, 80)}…` : name);
}
