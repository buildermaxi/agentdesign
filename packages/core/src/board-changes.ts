import type { Document, NodeId } from "./document.ts";
import type { Patch } from "./patch.ts";

/** Follows which boards each change of a document touches: nodes it deletes and moves included. */
export type BoardChanges = {
  /**
   * The boards `patches` changed, each with the nodes written there that are still on it; `null`
   * for what is on none. Told of every change once, in order, when the document holds it.
   */
  changed(patches: readonly Patch[]): Map<NodeId | null, Set<NodeId>>;
};

/** `doc` is changed in place, by the patches told next. */
export function createBoardChanges(doc: Document): BoardChanges {
  /** What each node is in, before the change told next: a node it deletes is no longer there. */
  const parents = new Map(Object.entries(doc.relations).map(([id, { parent }]) => [id, parent]));
  return {
    changed(patches) {
      const found = new Map<NodeId | null, Set<NodeId>>();
      const at = (board: NodeId | null) => {
        const nodes = found.get(board) ?? new Set();
        found.set(board, nodes);
        return nodes;
      };
      const nodes = new Set<NodeId>();
      for (const { path } of patches) {
        const [root, id] = path;
        if ((root === "nodes" || root === "relations") && typeof id === "string") nodes.add(id);
        // A comment is no work on the design.
        else if (root !== "comments") at(null);
      }
      // Where each was, then where it is: one moved to another board changed both.
      for (const id of nodes) if (parents.has(id)) at(boardIn(parents, id));
      for (const id of nodes) {
        const parent = doc.relations[id]?.parent;
        if (parent === undefined) parents.delete(id);
        else parents.set(id, parent);
      }
      for (const id of nodes) if (parents.has(id)) at(boardIn(parents, id)).add(id);
      return found;
    },
  };
}

/** Whether `patches` may change what every board shows: a token is used on any. */
export const changesEveryBoard = (patches: readonly Patch[]): boolean =>
  patches.some(({ path }) => path[0] === "tokens");

/** The artboard node `id` is in, or is: the last one before a page. */
function boardIn(parents: ReadonlyMap<string, string>, id: NodeId): NodeId {
  let board = id;
  // Bounded: a valid document has no cycle.
  for (let steps = parents.size; steps > 0; steps--) {
    const parent = parents.get(board);
    if (parent === undefined || !parents.has(parent)) return board;
    board = parent;
  }
  return board;
}
