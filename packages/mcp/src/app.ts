import { checkProjectName } from "@opendesign/core";
import { basename, isAbsolute } from "node:path";
import type { HostFailure } from "./host.ts";

/**
 * The service the file tools reach the app through (`get_document_info`, `open_file`,
 * `create_file`): in the app, the window's tabs; in the tests of this package, a fake. None of its
 * calls needs an open document.
 */

/** The extension every document file has. */
export const FILE_EXTENSION = ".opendesign";

/**
 * How the last write of the open file went: `null` when nothing was written since it opened.
 * `warning`: it is on disk, but an image it uses is gone from the library.
 */
export type LastSave = { ok: true; warning?: string } | { ok: false; message: string } | null;

/** An open file, as the app knows it. */
export type AppFile = {
  /** The file's path, symbolic links resolved, or its reference (`FileReferences`). */
  path: string;
  /** Its name, for a host whose `path` does not end in it. */
  name?: string;
  /** The document open from it, as a `DocumentHost.current` token. */
  document: string;
  lastSave: LastSave;
  /** This opening of the file, from a host that says it: its history lasts no longer. */
  session?: DocumentSession;
  /** The versions of the file that could not be saved, still beside it (#263): designs to open. */
  drafts?: readonly string[];
};

/**
 * One opening of a file (#263). The history and the checkpoints live in it, never in the file: after
 * a restart or a new opening, another `id` says that they start over.
 */
export type DocumentSession = {
  id: string;
  /** When the file was opened, ISO 8601. */
  openedAt: string;
  /** Whether the history holds a change to undo, whoever made it. */
  canUndo: boolean;
};

/**
 * Why a file could not be opened or created. `invalid-path`: not an absolute path to a
 * `.opendesign` file. `invalid-name`: no file can have the name given. `already-exists`: `create_file` never replaces a file. `too-many-tabs`: the
 * window has as many documents open as it can (`MAX_TABS`). `read-failed`: the file could not be
 * read. `invalid-file`: the window could not open it (not a document, or a newer one).
 * `write-failed`: the new file could not be written.
 */
export type FileFailureReason =
  | "invalid-path"
  | "invalid-name"
  | "already-exists"
  | "too-many-tabs"
  | "read-failed"
  | "invalid-file"
  | "write-failed";

export type FileFailure = { ok: false; reason: FileFailureReason; message: string };

/**
 * The outcome of opening or creating a file: once it answers, the app has the document open
 * (a tool call sent next reaches it), or the call failed. A host failure here is only
 * `renderer-unavailable`: the window did not confirm the load in time.
 */
export type FileResult = { ok: true; path: string } | FileFailure | HostFailure;

/** The outcome of creating a file, opened then: as `FileResult`, with the ID of its one page. */
export type CreatedFileResult =
  | { ok: true; path: string; pageId: string }
  | FileFailure
  | HostFailure;

/** The most files one `list_files` call returns, and how many by default. */
export const MAX_FILES_LIMIT = 200;
export const DEFAULT_FILES_LIMIT = 50;

/** A design file the app knows (#166): what Home lists, as `list_files` gives it. */
export type KnownFile = {
  path: string;
  /** The file's name without `.opendesign`. */
  name: string;
  /** When the file last changed, ISO 8601; `null` when it is missing. */
  modified: string | null;
  /** How many pages it holds; `null` when it could not be read as a document. */
  pages: number | null;
  /** Nothing is at `path` any more. */
  missing: boolean;
};

export type AppService = {
  /** The app's version. */
  readonly version: string;
  /**
   * Opens the file at `path` in a tab of its own, unless it is open already: the other documents stay
   * open, and what the person looks at stays in front. `path` passed `checkFilePath`.
   */
  open(path: string): Promise<FileResult>;
  /**
   * Creates a file at `path`, with one page named "Page 1" and the folders missing above it, never
   * over an existing file (`already-exists`), then opens it as `open` does.
   */
  create(path: string): Promise<CreatedFileResult>;
  /**
   * Creates a file as the user's New does (#168): in the projects folder, with one page named
   * "Page 1", under a free "Untitled" name; or as `name`, which passed `checkFileName`, never over
   * an existing file (`already-exists`). Then opens it as `open` does.
   */
  createNew(name?: string): Promise<CreatedFileResult>;
  /**
   * Every design file Home lists (#166): the `.opendesign` files of the projects folder and every
   * file the app knows, in no particular order. Never fails: a file that cannot be read is listed
   * without its details.
   */
  files(): Promise<readonly KnownFile[]>;
};

export function fileFailure(reason: FileFailureReason, message: string): FileFailure {
  return { ok: false, reason, message };
}

/** `undefined` for a name a design file can have, its extension left out; else `invalid-name`. */
export function checkFileName(name: string): FileFailure | undefined {
  const refused = checkProjectName(name);
  return refused === undefined ? undefined : fileFailure("invalid-name", refused);
}

/** `undefined` for an absolute path; else the `invalid-path` failure. */
export function checkAbsolute(path: string): FileFailure | undefined {
  if (isAbsolute(path)) return undefined;
  return fileFailure("invalid-path", `\`${path}\` is not an absolute path.`);
}

/** `undefined` for an absolute path ending in `.opendesign`; else the `invalid-path` failure. */
export function checkFilePath(path: string): FileFailure | undefined {
  const relative = checkAbsolute(path);
  if (relative !== undefined) return relative;
  if (!path.endsWith(FILE_EXTENSION) || basename(path) === FILE_EXTENSION) {
    return fileFailure(
      "invalid-path",
      `\`${path}\` is not the path of a \`${FILE_EXTENSION}\` file: give a name ending in it.`,
    );
  }
  return undefined;
}
