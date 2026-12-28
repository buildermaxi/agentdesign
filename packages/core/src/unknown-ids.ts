import type { Document } from "./document.ts";

/**
 * What every command and read says of IDs the document has nothing for (#198): one message shape,
 * naming all of them, so a caller corrects its call once. The document alone cannot tell why an ID
 * is unknown: `unknownIds` carries them to who can look further (the MCP tools, which see the other
 * open documents and say how to recover).
 */

/** The most IDs one message lists, and the most entries of a batch it gives for each. */
export const MAX_LISTED_IDS = 20;

/** An ID a call gives for a node. */
export type NodeRef = {
  id: string;
  /** A page does too: a parent, the root of a read. */
  orPage?: boolean;
  /** Where a batch gives it, e.g. `updates[3]`. */
  entry?: string;
};

export type UnknownIdsFailure = {
  ok: false;
  message: string;
  /**
   * The IDs that are neither a node nor a page of the document, each once, in the order given, all
   * of them. Absent when each ID refused is one of the other kind.
   */
  unknownIds?: string[];
};

/** The refusal of those of `refs` that are no node of `doc` (nor a page, for one that may be). */
export function missingNodes(
  doc: Document,
  refs: Iterable<NodeRef>,
): UnknownIdsFailure | undefined {
  // Nothing is built while every ID is good: a drag checks its nodes at each move.
  let unknown: Map<string, string[]> | undefined;
  let pages: Map<string, string[]> | undefined;
  let orPage = false;
  for (const ref of refs) {
    if (Object.hasOwn(doc.nodes, ref.id)) continue;
    if (Object.hasOwn(doc.pages, ref.id)) {
      if (ref.orPage !== true) note((pages ??= new Map()), ref);
      continue;
    }
    note((unknown ??= new Map()), ref);
    orPage ||= ref.orPage === true;
  }
  if (unknown === undefined && pages === undefined) return undefined;
  const sentences: string[] = [];
  if (unknown !== undefined) {
    const one = orPage ? "is not a page or a node" : "is not a node";
    const several = orPage ? "are not pages or nodes" : "are not nodes";
    sentences.push(`${listedEntries(unknown)} ${unknown.size === 1 ? one : several}.`);
  }
  if (pages !== undefined) {
    const are = pages.size === 1 ? "is a page, not a node" : "are pages, not nodes";
    sentences.push(`${listedEntries(pages)} ${are}.`);
  }
  return {
    ok: false,
    message: sentences.join(" "),
    ...(unknown === undefined ? {} : { unknownIds: [...unknown.keys()] }),
  };
}

/** The refusal of `id` when it is no page of `doc`. */
export function missingPage(doc: Document, id: string): UnknownIdsFailure | undefined {
  if (Object.hasOwn(doc.pages, id)) return undefined;
  if (Object.hasOwn(doc.nodes, id)) {
    return { ok: false, message: `\`${id}\` is a node, not a page.` };
  }
  return { ok: false, message: `\`${id}\` is not a page.`, unknownIds: [id] };
}

/** `items` as a list in a sentence, at most `MAX_LISTED_IDS`, then how many more there are. */
export function listedUpTo(items: readonly string[]): string {
  const more = items.length - MAX_LISTED_IDS;
  if (more <= 0) return items.join(", ");
  return `${items.slice(0, MAX_LISTED_IDS).join(", ")} and ${more} more`;
}

function note(found: Map<string, string[]>, { id, entry }: NodeRef): void {
  const entries = found.get(id) ?? [];
  if (entry !== undefined && entries.at(-1) !== entry) entries.push(entry);
  found.set(id, entries);
}

function listedEntries(found: ReadonlyMap<string, readonly string[]>): string {
  return listedUpTo(
    [...found].map(([id, entries]) =>
      entries.length === 0
        ? `\`${id}\``
        : `\`${id}\` (${listedUpTo(entries.map((entry) => `\`${entry}\``))})`,
    ),
  );
}
