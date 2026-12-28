import {
  checkNesting,
  type Document,
  layoutContext,
  type NodeId,
  type PageId,
  type ParentId,
  type Styles,
  type TagTree,
  type Tokens,
} from "@opendesign/core";

/**
 * The layers panel's rules, pure: which rows show, where a dragged row lands, and what the keys
 * do. The panel only draws what these return.
 */

/** One visible row of the tree. */
export type LayerRow = {
  readonly id: NodeId;
  /** 0 for an artboard. */
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
};

/** How a frame lays out its children, as its row's icon shows it. */
export type FrameLayout = "rows" | "columns" | "grid" | "none";

/**
 * The layout of a frame with `styles`, as core reads it for a child in the flow: a vertical stack
 * is `rows`, a horizontal one `columns` (reversed or not), and anything but a flex or grid
 * container has none. `tokens` are read in their first mode.
 */
export function frameLayout(styles: Readonly<Styles>, tokens: Tokens): FrameLayout {
  const context = layoutContext({ tag: "div", styles: {} }, styles, tokens);
  if (context.kind === "flex") return context.main === "y" ? "rows" : "columns";
  return context.kind === "grid" ? "grid" : "none";
}

/**
 * The visible rows of page `page`, in document order: a node's children show while it is
 * expanded. Iterative, so a deep tree cannot overflow the call stack.
 */
export function flattenRows(
  page: PageId,
  childrenOf: (parent: ParentId) => readonly NodeId[],
  expanded: ReadonlySet<NodeId>,
): LayerRow[] {
  const rows: LayerRow[] = [];
  const stack: { id: NodeId; depth: number }[] = [];
  const push = (ids: readonly NodeId[], depth: number) => {
    for (let i = ids.length - 1; i >= 0; i--) stack.push({ id: ids[i]!, depth });
  };
  push(childrenOf(page), 0);
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const kids = childrenOf(item.id);
    const open = kids.length > 0 && expanded.has(item.id);
    rows.push({ id: item.id, depth: item.depth, hasChildren: kids.length > 0, expanded: open });
    if (open) push(kids, item.depth + 1);
  }
  return rows;
}

/** Where on a row the pointer is: above it, inside it, or below it. */
export type DropZone = "before" | "into" | "after";

/** The part of a row's height, from each edge, that drops beside a frame rather than into it. */
export const DROP_EDGE_SHARE = 0.25;

/** The zone of a row at `offset` pixels from its top, out of `height`. */
export function zoneAt(offset: number, height: number, frame: boolean): DropZone {
  if (!frame) return offset < height / 2 ? "before" : "after";
  if (offset < height * DROP_EDGE_SHARE) return "before";
  if (offset > height * (1 - DROP_EDGE_SHARE)) return "after";
  return "into";
}

/** Where dragged layers would land, as `moveNodes` counts it, or why they cannot. */
export type LayerDrop =
  | {
      ok: true;
      parent: ParentId;
      /** Among the parent's children, the moved ones left out. */
      index: number;
      /** The row the indicator is drawn on, and how. */
      row: number;
      zone: DropZone;
      /** The depth of the line drawn for `before` and `after`. */
      depth: number;
    }
  | { ok: false; message: string };

/**
 * Where `moving` lands when dropped on row `row` of `rows` in `zone`, or past the last row when
 * `row` is `rows.length`: then at the end of the page, as artboards. `null` when the drop is on
 * a moved row itself, which would leave everything in place. A drop into a moved node or under it,
 * or one the HTML nesting rule refuses, is not offered: its reason is.
 */
export function layerDrop(
  doc: Document,
  page: PageId,
  rows: readonly LayerRow[],
  row: number,
  zone: DropZone,
  moving: readonly NodeId[],
  childrenOf: (parent: ParentId) => readonly NodeId[],
): LayerDrop | null {
  // A moved node an agent deleted meanwhile: nothing to drop.
  if (moving.some((id) => !Object.hasOwn(doc.nodes, id))) return null;
  const moved = new Set(moving);
  const remaining = (parent: ParentId) => childrenOf(parent).filter((id) => !moved.has(id));
  let parent: ParentId;
  let index: number;
  let depth = 0;
  const target = rows[row];
  if (target === undefined) {
    parent = page;
    index = remaining(page).length;
  } else {
    if (moved.has(target.id)) return null;
    const isFrame = doc.nodes[target.id]?.type === "Frame";
    const targetParent = doc.relations[target.id]?.parent;
    if (targetParent === undefined) return null;
    if (zone === "into" && isFrame) {
      parent = target.id;
      index = remaining(target.id).length;
    } else if (zone === "after" && target.expanded) {
      // Below an open frame's row is above its first child.
      parent = target.id;
      index = 0;
      depth = target.depth + 1;
    } else {
      parent = targetParent;
      const position = remaining(parent).indexOf(target.id);
      index = zone === "after" ? position + 1 : position;
      depth = target.depth;
    }
  }
  if (moved.has(parent) || hasMovedAncestor(doc, parent, moved)) {
    return { ok: false, message: "A layer cannot go inside itself." };
  }
  const nesting = checkNesting(
    doc,
    parent,
    moving.map((id) => tagTree(doc, id, childrenOf)),
  );
  if (!nesting.ok) return { ok: false, message: nesting.message };
  const shownRow = target === undefined ? rows.length - 1 : row;
  const shownZone: DropZone = target === undefined ? "after" : zone;
  return { ok: true, parent, index, row: shownRow, zone: shownZone, depth };
}

function hasMovedAncestor(doc: Document, id: ParentId, moved: ReadonlySet<NodeId>): boolean {
  const seen = new Set<string>();
  for (let current = doc.relations[id]?.parent; current !== undefined;) {
    if (moved.has(current)) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    current = doc.relations[current]?.parent;
  }
  return false;
}

/** The tags of node `root`'s subtree, for the nesting rule. Iterative: a deep tree cannot overflow the stack. */
function tagTree(
  doc: Document,
  root: NodeId,
  childrenOf: (parent: ParentId) => readonly NodeId[],
): TagTree {
  const top = { tag: doc.nodes[root]!.tag, children: [] as TagTree[] };
  const stack: [NodeId, TagTree[]][] = [[root, top.children]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [id, out] = entry;
    for (const child of childrenOf(id)) {
      const tree = { tag: doc.nodes[child]!.tag, children: [] as TagTree[] };
      out.push(tree);
      stack.push([child, tree.children]);
    }
  }
  return top;
}

/** What a key does in the tree, given the cursor's row. */
export type TreeKeyAction =
  | { kind: "cursor"; row: number }
  | { kind: "expand"; id: NodeId }
  | { kind: "collapse"; id: NodeId }
  | null;

/**
 * Arrow keys in the tree, from the cursor's row `cursor` (-1 for none): up and down move the
 * cursor; right opens a closed row, or goes to its first child; left closes an open row, or goes
 * to its parent.
 */
export function treeKey(rows: readonly LayerRow[], cursor: number, key: string): TreeKeyAction {
  if (rows.length === 0) return null;
  const current = rows[cursor];
  switch (key) {
    case "ArrowDown":
      return { kind: "cursor", row: Math.min(rows.length - 1, cursor + 1) };
    case "ArrowUp":
      return { kind: "cursor", row: current === undefined ? 0 : Math.max(0, cursor - 1) };
    case "Home":
      return { kind: "cursor", row: 0 };
    case "End":
      return { kind: "cursor", row: rows.length - 1 };
    case "ArrowRight":
      if (current === undefined || !current.hasChildren) return null;
      if (!current.expanded) return { kind: "expand", id: current.id };
      return { kind: "cursor", row: cursor + 1 };
    case "ArrowLeft": {
      if (current === undefined) return null;
      if (current.expanded) return { kind: "collapse", id: current.id };
      for (let i = cursor - 1; i >= 0; i--) {
        if (rows[i]!.depth < current.depth) return { kind: "cursor", row: i };
      }
      return null;
    }
    default:
      return null;
  }
}

/** The ancestors of node `id` below the page, nearest first. */
export function ancestorsOf(id: NodeId, parentOf: (id: NodeId) => ParentId | undefined): NodeId[] {
  const out: NodeId[] = [];
  const seen = new Set<string>([id]);
  for (let current = parentOf(id); current !== undefined; current = parentOf(current)) {
    if (seen.has(current)) break;
    seen.add(current);
    // A page has no parent: it ends the walk without being an ancestor node.
    if (parentOf(current) === undefined) break;
    out.push(current);
  }
  return out;
}

/** The first and last rows to draw for a scroll offset and a height, with `overscan` rows around. */
export function visibleRange(
  count: number,
  rowHeight: number,
  scrollTop: number,
  height: number,
  overscan: number,
): { start: number; end: number } {
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(count, Math.ceil((scrollTop + height) / rowHeight) + overscan);
  return { start, end: Math.max(start, end) };
}
