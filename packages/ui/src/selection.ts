import { type Document, getChildren, type NodeId, type PageId } from "@opendesign/core";

/**
 * The selection's rules, pure. The selection is renderer state: a list of node IDs in the order
 * they were selected, outside the document and outside undo.
 */

/**
 * How a click picks among the nodes under the cursor: `outermost` (a plain click), `deeper` (a
 * double click: one level below the selected node on that path) or `deepest` (with the platform
 * modifier).
 */
export type ClickMode = "outermost" | "deeper" | "deepest";

/**
 * The node a click selects, given `path`, the nodes under the cursor from the artboard down to
 * the one painted on top. A plain click takes the artboard's child on that path, or the artboard
 * itself when the cursor is on nothing inside it.
 */
export function clickTarget(
  path: readonly NodeId[],
  selection: readonly NodeId[],
  mode: ClickMode,
): NodeId {
  const outermost = path[1] ?? path[0]!;
  if (mode === "deepest") return path.at(-1)!;
  if (mode === "outermost") return outermost;
  const selected = new Set(selection);
  for (let i = path.length - 1; i >= 0; i--) {
    if (selected.has(path[i]!)) return path[i + 1] ?? path[i]!;
  }
  return outermost;
}

/** Adds `id` at the end, or takes it out if it is there: shift-click. */
export function toggle(selection: readonly NodeId[], id: NodeId): NodeId[] {
  return selection.includes(id) ? selection.filter((other) => other !== id) : [...selection, id];
}

/** `ids` added to `selection`, without repeats, in order. */
export function union(selection: readonly NodeId[], ids: readonly NodeId[]): NodeId[] {
  const seen = new Set(selection);
  return [...selection, ...ids.filter((id) => !seen.has(id) && (seen.add(id), true))];
}

/** A node the canvas may select: in the document, and neither hidden nor locked. */
export function selectable(doc: Document, id: NodeId): boolean {
  const node = doc.nodes[id];
  return node !== undefined && !node.hidden && !node.locked;
}

/**
 * Escape: each selected node gives way to its nearest selectable ancestor below the page. An
 * artboard has none, so selecting artboards only, Escape clears.
 */
export function escapeSelection(doc: Document, selection: readonly NodeId[]): NodeId[] {
  const parents: NodeId[] = [];
  for (const id of selection) {
    let parent = doc.relations[id]?.parent;
    while (parent !== undefined && Object.hasOwn(doc.nodes, parent) && !selectable(doc, parent)) {
      parent = doc.relations[parent]?.parent;
    }
    if (parent !== undefined && Object.hasOwn(doc.nodes, parent)) parents.push(parent);
  }
  return union([], parents);
}

/**
 * Select all: every selectable child of the first selected node's parent, or every selectable
 * artboard of the page when nothing is selected.
 */
export function selectAll(doc: Document, selection: readonly NodeId[], pageId: PageId): NodeId[] {
  const first = selection[0];
  const parent = first === undefined ? pageId : (doc.relations[first]?.parent ?? pageId);
  return getChildren(doc, parent).filter((id) => selectable(doc, id));
}

/** The artboard holding node `id` (itself for an artboard), or `null` if it is on no page. */
export function artboardOf(doc: Document, id: NodeId): NodeId | null {
  const seen = new Set<string>();
  for (let current: string = id; !seen.has(current); current = doc.relations[current]!.parent) {
    seen.add(current);
    if (!Object.hasOwn(doc.relations, current)) return null;
    if (Object.hasOwn(doc.pages, doc.relations[current]!.parent)) return current;
  }
  return null;
}

/** The page node `id` is on, or `null`. */
export function pageOf(doc: Document, id: NodeId): PageId | null {
  const artboard = artboardOf(doc, id);
  return artboard === null ? null : (doc.relations[artboard]?.parent ?? null);
}

/**
 * The selection once the document changed: deleted nodes, nodes no longer on the shown page, and
 * nodes hidden or locked (themselves or by an ancestor) leave it, as the canvas could not select
 * them. Nothing is added: an undo that brings a node back does not select it.
 */
export function pruneSelection(
  doc: Document,
  selection: readonly NodeId[],
  pageId: PageId | null,
): NodeId[] {
  if (pageId === null) return [];
  const kept = selection.filter((id) => reachable(doc, id) && pageOf(doc, id) === pageId);
  return kept.length === selection.length ? (selection as NodeId[]) : kept;
}

/** True when node `id` and each of its ancestors are selectable. */
function reachable(doc: Document, id: NodeId): boolean {
  const seen = new Set<string>();
  for (let current: string | undefined = id; current !== undefined;) {
    if (Object.hasOwn(doc.pages, current)) return true;
    if (seen.has(current) || !selectable(doc, current)) return false;
    seen.add(current);
    current = doc.relations[current]?.parent;
  }
  return false;
}
