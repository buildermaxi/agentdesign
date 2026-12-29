import { artboardSize } from "./artboards.ts";
import { stylesCompactor } from "./css-compact.ts";
import type { TextRange } from "./rich-text.ts";
import type { Styles } from "./css-styles.ts";
import { nodeName } from "./node-name.ts";
import { firstMode } from "./tokens.ts";
import { childrenIndex, getPages } from "./tree.ts";
import { missingNodes, type NodeRef, type UnknownIdsFailure } from "./unknown-ids.ts";
import type { Document, Node, NodeId, NodeTag, ParentId } from "./document.ts";

/**
 * What `get_tree` and `get_node` read of a document (#66): pure functions that run where the
 * document lives, so a read of one node does not carry the whole document across processes.
 * They never change the document.
 */

/** Longest `text` `get_tree` returns, in characters (code points). */
export const TREE_TEXT_LIMIT = 80;
/** Levels of children `get_tree` lists when `depth` is absent. */
export const DEFAULT_TREE_DEPTH = 1;
/** Most levels of children `get_tree` lists: the result must stay shallow enough to serialize. */
export const MAX_TREE_DEPTH = 100;

export type TreeEntry = {
  id: string;
  /** The name shown: the one given, or else the one derived from the node (`nodeName`). */
  name: string;
  /** Present when `name` is derived: no one gave the node a name. */
  named?: false;
  type: "Page" | Node["type"];
  /** Absent for a page. */
  tag?: NodeTag;
  /** How many children the entry has, listed or not. */
  childCount: number;
  /** An artboard's: where its top left corner is on its page's canvas (`Position`). */
  x?: number;
  y?: number;
  /** An artboard's, in the token mode read (the first by default): `null` when only a render tells (`artboardSize`). */
  width?: number | null;
  height?: number | null;
  /** A Text node's text, cut at `TREE_TEXT_LIMIT`. */
  text?: string;
  /** Present when `text` was cut. */
  textCut?: true;
  /** The children, in order, while `depth` allows; absent past it (`childCount` still counts them). */
  children?: TreeEntry[];
};

/** An ID a read is asked for that names nothing it reads (`UnknownIdsFailure`). */
export type ReadFailure = UnknownIdsFailure & { reason: "unknown-node" };

/**
 * The summarized tree: with no `nodeId`, every page in order with its artboards; otherwise the page
 * or node `nodeId`. `depth` is how many levels of children are listed under each of those roots.
 */
export function summarizeTree(
  doc: Document,
  nodeId: string | undefined,
  depth: number,
): { ok: true; pages: TreeEntry[] } | { ok: true; node: TreeEntry } | ReadFailure {
  const children = childrenIndex(doc);
  if (nodeId === undefined) {
    return { ok: true, pages: getPages(doc).map((id) => treeEntry(doc, children, id, depth)) };
  }
  const missing = unreadNodes(doc, [{ id: nodeId, orPage: true }]);
  if (missing !== undefined) return missing;
  return { ok: true, node: treeEntry(doc, children, nodeId, depth) };
}

/**
 * Those of `ids` that name something in the document: a page, a node, a comment or a reply, in
 * the order given (#167).
 */
export function heldIds(doc: Document, ids: readonly string[]): string[] {
  const comments = Object.values(doc.comments);
  return ids.filter(
    (id) =>
      isPage(doc, id) ||
      isNode(doc, id) ||
      Object.hasOwn(doc.comments, id) ||
      comments.some((comment) => Object.hasOwn(comment.replies, id)),
  );
}

/** Every ID that names something in the document: those `heldIds` keeps. */
export function documentIds(doc: Document): string[] {
  const { pages, nodes, comments } = doc;
  return [pages, nodes, comments, ...Object.values(comments).map(({ replies }) => replies)].flatMap(
    (held) => Object.keys(held),
  );
}

/**
 * The `get_tree` entries, with no children, of the nodes of `nodeIds` that are in the document, in
 * that order: a selection read just before the document may name a node deleted in between.
 */
export function entriesOf(doc: Document, nodeIds: readonly string[]): TreeEntry[] {
  const children = childrenIndex(doc);
  return nodeIds.filter((id) => isNode(doc, id)).map((id) => entryOf(doc, children, id));
}

export type NodeDetails =
  | {
      id: NodeId;
      type: Node["type"];
      /** The name shown: the one given, or else the one derived from the node (`nodeName`). */
      name: string;
      /** Present when `name` is derived: no one gave the node a name. */
      named?: false;
      tag: NodeTag;
      /** Longhands, as stored; with `compact`, shorthands in their place (`compactStyles`). */
      styles: Record<string, string>;
      /** Present for a Text node: its whole text, `\n` for a line break. */
      text?: string;
      /** A Text node's styled parts, present only when it has some (`TextRange`, #72). */
      ranges?: TextRange[];
      /** Present for an Image node: an image of the library, `asset://<sha256>`. */
      src?: string;
      /** Present for an Svg node: its sanitized `<svg>` markup, root attributes included. */
      markup?: string;
      hidden: boolean;
      locked: boolean;
      /** A page ID for an artboard. */
      parent: ParentId;
      /** Position among its siblings, from 0. */
      index: number;
      children: NodeId[];
    }
  | {
      id: string;
      type: "Page";
      name: string;
      /** Position among the pages, from 0. */
      index: number;
      /** The page's artboards. */
      children: NodeId[];
    };

/**
 * Everything about one node or page. `children` is `childrenIndex(doc)`, built once by a caller
 * that describes several nodes; absent, it is built here. `shown` gives the styles to answer for
 * those of the node and of a text's ranges: a copy, or `stylesCompactor`'s.
 */
export function describeNode(
  doc: Document,
  id: string,
  children: ReadonlyMap<ParentId, readonly NodeId[]> = childrenIndex(doc),
  shown: (styles: Styles) => Styles = (styles) => ({ ...styles }),
): { ok: true; node: NodeDetails } | ReadFailure {
  const own = [...(children.get(id) ?? [])];
  if (isPage(doc, id)) {
    const page = doc.pages[id] as Document["pages"][string];
    const index = getPages(doc).indexOf(id);
    return { ok: true, node: { id, type: "Page", name: page.name, index, children: own } };
  }
  const missing = unreadNodes(doc, [{ id, orPage: true }]);
  if (missing !== undefined) return missing;
  const node = doc.nodes[id] as Node;
  const relation = doc.relations[id] as Document["relations"][string];
  const index = (children.get(relation.parent) ?? []).indexOf(id);
  return {
    ok: true,
    node: {
      id,
      type: node.type,
      ...shownName(node, own.length),
      tag: node.tag,
      styles: shown(node.styles),
      ...(node.type === "Text" ? { text: node.text } : {}),
      ...(node.type === "Text" && node.ranges !== undefined
        ? { ranges: node.ranges.map((range) => ({ ...range, styles: shown(range.styles) })) }
        : {}),
      ...(node.type === "Image" ? { src: node.src } : {}),
      ...(node.type === "Svg" ? { markup: node.markup } : {}),
      hidden: node.hidden,
      locked: node.locked,
      parent: relation.parent,
      index,
      children: own,
    },
  };
}

/**
 * `describeNode` for each of `ids`, in order, with one children index for them all: those that are
 * neither a page nor a node fail the whole read, which names them all. With `compact`, styles are
 * written short (`stylesCompactor`).
 */
export function describeNodes(
  doc: Document,
  ids: readonly string[],
  compact = false,
): { ok: true; nodes: NodeDetails[] } | ReadFailure {
  const missing = unreadNodes(
    doc,
    ids.map((id) => ({ id, orPage: true })),
  );
  if (missing !== undefined) return missing;
  const children = childrenIndex(doc);
  const shown = compact ? stylesCompactor(doc.tokens) : undefined;
  const nodes: NodeDetails[] = [];
  for (const id of ids) {
    const described = describeNode(doc, id, children, shown);
    if (!described.ok) return described;
    nodes.push(described.node);
  }
  return { ok: true, nodes };
}

function treeEntry(
  doc: Document,
  children: Map<ParentId, NodeId[]>,
  rootId: string,
  depth: number,
): TreeEntry {
  // Iterative, so a deep tree cannot overflow the call stack.
  const root = entryOf(doc, children, rootId);
  const stack: [TreeEntry, number][] = [[root, depth]];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [entry, remaining] = item;
    if (remaining <= 0) continue;
    entry.children = (children.get(entry.id) ?? []).map((id) => entryOf(doc, children, id));
    for (const child of entry.children) stack.push([child, remaining - 1]);
  }
  return root;
}

/** The entry of `id`, with no children. `mode`: the token mode an artboard's size is read in. */
export function entryOf(
  doc: Document,
  children: Map<ParentId, NodeId[]>,
  id: string,
  mode: string = firstMode(doc.tokens),
): TreeEntry {
  const childCount = children.get(id)?.length ?? 0;
  if (isPage(doc, id)) {
    return {
      id,
      name: (doc.pages[id] as Document["pages"][string]).name,
      type: "Page",
      childCount,
    };
  }
  const node = doc.nodes[id] as Node;
  const { type, tag } = node;
  const entry: TreeEntry = { id, ...shownName(node, childCount), type, tag, childCount };
  const position = doc.relations[id]?.position;
  if (position !== undefined) {
    const { width, height } = artboardSize(node, doc.tokens, mode);
    Object.assign(entry, { x: position.x, y: position.y, width, height });
  }
  if (node.type === "Text") {
    const codePoints = Array.from(node.text);
    if (codePoints.length > TREE_TEXT_LIMIT) {
      entry.text = codePoints.slice(0, TREE_TEXT_LIMIT).join("");
      entry.textCut = true;
    } else {
      entry.text = node.text;
    }
  }
  return entry;
}

/** What a read says of a node's name, with `childCount` children. */
function shownName(node: Node, childCount: number): { name: string; named?: false } {
  const name = nodeName(node, () => childCount > 0);
  return node.name === undefined ? { name, named: false } : { name };
}

export function isPage(doc: Document, id: string): boolean {
  return Object.hasOwn(doc.pages, id);
}

export function isNode(doc: Document, id: string): boolean {
  return Object.hasOwn(doc.nodes, id);
}

/** `missingNodes`, as a read fails. */
export function unreadNodes(doc: Document, refs: Iterable<NodeRef>): ReadFailure | undefined {
  const missing = missingNodes(doc, refs);
  return missing === undefined ? undefined : { ...missing, reason: "unknown-node" };
}
