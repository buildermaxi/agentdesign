import { type ImageType, isImageType } from "./image-header.ts";

/**
 * What the Library screen shows (#71, #52): the images of the
 * library, the known files that use them, and what "Delete unused" would delete. Computed by the
 * main process, which alone reads the library and the record of who uses what; sent to the
 * renderer, which validates it like any message.
 */
export type LibraryReport = {
  /**
   * False when the record of which file uses which image is lost or unreadable: then nothing
   * counts as unused and "Delete unused" is refused.
   */
  known: boolean;
  images: LibraryImage[];
  /** Every known file, as last recorded. */
  files: LibraryFile[];
  /**
   * The images "Delete unused" would delete: used by no known file that still exists, nor by the
   * open document (saved or not), nor by a transaction an agent has open. Empty when `known` is false.
   */
  unused: string[];
};

export type LibraryImage = {
  /** The SHA-256 of its bytes: its `asset://` reference names it. */
  hash: string;
  type: ImageType;
  bytes: number;
  width: number;
  height: number;
  /** When it was added, as an ISO 8601 date. */
  added: string;
  /** The known files that reference it, as last recorded (a vanished one included). */
  usedBy: string[];
  /** The open document uses it (saved or not), or a transaction an agent has open does. */
  inWindow: boolean;
};

export type LibraryFile = {
  path: string;
  /**
   * The file is no longer where it was recorded: its images count as unused, and it is forgotten
   * when a cleanup is confirmed. A file the app cannot check (no permission) is not vanished.
   */
  vanished: boolean;
};

/** The most images a report lists, and the most hashes a cleanup names. */
export const MAX_LIBRARY_IMAGES = 1_000_000;
/** The most known files a report lists. */
export const MAX_LIBRARY_FILES = 1_000_000;
/** The longest path of a known file. */
export const MAX_LIBRARY_PATH_LENGTH = 32_768;

const HASH = /^[0-9a-f]{64}$/;

export function isLibraryHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}

export function isLibraryPath(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= MAX_LIBRARY_PATH_LENGTH;
}

/** `value` read as a list of at most `max` items that pass `check`, or `undefined`. */
export function readCheckedList<T>(
  value: unknown,
  max: number,
  check: (item: unknown) => item is T,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const items: T[] = [];
  // Indexed, not `every`: a hole in the array is an item that is no `T`.
  for (let index = 0; index < value.length; index++) {
    const item: unknown = value[index];
    if (!check(item)) return undefined;
    items.push(item);
  }
  return items;
}

/** Validates a report from the main process; `undefined` when it is not one. */
export function readLibraryReport(value: unknown): LibraryReport | undefined {
  if (!isRecord(value) || !hasExactly(value, ["known", "images", "files", "unused"])) {
    return undefined;
  }
  const { known, images, files, unused } = value;
  if (typeof known !== "boolean") return undefined;
  if (!Array.isArray(images) || images.length > MAX_LIBRARY_IMAGES) return undefined;
  const readImages: LibraryImage[] = [];
  for (const image of images) {
    const read = readLibraryImage(image);
    if (read === undefined) return undefined;
    readImages.push(read);
  }
  if (!Array.isArray(files) || files.length > MAX_LIBRARY_FILES) return undefined;
  const readFiles: LibraryFile[] = [];
  for (const file of files) {
    if (!isRecord(file) || !hasExactly(file, ["path", "vanished"])) return undefined;
    if (!isLibraryPath(file.path) || typeof file.vanished !== "boolean") return undefined;
    readFiles.push({ path: file.path, vanished: file.vanished });
  }
  const readUnused = readCheckedList(unused, MAX_LIBRARY_IMAGES, isLibraryHash);
  if (readUnused === undefined) return undefined;
  return { known, images: readImages, files: readFiles, unused: readUnused };
}

function readLibraryImage(value: unknown): LibraryImage | undefined {
  const keys = ["hash", "type", "bytes", "width", "height", "added", "usedBy", "inWindow"];
  if (!isRecord(value) || !hasExactly(value, keys)) return undefined;
  const { hash, type, bytes, width, height, added, usedBy, inWindow } = value;
  if (!isLibraryHash(hash) || !isImageType(type)) return undefined;
  if (!isSize(bytes) || !isSize(width) || !isSize(height)) return undefined;
  if (typeof added !== "string" || added.length > 64 || Number.isNaN(Date.parse(added))) {
    return undefined;
  }
  const users = readCheckedList(usedBy, MAX_LIBRARY_FILES, isLibraryPath);
  if (users === undefined || typeof inWindow !== "boolean") return undefined;
  return { hash, type, bytes, width, height, added, usedBy: users, inWindow };
}

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
