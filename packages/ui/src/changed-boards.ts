import {
  changesEveryBoard,
  createBoardChanges,
  type Document,
  type NodeId,
  type Patch,
} from "@opendesign/core";
import { signal } from "@preact/signals";
import type { Opening } from "./app.ts";

/**
 * Which boards changed on the page, and by which revision of the server: what a report of the server
 * says of a board is of what shows only if it knows of the board's last change.
 */
export type ChangedBoards = {
  /** The page shows `patches` now, whoever made them. */
  changed(patches: readonly Patch[]): void;
  /** Whether board `id` shows a change that a report of the document at `revision` may not know. */
  changedSince(id: NodeId, revision: number): boolean;
};

export function createChangedBoards(doc: Document, opening: () => Opening | null): ChangedBoards {
  const places = createBoardChanges(doc);
  /** The revision that holds the last change of each; `null` while the server did not answer it. */
  const boards = new Map<NodeId, number | null>();
  let every: number | null = opening()?.revision ?? null;
  /** Read by who shows it: it changes when an answer of `changedSince` may. */
  const version = signal(0);

  /** The revision that holds all that shows, or `null`: some of it is only here. */
  function known(): number | null {
    const now = opening();
    return now === null || now.unanswered ? null : now.revision;
  }

  /** Once all is answered, what waited is in the document as it is now, or was refused. */
  const settled = (at: number | null) => at ?? known();

  return {
    changed(patches) {
      const at = known();
      let differs = false;
      const touch = (was: number | null | undefined) => {
        differs ||= was !== at;
        return at;
      };
      for (const board of places.changed(patches).keys()) {
        if (board !== null) boards.set(board, touch(boards.get(board)));
      }
      if (changesEveryBoard(patches)) every = touch(every);
      if (differs) version.value++;
    },
    changedSince(id, revision) {
      void version.value;
      every = settled(every);
      const own = boards.get(id);
      const last = own === undefined ? 0 : settled(own);
      if (own === null && last !== null) boards.set(id, last);
      return every === null || last === null || Math.max(every, last) > revision;
    },
  };
}
