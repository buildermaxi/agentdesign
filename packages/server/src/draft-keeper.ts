import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { draftPathFor, draftsOf, linked, writeDraft } from "./drafts.ts";
import { withDesignLock } from "./file-lock.ts";
import type { ReadResult } from "./files.ts";

/**
 * The versions of a server's designs that could not be saved (#263), each kept beside its design
 * (`drafts.ts`), or in memory until it can be written. It outlives the documents: one opened again
 * from its file, or closed, takes no draft with it.
 */
export type DraftKeeper = {
  /** Keeps `text`, which could not be saved to `design`, and says where. */
  keep(design: string, text: string): Promise<string>;
  /**
   * `text` was saved to `design`: a draft of it, the same change refused before, says nothing more.
   * One that someone opened or changed since is a design of its own, and stays.
   */
  saved(design: string, text: string): Promise<void>;
  /** The drafts on disk of `design`, the newest first. */
  of(design: string): Promise<string[]>;
  /** Tries again to write those only in memory. Done at each save too. */
  retry(): Promise<void>;
};

export type DraftKeeperOptions = {
  readFile(path: string): Promise<ReadResult>;
  /** Records the images of a draft, so that no cleanup deletes them. */
  record(path: string, text: string): Promise<void>;
  /** See `ServedFileOptions.stillLeadsTo`: asked before anything is put or read there. */
  stillLeadsTo(path: string): Promise<boolean>;
  /** Whether the design at `path` is open in this server. */
  isOpen(path: string): boolean;
};

/** The most drafts kept for one design by one server, on disk and in memory. */
const MAX_DRAFTS = 20;

type Draft = { design: string; path: string; text: string; onDisk: boolean };

export function createDraftKeeper(options: DraftKeeperOptions): DraftKeeper {
  let kept: readonly Draft[] = [];

  /** Writes `draft`, or says why it cannot be. */
  async function put(draft: Draft): Promise<string | null> {
    if (!(await options.stillLeadsTo(draft.path))) return linked(dirname(draft.path));
    const written = await writeDraft(draft.design, draft.path, draft.text);
    if (!written.ok) return written.message;
    draft.onDisk = true;
    await options.record(draft.path, draft.text);
    return null;
  }

  /** One at a time: documents save at once, and a draft is written by one of them. */
  let queue: Promise<unknown> = Promise.resolve();
  function inTurn<T>(body: () => Promise<T>): Promise<T> {
    const run = queue.then(body);
    queue = run.catch(() => undefined);
    return run;
  }

  async function putWaiting(): Promise<void> {
    for (const draft of kept) {
      // oxlint-disable-next-line no-await-in-loop -- one file after the other
      if (!draft.onDisk) await put(draft);
    }
  }

  const found = (design: string, text: string) =>
    kept.find((draft) => draft.design === design && draft.text === text);

  async function forget(design: string, text: string): Promise<void> {
    const draft = found(design, text);
    if (draft === undefined) return;
    kept = kept.filter((other) => other !== draft);
    if (!draft.onDisk || options.isOpen(draft.path)) return;
    if (!(await options.stillLeadsTo(draft.path))) return;
    await withDesignLock(draft.path, async () => {
      const now = await options.readFile(draft.path);
      if (now.ok && now.text === text && !options.isOpen(draft.path)) {
        await fs.rm(draft.path, { force: true }).catch(() => undefined);
      }
      return { ok: true };
    });
  }

  return {
    keep: (design, text) =>
      inTurn(async () => {
        await putWaiting();
        const same = found(design, text);
        if (same === undefined && kept.filter((d) => d.design === design).length >= MAX_DRAFTS) {
          return `The version with it was not kept: ${MAX_DRAFTS} others are already.`;
        }
        const path = same?.path ?? draftPathFor(design, new Date());
        const draft = same ?? { design, path, text, onDisk: false };
        if (same === undefined) kept = [...kept, draft];
        const problem = draft.onDisk ? null : await put(draft);
        if (problem === null) return `The version with it is kept in \`${path}\`.`;
        return (
          "The version with it could not be kept on disk either, and is only in the server's " +
          `memory: it is written to \`${path}\` once that is possible (${problem}).`
        );
      }),
    saved: (design, text) =>
      inTurn(async () => {
        await forget(design, text);
        await putWaiting();
      }),
    of: async (design) => ((await options.stillLeadsTo(dirname(design))) ? draftsOf(design) : []),
    retry: () => inTurn(putWaiting),
  };
}
