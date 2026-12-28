import type { Document, Node, NodeId } from "../document.ts";
import type { NodeRef } from "../unknown-ids.ts";
import { type InputResult, invalid } from "./contract.ts";

/**
 * Several changes in one command (#175): `updates`, a list whose entries each hold what one call of
 * the command takes, or `tokens` for `setTokens`. One command is one history entry and one change
 * for whoever waits for one. An entry sees what those before it did, as calls made one after the
 * other would, and only the difference between the document before and after the batch is patched.
 */

/** The most entries one batch takes. */
export const MAX_BATCH_ENTRIES = 200;

/**
 * What a command with a batch form reads: its `updates`, one for the single form. `batch` says which
 * form was given: only a batch names its entries, in its refusals and its diagnostics.
 */
export type Updates<U> = { updates: U[]; batch: boolean };

/** Whether `input` is in the batch form, with an `updates` field. */
export function hasUpdates(input: unknown): boolean {
  return typeof input === "object" && input !== null && Object.hasOwn(input, "updates");
}

/** Reads list `field`, each entry with `read`: 1 to `MAX_BATCH_ENTRIES` of them, all good ones. */
export function readEntries<U>(
  value: unknown,
  field: string,
  read: (entry: unknown) => InputResult<U>,
): InputResult<U[]> {
  if (!Array.isArray(value)) return invalid(`\`${field}\` must be an array.`);
  const { length } = value;
  if (length === 0) return invalid(`\`${field}\` must not be empty.`);
  if (length > MAX_BATCH_ENTRIES) {
    return invalid(
      `\`${field}\` has ${length} entries: give at most ${MAX_BATCH_ENTRIES}, and the rest in ` +
        "another call.",
    );
  }
  const entries: U[] = [];
  // By index, read once: a list cannot change between validation and use.
  for (let i = 0; i < length; i++) {
    const entry = read(value[i]);
    if (!entry.ok) return invalid(atEntry(field, i, entry.message));
    entries.push(entry.value);
  }
  return { ok: true, value: entries };
}

/** `message`, about entry `index` of list `field`. */
export function atEntry(field: string, index: number, message: string): string {
  return `\`${field}[${index}]\`: ${message}`;
}

/** Every node `updates` names, with the entry that does in a batch: `missingNodes` checks them all. */
export function* entryRefs(
  updates: readonly ({ nodeIds: readonly NodeId[] } | { nodeId: NodeId })[],
  batch: boolean,
): Generator<NodeRef> {
  for (const [i, update] of updates.entries()) {
    for (const id of "nodeIds" in update ? update.nodeIds : [update.nodeId]) {
      yield batch ? { id, entry: `updates[${i}]` } : { id };
    }
  }
}

/** The nodes a command changes, each as it will be. */
export type NodeEdits = {
  /** The document with the nodes set so far: what the next update reads. */
  readonly doc: Document;
  /** Every node set, as last set, in the order they were first set. */
  readonly changed: ReadonlyMap<NodeId, Node>;
  /** Sets node `id` to `node`, a new object: one of the document is never changed in place. */
  set(id: NodeId, node: Node): void;
};

/**
 * Starts the edits of a command of `updates` updates on `doc`, which they leave intact. One update
 * has no next one to read what it did, so nothing is copied for it: typing and drags run that form
 * at each move.
 */
export function editNodes(doc: Document, updates: number): NodeEdits {
  const seen = updates === 1 ? doc : { ...doc, nodes: { ...doc.nodes } };
  const changed = new Map<NodeId, Node>();
  return {
    doc: seen,
    changed,
    set(id, node) {
      changed.set(id, node);
      if (seen !== doc) seen.nodes[id] = node;
    },
  };
}
