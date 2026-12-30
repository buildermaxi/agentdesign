import { type AppFile, type FileFailure, fileFailure } from "./app.ts";
import { createMemoryHost, type DocumentHost } from "./host.ts";

/**
 * The documents open in the app, one per tab (#167), and which of them a tool call reaches
 * (#167). An agent never depends on the tab the human looks
 * at: a call that could mean several documents is refused, never guessed.
 */

/**
 * How a design is named by clients that share no disk with the host, in place of its path:
 * `opendesign://<project>/<document>`. A host with one gives it as the `path` of its documents and
 * files, and takes it as `file`: a path of its machine is neither told nor taken.
 */
export type FileReferences = {
  /** Why `file` names no design here, or `undefined`. Whether it is there, or was, is asked later. */
  check(file: string): FileFailure | undefined;
};

/**
 * The one refusal of a reference that leads nowhere: malformed, a path, of a design that is gone, or of a
 * project its caller may not reach, or that never was.
 */
export const NO_SUCH_DESIGN: FileFailure = fileFailure(
  "invalid-path",
  "That names no design you can reach: nothing was done. Give the `path` that list_files, " +
    "open_file or create_file returned (`opendesign://…`).",
);

/** A document open in the app. */
export type OpenDocument = {
  /**
   * Its file: absolute, symbolic links resolved, or its reference (`FileReferences`). `null` for a
   * host with no file (tests).
   */
  path: string | null;
  /** Its file's name, for a host whose `path` does not end in it. */
  name?: string;
  /**
   * The paths it had while open, before it was renamed or moved (#168): a call that names one still
   * reaches it, unless another open document is there now.
   */
  formerPaths?: readonly string[];
  /** Reaches this document alone, as long as it is open. The same object for its whole life. */
  host: DocumentHost;
  /** Its file as the app knows it now, once loaded and settled; `null` if it closed or failed. */
  file(): Promise<AppFile | null>;
};

export type OpenDocuments = {
  /** The open documents, in the order of the tabs, those still loading included. */
  list(): readonly OpenDocument[];
  /**
   * Those kept in memory though nobody has them open: a person had them in a view, and closed it.
   * Only a call that names their `file` reaches them: they are no reason to ask any other call which
   * document it means. Absent for a host that keeps none.
   */
  cached?(): readonly OpenDocument[];
  /** The one whose tab the human looks at, or `null` when that is Home. */
  active(): OpenDocument | null;
  /** The file `path` leads to, symbolic links resolved, as `OpenDocument.path` gives it. */
  resolvePath(path: string): Promise<string>;
};

/** One document, always open and active: what a program with a single host serves (tests). */
export function singleDocument(host: DocumentHost, path: string | null = null): OpenDocuments {
  const document: OpenDocument = {
    path,
    host,
    async file() {
      const current = await host.current();
      if (path === null || !current.ok) return null;
      return { path, document: current.document, lastSave: null };
    },
  };
  return { list: () => [document], active: () => document, resolvePath: async (given) => given };
}

/** The host of a call that no document answers: every request fails with `no-document-open`. */
export const NO_DOCUMENT_HOST: DocumentHost = createMemoryHost("no-document-open", Date.now);

/**
 * Why no document could be picked. `file-required`: the call could mean several open documents
 * (`files` lists them); `file-not-open`: `file` is no open document.
 */
export type RouteFailure =
  | { ok: false; reason: "file-required" | "file-not-open"; message: string; files: string[] }
  | FileFailure;

export type RouteResult = { ok: true; document: OpenDocument | null } | RouteFailure;

/**
 * The document of the file at `path` (links resolved), open or cached, else every one that was there
 * before it was renamed or moved: several when the path served again since.
 */
export function openAt(documents: OpenDocuments, path: string): OpenDocument[] {
  const open = [...documents.list(), ...(documents.cached?.() ?? [])];
  const there = open.find((document) => document.path === path);
  if (there !== undefined) return [there];
  return open.filter((document) => document.formerPaths?.includes(path) === true);
}

/**
 * The open document at `path`, absolute. Its name may be any: the real path of a design opened
 * through a link is what `open_file` answers.
 */
export async function documentAt(documents: OpenDocuments, path: string): Promise<RouteResult> {
  const target = await documents.resolvePath(path);
  const [document, other, ...others] = openAt(documents, target);
  if (document !== undefined && other === undefined) return { ok: true, document };
  if (document !== undefined && other !== undefined) {
    const now = pathsOf([document, other, ...others]);
    return {
      ok: false,
      reason: "file-not-open",
      message:
        `Several open files were at \`${path}\` before they were renamed: nothing was done. Call ` +
        `again with the path of one now: ${listed(now)}.`,
      files: now,
    };
  }
  const files = pathsOf(documents.list());
  return {
    ok: false,
    reason: "file-not-open",
    message:
      `\`${path}\` is not open: nothing was done. Open it with open_file first. ` +
      `Open now: ${listed(files)}.`,
    files,
  };
}

/**
 * The document a call with the IDs `ids` and no `file` reaches: the only one open, else the only
 * one that holds them all. `null` when none is open. IDs alone may not tell: a file copied from
 * another keeps its IDs.
 */
export async function documentOf(
  documents: OpenDocuments,
  ids: readonly string[],
): Promise<RouteResult> {
  const open = documents.list();
  if (open.length <= 1) return { ok: true, document: open[0] ?? null };
  if (ids.length === 0) {
    return required(
      open,
      "Several documents are open and this call does not say which one it is for: nothing was " +
        "done. Call again with `file`.",
    );
  }
  const unique = [...new Set(ids)];
  const answers = await Promise.all(open.map((document) => document.host.holds(unique)));
  // One that closed meanwhile is out; one that did not answer may hold them too.
  const still = new Set(documents.list());
  const all: OpenDocument[] = [];
  const some: OpenDocument[] = [];
  const silent: OpenDocument[] = [];
  for (const [i, document] of open.entries()) {
    const answer = answers[i];
    if (answer === undefined || !still.has(document)) continue;
    if (!answer.ok) silent.push(document);
    else if (answer.ids.length === unique.length) all.push(document);
    else if (answer.ids.length > 0) some.push(document);
  }
  if (silent.length > 0) {
    return required(
      [...all, ...some, ...silent],
      `${listed(pathsOf(silent))} did not answer, so it is not known which open document holds ` +
        "the IDs given: nothing was done. Call again with `file`.",
    );
  }
  const [only, second] = all;
  if (only !== undefined && second === undefined) return { ok: true, document: only };
  if (only !== undefined) {
    return required(
      all,
      "Several open documents hold the IDs given (a copied file keeps its IDs): nothing was " +
        "done. Call again with `file`.",
    );
  }
  // No document holds them all. With a single one that holds some, the tool itself names the
  // others as unknown, and changes nothing.
  const [partial, other] = some;
  if (partial !== undefined && other === undefined) return { ok: true, document: partial };
  return required(
    some.length > 0 ? some : open,
    some.length > 0
      ? "The IDs given are in different open documents: nothing was done. Make one call per " +
          "document, or pass `file`."
      : "No open document holds the IDs given: nothing was done. Read the document again " +
          "(get_tree, or list_checkpoints for a checkpoint, with `file`), or open the file they " +
          "belong to.",
  );
}

/** The refusal of a call that could mean any of `documents`. */
export function required(documents: readonly OpenDocument[], message: string): RouteFailure {
  const files = pathsOf(documents);
  return {
    ok: false,
    reason: "file-required",
    message: `${message} Open: ${listed(files)}.`,
    files,
  };
}

function pathsOf(documents: readonly OpenDocument[]): string[] {
  return documents.flatMap((document) => (document.path === null ? [] : [document.path]));
}

function listed(files: readonly string[]): string {
  return files.length === 0 ? "none" : files.map((file) => `\`${file}\``).join(", ");
}

/**
 * The tools' arguments that hold IDs of the document: what a call is routed by. Every argument of
 * every tool is checked by a test to be here or known not to be an ID.
 */
export const ID_ARGUMENTS: ReadonlySet<string> = new Set([
  "artboardId",
  "commentId",
  "forComment",
  "nodeId",
  "nodeIds",
  "pageId",
  "parent",
  "replace",
  "to",
  "under",
]);

/** The IDs in a call's arguments, those of each entry of a list included (`updates`, #175). */
export function idsIn(args: Readonly<Record<string, unknown>>): string[] {
  const ids: string[] = [];
  for (const [name, value] of Object.entries(args)) {
    const holdsIds = ID_ARGUMENTS.has(name);
    for (const each of Array.isArray(value) ? value : [value]) {
      if (typeof each === "string") {
        if (holdsIds) ids.push(each);
      } else if (typeof each === "object" && each !== null) {
        for (const id of idsIn(each as Record<string, unknown>)) ids.push(id);
      }
    }
  }
  return ids;
}
