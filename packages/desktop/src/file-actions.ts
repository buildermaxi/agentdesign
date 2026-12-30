import {
  DESIGN_EXTENSION,
  EXPORT_EXTENSIONS,
  exportFileName,
  type ExportFormat,
  type ExportOutcome,
  type ExportRequest,
  hasExportExtension,
  projectName,
} from "@opendesign/core";
import {
  type ActionFailure,
  type ActionInput,
  type ActionOutput,
  bundlePathFor,
  type HostAction,
} from "@opendesign/server";
import { basename, dirname, join } from "node:path";
import type { Tab, TabPlace, Tabs } from "./tabs.ts";

/**
 * Rename, Move to…, Save a Copy… (#168), Export… (#5) and Export Bundle… (#71): what the human does with the file
 * of an open document, which stays open meanwhile. The server of its place does it, where the dialog says.
 */
export type FileActions = {
  /** Renames the tab's file to `name` plus `.opendesign`, in its folder, never over another. */
  rename(id: number, name: string): Promise<void>;
  /** Moves the file of the tab shown where the save dialog says. */
  moveTo(): Promise<void>;
  /** Copies the document of the tab shown, its last changes included, where the save dialog says. */
  saveCopy(): Promise<void>;
  /**
   * Exports the document of the tab shown and its images as a bundle where the save dialog says,
   * its last changes on disk first (#71).
   */
  exportBundle(): Promise<void>;
  /**
   * Writes nodes of the tab's document as images or a PDF: one file where the save dialog says, or
   * one for each node in the folder picked, none over another.
   */
  exportNodes(id: number, request: ExportRequest): Promise<ExportOutcome>;
  /**
   * Opens a design of this machine in a tab. A bundle is extracted next to it first, its images into the library;
   * where the save dialog says when that place is taken.
   */
  open(path: string): Promise<boolean>;
};

/** Runs an action of the server, which may not have it, or not answer: a failure then. */
export type RunAction = <A extends HostAction>(
  action: A,
  input: ActionInput<A>,
) => Promise<ActionOutput<A> | ActionFailure>;

/** A place whose server is asked for what is done with a file. */
type Files = TabPlace & { requests: { act: RunAction } };
type Open = Tab<unknown, Files>;

export type FileActionsDeps<T extends Open = Open> = {
  tabs: { readonly active: T | null; list(): readonly T[] } & Pick<Tabs, "settled">;
  /** This machine, which has the files of the disk. */
  local: { act: RunAction; open(path: string): Promise<boolean> };
  /** The save dialog, `suggested` first; it asks before a file is replaced. `null`: canceled. */
  choosePath(suggested: string, title: string): Promise<string | null>;
  /** The bundle's save dialog, `suggested` first. `null`: canceled. */
  chooseBundlePath(suggested: string): Promise<string | null>;
  /** The save dialog of an exported file, `suggested` first. `null`: canceled. */
  chooseExportPath(suggested: string, format: ExportFormat): Promise<string | null>;
  /** Picks the folder of several, `current` first. `null`: canceled. */
  chooseExportFolder(current: string): Promise<string | null>;
  /** Where the design of a bundle goes, `suggested` being taken (`problem`). `null`: canceled. */
  chooseDesignPath(suggested: string, problem: string): Promise<string | null>;
  /** Whether something is at `path`, be it a link that leads nowhere. */
  isThere(path: string): Promise<boolean>;
  isBundle(path: string): boolean;
  /** Shows `message` on the page of `tab`, or on what shows. Gives what takes it away, if it still shows. */
  report(message: string, tab?: T): () => void;
};

export function createFileActions<T extends Open>(deps: FileActionsDeps<T>): FileActions {
  const { tabs, local } = deps;
  /** Takes away the last failure shown: the next outcome does. */
  let withdraw: (() => void) | null = null;
  function outcome(tab: T, problem: string | null): void {
    withdraw?.();
    withdraw = problem === null ? null : deps.report(problem, tab);
  }

  /** Does `run` once what the person is typing in the page is in the document. */
  async function withLastChanges<R>(
    tab: T,
    run: () => Promise<R | ActionFailure>,
  ): Promise<R | { ok: false; message: string }> {
    const lost = await tabs.settled(tab.id);
    return lost === null ? run() : { ok: false, message: `${lost}.` };
  }

  return {
    async rename(id, name) {
      const tab = tabs.list().find((open) => open.id === id);
      if (tab === undefined) return;
      const from = basename(tab.path);
      const renamed = await tab.place.requests.act("rename", { document: tab.document, name });
      outcome(tab, renamed.ok ? null : `Could not rename ${from}: ${renamed.message}`);
    },

    async moveTo() {
      const tab = tabs.active;
      if (tab === null) return;
      const from = basename(tab.path);
      const picked = await deps.choosePath(tab.path, "Move to");
      if (picked === null) return;
      const { path: to, replace } = designPath(picked);
      const moved = await tab.place.requests.act("move", { document: tab.document, to, replace });
      outcome(tab, moved.ok ? null : `Could not move ${from}: ${moved.message}`);
    },

    async saveCopy() {
      const tab = tabs.active;
      if (tab === null) return;
      const suggested = `${projectName(tab.path)} copy${DESIGN_EXTENSION}`;
      const picked = await deps.choosePath(join(dirname(tab.path), suggested), "Save a Copy");
      if (picked === null) return;
      const { path: to, replace } = designPath(picked);
      const copied = await withLastChanges(tab, () =>
        tab.place.requests.act("copy", { document: tab.document, to, replace }),
      );
      outcome(tab, copied.ok ? null : `Could not copy ${basename(tab.path)}: ${copied.message}`);
    },

    async exportBundle() {
      const tab = tabs.active;
      if (tab === null) return;
      // Before the dialog: what cannot be exported is said at once.
      const saved = await withLastChanges(tab, () =>
        tab.place.requests.act("save", { document: tab.document }),
      );
      if (!saved.ok) return outcome(tab, `Could not export a bundle: ${saved.message}`);
      const to = await deps.chooseBundlePath(bundlePathFor(tab.path));
      if (to === null) return;
      const exported = await withLastChanges(tab, () =>
        tab.place.requests.act("export", { document: tab.document, to }),
      );
      if (!exported.ok) {
        outcome(tab, `Could not export a bundle: ${exported.message}`);
      } else if (exported.missing.length > 0) {
        const count = exported.missing.length;
        const hashes = exported.missing.map((hash) => hash.slice(0, 12)).join(", ");
        outcome(
          tab,
          `Exported ${basename(exported.path)} without ${count} image${count === 1 ? "" : "s"} ` +
            `the library does not hold (${hashes}): the design shows them as missing.`,
        );
      } else {
        outcome(tab, null);
      }
    },

    async exportNodes(id, { nodes, format, scale, mode }) {
      const tab = tabs.list().find((open) => open.id === id);
      const [first] = nodes;
      if (tab === undefined || first === undefined) return failure("The design is closed.");
      const ids = nodes.map((node) => node.id);
      const write = (to: string, names: string[], replace: boolean) =>
        withLastChanges(tab, () =>
          tab.place.requests.act("export-nodes", {
            document: tab.document,
            nodes: ids,
            to,
            names,
            format,
            scale,
            mode,
            replace,
          }),
        );
      const [extension = ""] = EXPORT_EXTENSIONS[format];
      const near = dirname(tab.path);

      if (nodes.length === 1 || format === "pdf") {
        const name = nodes.length === 1 ? exportFileName(first.name) : projectName(tab.path);
        const picked = await deps.chooseExportPath(join(near, `${name}${extension}`), format);
        if (picked === null) return CANCELED;
        // As `designPath`: only the name typed was asked about. And only for a file that was there: one
        // that comes during the render is not replaced, and the dialog asks about it the next time.
        const typed = hasExportExtension(picked, format);
        const to = typed ? picked : `${picked}${extension}`;
        const written = await write(to, [], typed && (await deps.isThere(to)));
        if (written.ok) return { ok: true, notice: written.notice };
        return failure(isTaken(written) ? `${basename(to)} already exists.` : written.message);
      }

      const folder = await deps.chooseExportFolder(near);
      if (folder === null) return CANCELED;
      // In one go: they are all of one state of the design, whatever is changed meanwhile.
      const names = nodes.map((node) => `${exportFileName(node.name)}${extension}`);
      const written = await write(folder, names, false);
      return written.ok ? { ok: true, notice: written.notice } : failure(written.message);
    },

    async open(path) {
      if (!deps.isBundle(path)) return local.open(path);
      let to: string | null = null;
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- one place is asked for once the last is taken
        const extracted = await local.act("extract", { bundle: path, to });
        if (extracted.ok) return local.open(extracted.path);
        if (!("suggested" in extracted)) {
          deps.report(`Could not open the bundle ${basename(path)}: ${extracted.message}`);
          return false;
        }
        const { suggested, problem } = extracted;
        const forget = deps.report(`${problem} Pick another place for the design.`);
        // oxlint-disable-next-line no-await-in-loop -- the same, one dialog at a time
        to = await deps.chooseDesignPath(suggested, problem);
        forget();
        if (to === null) {
          deps.report(extracted.message);
          return false;
        }
      }
    },
  };
}

const CANCELED: ExportOutcome = { ok: false, reason: "canceled", message: "Nothing was picked." };
const failure = (message: string): ExportOutcome => ({ ok: false, reason: "failed", message });
/** What the server answers for a file that is there, and was not to be replaced. */
const TAKEN = "already-exists";
const isTaken = (outcome: object) => "reason" in outcome && outcome.reason === TAKEN;

/**
 * The design a save dialog's answer names. One typed without the extension gets it, and that file
 * is never replaced: the dialog asked only about the name typed.
 */
function designPath(picked: string): { path: string; replace: boolean } {
  return picked.endsWith(DESIGN_EXTENSION) && basename(picked) !== DESIGN_EXTENSION
    ? { path: picked, replace: true }
    : { path: `${picked}${DESIGN_EXTENSION}`, replace: false };
}
