import { DESIGN_EXTENSION, projectName } from "@opendesign/core";
import {
  type ActionFailure,
  type ActionInput,
  type ActionOutput,
  bundlePathFor,
  type HostAction,
} from "@opendesign/server";
import { basename, dirname, join } from "node:path";
import type { Tab, Tabs } from "./tabs.ts";

/**
 * Rename, Move to…, Save a Copy… (#168) and Export Bundle… (#71): what the human does with the file
 * of an open document, which stays open meanwhile. The server does it, where the dialog says.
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
   * Opens a design in a tab. A bundle is extracted next to it first, its images into the library;
   * where the save dialog says when that place is taken.
   */
  open(path: string): Promise<boolean>;
};

/** Runs an action of the server, which may not have it, or not answer: a failure then. */
export type RunAction = <A extends HostAction>(
  action: A,
  input: ActionInput<A>,
) => Promise<ActionOutput<A> | ActionFailure>;

export type FileActionsDeps = {
  tabs: Pick<Tabs, "active" | "list" | "settled" | "open">;
  act: RunAction;
  /** The save dialog, `suggested` first; it asks before a file is replaced. `null`: canceled. */
  choosePath(suggested: string, title: string): Promise<string | null>;
  /** The bundle's save dialog, `suggested` first. `null`: canceled. */
  chooseBundlePath(suggested: string): Promise<string | null>;
  /** Where the design of a bundle goes, `suggested` being taken (`problem`). `null`: canceled. */
  chooseDesignPath(suggested: string, problem: string): Promise<string | null>;
  isBundle(path: string): boolean;
  /** Shows `message` in the window. Gives what takes it away, if it still shows. */
  report(message: string): () => void;
};

export function createFileActions(deps: FileActionsDeps): FileActions {
  const { tabs, act } = deps;
  /** Takes away the last failure shown: the next outcome does. */
  let withdraw: (() => void) | null = null;
  function outcome(problem: string | null): void {
    withdraw?.();
    withdraw = problem === null ? null : deps.report(problem);
  }

  /** Does `run` once what the person is typing in the page is in the document. */
  async function withLastChanges<R>(
    tab: Tab,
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
      const renamed = await act("rename", { document: tab.document, name });
      outcome(renamed.ok ? null : `Could not rename ${from}: ${renamed.message}`);
    },

    async moveTo() {
      const tab = tabs.active;
      if (tab === null) return;
      const from = basename(tab.path);
      const picked = await deps.choosePath(tab.path, "Move to");
      if (picked === null) return;
      const { path: to, replace } = designPath(picked);
      const moved = await act("move", { document: tab.document, to, replace });
      outcome(moved.ok ? null : `Could not move ${from}: ${moved.message}`);
    },

    async saveCopy() {
      const tab = tabs.active;
      if (tab === null) return;
      const suggested = `${projectName(tab.path)} copy${DESIGN_EXTENSION}`;
      const picked = await deps.choosePath(join(dirname(tab.path), suggested), "Save a Copy");
      if (picked === null) return;
      const { path: to, replace } = designPath(picked);
      const copied = await withLastChanges(tab, () =>
        act("copy", { document: tab.document, to, replace }),
      );
      outcome(copied.ok ? null : `Could not copy ${basename(tab.path)}: ${copied.message}`);
    },

    async exportBundle() {
      const tab = tabs.active;
      if (tab === null) return;
      // Before the dialog: what cannot be exported is said at once.
      const saved = await withLastChanges(tab, () => act("save", { document: tab.document }));
      if (!saved.ok) return outcome(`Could not export a bundle: ${saved.message}`);
      const to = await deps.chooseBundlePath(bundlePathFor(tab.path));
      if (to === null) return;
      const exported = await withLastChanges(tab, () =>
        act("export", { document: tab.document, to }),
      );
      if (!exported.ok) {
        outcome(`Could not export a bundle: ${exported.message}`);
      } else if (exported.missing.length > 0) {
        const count = exported.missing.length;
        const hashes = exported.missing.map((hash) => hash.slice(0, 12)).join(", ");
        outcome(
          `Exported ${basename(exported.path)} without ${count} image${count === 1 ? "" : "s"} ` +
            `the library does not hold (${hashes}): the design shows them as missing.`,
        );
      } else {
        outcome(null);
      }
    },

    async open(path) {
      if (!deps.isBundle(path)) return tabs.open(path);
      let to: string | null = null;
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- one place is asked for once the last is taken
        const extracted = await act("extract", { bundle: path, to });
        if (extracted.ok) return tabs.open(extracted.path);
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

/**
 * The design a save dialog's answer names. One typed without the extension gets it, and that file
 * is never replaced: the dialog asked only about the name typed.
 */
function designPath(picked: string): { path: string; replace: boolean } {
  return picked.endsWith(DESIGN_EXTENSION) && basename(picked) !== DESIGN_EXTENSION
    ? { path: picked, replace: true }
    : { path: `${picked}${DESIGN_EXTENSION}`, replace: false };
}
