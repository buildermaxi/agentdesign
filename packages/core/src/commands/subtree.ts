import {
  type ArtboardPlacer,
  artboardPlacer,
  type ArtboardWidths,
  noRoomForArtboards,
  type UnmeasuredFailure,
} from "../artboards.ts";
import type { Document, Node, NodeId, ParentId, Position, Relation } from "../document.ts";
import type { ImportedNode } from "../html-import.ts";
import type { IdGenerator } from "../ids.ts";
import type { Patch } from "../patch.ts";
import type { TextRange } from "../rich-text.ts";
import { keysBetween, type SortKey } from "../sort-key.ts";

/**
 * Subtrees as commands write and read them: `ImportedNode`, a node with its children nested and no
 * ID, is both what `importHtml` yields and what a copy of an existing subtree is.
 */

/**
 * How many named nodes an answer lists at most: a page of HTML names far fewer, and a huge import or
 * copy keeps an answer of bounded size (`namedCut`), as `deleteNodes` does (#118).
 */
export const MAX_NAMED_NODES = 200;

/** Counts the named nodes of one answer, all its lists together, up to `MAX_NAMED_NODES`. */
export class NamedCount {
  private left = MAX_NAMED_NODES;
  /** Whether a node was left out. */
  cut = false;

  /** Whether the next named node still fits. */
  take(): boolean {
    if (this.left > 0) this.left--;
    else this.cut = true;
    return !this.cut;
  }
}

/**
 * One copy of a subtree: `id`, the copy of `sourceId`, and where the nodes of the source that were
 * given a name went, its root aside, in document order.
 */
export type NodeCopy = {
  sourceId: NodeId;
  id: NodeId;
  named: { sourceId: NodeId; id: NodeId }[];
};

/** What a command that copies says of its copies. */
export type CopiesOutput = {
  /** The copies of a source with named nodes inside, in document order. */
  copies: NodeCopy[];
  /** Present, `true`, when some named nodes were left out (`MAX_NAMED_NODES`). */
  namedCut?: true;
};

/**
 * Copies subtrees of `doc`, then follows their named nodes to the IDs `addSubtrees` gives them.
 * `generator`, which gives those IDs, is told of the node each one is a copy of.
 */
export class CopyTracker {
  readonly copies: NodeCopy[] = [];
  private readonly sources = new Map<ImportedNode, { sourceId: NodeId; root: ImportedNode }>();
  /** What each copy is of, names or not, for a generator that asks. */
  private readonly copied = new Map<ImportedNode, NodeId>();
  private readonly rootIds = new Map<ImportedNode, NodeId>();
  private readonly listed = new Map<ImportedNode, NodeCopy>();

  constructor(
    private readonly doc: Document,
    private readonly children: ReadonlyMap<ParentId, readonly NodeId[]>,
    private readonly generator: IdGenerator,
    private readonly count: NamedCount = new NamedCount(),
  ) {}

  /** A copy of node `rootId` and its subtree, as `copySubtree` makes it. */
  copy(rootId: NodeId): ImportedNode {
    const ids = new Map<ImportedNode, NodeId>();
    const root = copySubtree(this.doc, this.children, rootId, (node, id) => {
      if (this.generator.copying !== undefined) this.copied.set(node, id);
      ids.set(node, id);
    });
    this.sources.set(root, { sourceId: rootId, root });
    for (const [node, id] of ids) {
      if (node.name !== undefined) this.sources.set(node, { sourceId: id, root });
    }
    return root;
  }

  /** Told of each node added, in document order: a copy's root comes before what is inside it. */
  added(node: ImportedNode, id: NodeId): void {
    const from = this.copied.get(node);
    if (from !== undefined) this.generator.copying?.(from);
    const source = this.sources.get(node);
    if (source === undefined) return;
    const { sourceId, root } = source;
    if (node === root) {
      this.rootIds.set(root, id);
      return;
    }
    if (!this.count.take()) return;
    let copy = this.listed.get(root);
    if (copy === undefined) {
      const rootSource = (this.sources.get(root) as { sourceId: NodeId }).sourceId;
      copy = { sourceId: rootSource, id: this.rootIds.get(root) as NodeId, named: [] };
      this.listed.set(root, copy);
      this.copies.push(copy);
    }
    copy.named.push({ sourceId, id });
  }

  output(): CopiesOutput {
    return this.count.cut ? { copies: this.copies, namedCut: true } : { copies: this.copies };
  }
}

/**
 * Node `rootId` of `doc` and everything under it, copied, with no ID: what a duplicate is made of.
 * `copied`, when given, is told the node each copy is of.
 */
export function copySubtree(
  doc: Document,
  children: ReadonlyMap<ParentId, readonly NodeId[]>,
  rootId: NodeId,
  copied?: (copy: ImportedNode, id: NodeId) => void,
): ImportedNode {
  const root = copyNode(doc.nodes[rootId] as Node);
  copied?.(root, rootId);
  // Iterative, so a deep subtree cannot overflow the call stack.
  const stack: [NodeId, ImportedNode][] = [[rootId, root]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [id, copy] = entry;
    for (const child of children.get(id) ?? []) {
      const childCopy = copyNode(doc.nodes[child] as Node);
      copied?.(childCopy, child);
      copy.children.push(childCopy);
      stack.push([child, childCopy]);
    }
  }
  return root;
}

function copyNode(node: Node): ImportedNode {
  const { type, tag, hidden, locked } = node;
  const styles = { ...node.styles };
  const base = { type, tag, ...givenName(node), styles, hidden, locked, children: [] };
  if (node.type === "Text") {
    if (node.ranges === undefined) return { ...base, text: node.text };
    return { ...base, text: node.text, ranges: copyRanges(node.ranges) };
  }
  if (node.type === "Image") return { ...base, src: node.src };
  if (node.type === "Svg") return { ...base, markup: node.markup };
  return base;
}

/** The `name` of a node that has one, and no field at all for one that has none. */
function givenName({ name }: { name?: string }): { name?: string } {
  return name === undefined ? {} : { name };
}

/**
 * A subtree to add, with where its root goes. A root placed on a page is an artboard: it takes
 * `position`, or else goes to the right of the page's artboards. `copyOf`: the artboard it is a copy
 * of, as wide as it.
 */
export type Placement = {
  node: ImportedNode;
  parent: ParentId;
  sortKey: SortKey;
  position?: Position;
  copyOf?: NodeId;
};

/**
 * The `add` patches, in `nodes` and `relations`, of every node of `placements`, each with a new ID
 * from `ids`, in document order; children get sort keys of their own. Returns the roots' IDs, in the
 * order of `placements`. Siblings already in `doc` keep their sort keys. The roots placed on a page
 * without a `position` are placed one after the other, to the right of its artboards; when one
 * would pass `MAX_COORDINATE`, or needs a width `widths` lacks, nothing is added and the reason is
 * returned instead. `added`, when
 * given, is told the ID of each node added, in document order.
 */
export function addSubtrees(
  doc: Document,
  placements: readonly Placement[],
  ids: IdGenerator,
  widths: ArtboardWidths,
  added?: (node: ImportedNode, id: NodeId) => void,
):
  | { ok: true; patches: Patch[]; nodeIds: NodeId[] }
  | { ok: false; message: string }
  | UnmeasuredFailure {
  const patches: Patch[] = [];
  const nodeIds: NodeId[] = [];
  // Iterative, so a deep tree cannot overflow the call stack. `root` marks the placed subtrees.
  const stack: [ImportedNode, ParentId, SortKey, Position | undefined][] = [];
  const placers = new Map<ParentId, ArtboardPlacer>();
  const positions: (Position | undefined)[] = [];
  for (const [i, { node, parent, position, copyOf }] of placements.entries()) {
    if (!Object.hasOwn(doc.pages, parent)) {
      positions.push(undefined);
    } else if (position !== undefined) {
      positions.push({ ...position });
    } else {
      let placer = placers.get(parent);
      if (placer === undefined) {
        placer = artboardPlacer(doc, parent, widths);
        placers.set(parent, placer);
      }
      const next = placer.next(node.styles, copyOf ?? i);
      if (next === null) {
        return widths.refusal() ?? { ok: false, message: noRoomForArtboards(parent) };
      }
      positions.push(next);
    }
  }
  // Once they are all placed: every width missing is asked for at once.
  const unmeasured = widths.refusal();
  if (unmeasured !== undefined) return unmeasured;
  const roots = new Set<ImportedNode>();
  for (let i = placements.length - 1; i >= 0; i--) {
    const { node, parent, sortKey } = placements[i] as Placement;
    roots.add(node);
    stack.push([node, parent, sortKey, positions[i]]);
  }
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [imported, parent, sortKey, position] = entry;
    // Reserves the ID: `next` only skips IDs already in `doc`, and the counter never goes back.
    const id = ids.next(doc);
    if (roots.has(imported)) nodeIds.push(id);
    added?.(imported, id);
    const relation: Relation =
      position === undefined ? { parent, sortKey } : { parent, sortKey, position };
    patches.push(
      { op: "add", path: ["nodes", id], value: toNode(imported) },
      { op: "add", path: ["relations", id], value: relation },
    );
    const { children } = imported;
    const keys = keysBetween(null, null, children.length);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push([children[i] as ImportedNode, id, keys[i] as SortKey, undefined]);
    }
  }
  return { ok: true, patches, nodeIds };
}

/** Ranges with styles of their own: a node never shares an object with another. */
function copyRanges(ranges: readonly TextRange[]): TextRange[] {
  return ranges.map(({ start, end, styles }) => ({ start, end, styles: { ...styles } }));
}

function toNode(imported: ImportedNode): Node {
  const { type, tag, styles, hidden, locked, text, ranges, src, markup } = imported;
  const base = { ...givenName(imported), tag, styles: { ...styles }, hidden, locked };
  // `ImportedNode` guarantees the tag and the field of each type.
  if (type === "Text") {
    if (ranges === undefined || ranges.length === 0)
      return { type, ...base, text: text ?? "" } as Node;
    return { type, ...base, text: text ?? "", ranges: copyRanges(ranges) } as Node;
  }
  if (type === "Image") return { type, ...base, src: src ?? "" } as Node;
  if (type === "Svg") return { type, ...base, markup: markup ?? "" } as Node;
  return { type, ...base } as Node;
}

/** Every node of the subtrees rooted at `roots`, depth first, in document order. */
export function subtreeIds(
  children: ReadonlyMap<ParentId, readonly NodeId[]>,
  roots: readonly NodeId[],
): NodeId[] {
  const out: NodeId[] = [];
  for (const root of roots) {
    const stack: NodeId[] = [root];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      out.push(id);
      const own = children.get(id);
      if (own) for (let i = own.length - 1; i >= 0; i--) stack.push(own[i] as NodeId);
    }
  }
  return out;
}

/** The `remove` patches of `ids`, in `nodes` and in `relations`. */
export function removeNodes(ids: readonly NodeId[]): Patch[] {
  const patches: Patch[] = [];
  for (const id of ids) {
    patches.push({ op: "remove", path: ["nodes", id] }, { op: "remove", path: ["relations", id] });
  }
  return patches;
}
