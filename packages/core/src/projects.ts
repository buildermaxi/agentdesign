import { isLibraryHash, isLibraryPath, MAX_LIBRARY_PATH_LENGTH } from "./library.ts";

/**
 * What the Home screen lists (#166): every `.opendesign` file of the projects
 * folder and every file the app knows (opened, saved or created), each with what its card shows.
 * Computed by the main process, which alone reads the disk; sent to the renderer, which validates
 * it like any message. `list_files` gives agents the same list.
 */
export type ProjectsReport = {
  /** The projects folder, scanned for `.opendesign` files. */
  folder: string;
  /** The user's home folder: a path in it is shown from `~`. */
  home: string;
  projects: ProjectEntry[];
};

export type ProjectEntry = {
  path: string;
  /** The file's name without `.opendesign`. */
  name: string;
  /** When the file last changed (its modification time, ISO 8601); `null` when missing. */
  modified: string | null;
  /** When the app last opened it (ISO 8601); `null` when it never did. */
  opened: string | null;
  /** How many pages it holds; `null` when it could not be read as a document. */
  pages: number | null;
  /** Nothing is at `path` any more: shown as such, and it can be removed from the list. */
  missing: boolean;
  /** Its first page is known to hold no artboard: there is nothing to make a thumbnail of. */
  empty: boolean;
  /**
   * The SHA-256 of the file's bytes when its thumbnail is rendered (served at
   * `thumbnailPath`); `null` while it is not, or when the file has no artboard.
   */
  thumbnail: string | null;
};

/** The most projects a report lists. */
export const MAX_PROJECTS = 100_000;
/** The longest name a file may be renamed to, its extension left out. */
export const MAX_PROJECT_NAME_LENGTH = 200;
/** The extension of every design file. */
export const DESIGN_EXTENSION = ".opendesign";

/** Characters no file name may hold on one of the platforms the app runs on, but control ones. */
export const FORBIDDEN_NAME = /[/\\:*?"<>|]/;

/** Whether `name` holds a control character (U+0000 to U+001F, U+007F). */
export function hasControl(name: string): boolean {
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Why `name` cannot name a design file (its extension left out), or `undefined` when it can. The
 * same on every platform: a name made on a Mac opens on Windows.
 */
export function checkProjectName(name: string): string | undefined {
  if (name.trim() === "") return "A name cannot be empty.";
  if (name !== name.trim()) return "A name cannot start or end with a space.";
  if (name.length > MAX_PROJECT_NAME_LENGTH) {
    return `A name is at most ${MAX_PROJECT_NAME_LENGTH} characters long.`;
  }
  if (FORBIDDEN_NAME.test(name) || hasControl(name)) {
    return 'A name cannot hold / \\ : * ? " < > | or a control character.';
  }
  if (name.startsWith(".")) return "A name cannot start with a dot.";
  if (name.endsWith(".")) return "A name cannot end with a dot.";
  return undefined;
}

/** The name a card shows for `path`: its last segment without `.opendesign`. */
export function projectName(path: string): string {
  const file = path.split(/[/\\]/).pop() ?? path;
  return file.endsWith(DESIGN_EXTENSION) ? file.slice(0, -DESIGN_EXTENSION.length) : file;
}

export function isProjectPath(value: unknown): value is string {
  return isLibraryPath(value);
}

/** Validates a report from the main process; `undefined` when it is not one. */
export function readProjectsReport(value: unknown): ProjectsReport | undefined {
  if (!isRecord(value) || !hasExactly(value, ["folder", "home", "projects"])) return undefined;
  const { folder, home, projects } = value;
  if (!isLibraryPath(folder) || !isLibraryPath(home)) return undefined;
  if (!Array.isArray(projects) || projects.length > MAX_PROJECTS) return undefined;
  const read: ProjectEntry[] = [];
  for (const project of projects) {
    const entry = readProjectEntry(project);
    if (entry === undefined) return undefined;
    read.push(entry);
  }
  return { folder, home, projects: read };
}

/** Validates one design of a report. */
export function readProjectEntry(value: unknown): ProjectEntry | undefined {
  const keys = ["path", "name", "modified", "opened", "pages", "missing", "empty", "thumbnail"];
  if (!isRecord(value) || !hasExactly(value, keys)) return undefined;
  const { path, name, modified, opened, pages, missing, empty, thumbnail } = value;
  if (!isLibraryPath(path) || typeof name !== "string" || name.length > MAX_LIBRARY_PATH_LENGTH) {
    return undefined;
  }
  if (!isDateOrNull(modified) || !isDateOrNull(opened) || typeof missing !== "boolean") {
    return undefined;
  }
  if (pages !== null && !(typeof pages === "number" && Number.isSafeInteger(pages) && pages >= 0)) {
    return undefined;
  }
  if (typeof empty !== "boolean") return undefined;
  if (thumbnail !== null && !isLibraryHash(thumbnail)) return undefined;
  return { path, name, modified, opened, pages, missing, empty, thumbnail };
}

function isDateOrNull(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value)))
  );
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
