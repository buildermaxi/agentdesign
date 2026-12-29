import {
  type Document,
  IMAGE_TAG,
  type NodeId,
  type NodeTag,
  type PageId,
  type ParentId,
  type Relation,
  SVG_TAG,
} from "./document.ts";
import {
  enterTag,
  type NestingContext,
  type NestingViolation,
  nestingViolation,
  PAGE_CONTEXT,
} from "./nesting.ts";

/**
 * Readers of a valid document (see `validateDocument`). They walk `relations` on every call:
 * there is no cache. To read many parents' children, build `childrenIndex` once rather than
 * calling `getChildren` for each.
 */

/** Children of a page or a node, in `sortKey` order. */
export function getChildren(doc: Document, parentId: ParentId): NodeId[] {
  const { relations } = doc;
  const children: NodeId[] = [];
  for (const id in relations) {
    if (!Object.hasOwn(relations, id)) continue;
    if ((relations[id] as Relation).parent === parentId) children.push(id);
  }
  return sortIdsByKey(children, relations);
}

/** The `white-space` a child of `parentId` inherits: the nearest one set there or above. */
export function whiteSpaceAt(doc: Document, parentId: ParentId | undefined): string | undefined {
  let id = parentId;
  while (id !== undefined && Object.hasOwn(doc.nodes, id)) {
    const value = doc.nodes[id]?.styles["white-space"];
    if (value !== undefined) return value;
    id = doc.relations[id]?.parent;
  }
  return undefined;
}

/** Pages in `sortKey` order. */
export function getPages(doc: Document): PageId[] {
  const { pages } = doc;
  const ids = Object.keys(pages);
  return sortIdsByKey(ids, pages);
}

/** Every descendant of a node, in document order (depth first, children in `sortKey` order). */
export function getDescendants(
  doc: Document,
  nodeId: NodeId,
  children: ReadonlyMap<ParentId, readonly NodeId[]> = childrenIndex(doc),
): NodeId[] {
  const descendants: NodeId[] = [];
  // Iterative, so a deep tree cannot overflow the call stack.
  const first = children.get(nodeId);
  if (!first) return descendants;
  const stack: NodeId[] = [];
  for (let i = first.length - 1; i >= 0; i--) stack.push(first[i] as NodeId);
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    descendants.push(id);
    const own = children.get(id);
    if (own) for (let i = own.length - 1; i >= 0; i--) stack.push(own[i] as NodeId);
  }
  return descendants;
}

/** Every parent's children, in `sortKey` order. */
export function childrenIndex(doc: Document): Map<ParentId, NodeId[]> {
  const { relations } = doc;
  const index = new Map<ParentId, NodeId[]>();
  for (const [id, relation] of Object.entries(relations)) {
    const siblings = index.get(relation.parent);
    if (siblings) siblings.push(id);
    else index.set(relation.parent, [id]);
  }
  for (const siblings of index.values()) {
    if (siblings.length > 1) sortIdsByKey(siblings, relations);
  }
  return index;
}

/** A subtree to place, reduced to what the nesting rule reads: tags. */
export type TagTree = { tag: NodeTag; children: readonly TagTree[] };

export type NestingResult =
  | { ok: true }
  | {
      ok: false;
      reason: NestingViolation | "unknown-parent" | "parent-not-frame" | "cycle";
      message: string;
    };

/**
 * Says whether `subtrees`, in order, can be placed under `parentId` without breaking the HTML
 * nesting rule. Commands call it to reject a change before writing anything.
 */
export function checkNesting(
  doc: Document,
  parentId: ParentId,
  subtrees: readonly TagTree[],
): NestingResult {
  const context = parentContext(doc, parentId);
  if ("reason" in context) return context;

  // Iterative, so a deep subtree cannot overflow the call stack. Pushed in reverse, so the first
  // violation in document order is the one reported.
  const stackTrees: TagTree[] = [];
  const stackContexts: NestingContext[] = [];
  for (let i = subtrees.length - 1; i >= 0; i--) {
    stackTrees.push(subtrees[i] as TagTree);
    stackContexts.push(context);
  }
  while (stackTrees.length > 0) {
    const tree = stackTrees.pop() as TagTree;
    const treeContext = stackContexts.pop() as NestingContext;
    const violation = nestingViolation(treeContext, tree.tag);
    if (violation) return { ok: false, ...violation };
    if ((tree.tag === IMAGE_TAG || tree.tag === SVG_TAG) && tree.children.length > 0) {
      return {
        ok: false,
        reason: "parent-not-frame",
        message:
          tree.tag === IMAGE_TAG
            ? "An `img` has no children: an image is a leaf."
            : "An `svg` has no children: an Svg node is a leaf.",
      };
    }
    const childContext = enterTag(treeContext, tree.tag);
    for (let i = tree.children.length - 1; i >= 0; i--) {
      stackTrees.push(tree.children[i] as TagTree);
      stackContexts.push(childContext);
    }
  }
  return { ok: true };
}

/** The nesting context of a new child of `parentId`, built from the top of its page down. */
function parentContext(
  doc: Document,
  parentId: ParentId,
): NestingContext | (NestingResult & { ok: false }) {
  const tags: NodeTag[] = [];
  const seen = new Set<NodeId>();
  let id = parentId;
  while (!Object.hasOwn(doc.pages, id)) {
    const node = Object.hasOwn(doc.nodes, id) ? doc.nodes[id] : undefined;
    const relation = Object.hasOwn(doc.relations, id) ? doc.relations[id] : undefined;
    if (!node || !relation) {
      return { ok: false, reason: "unknown-parent", message: `\`${id}\` is not a page or a node.` };
    }
    if (id === parentId && node.type !== "Frame") {
      return {
        ok: false,
        reason: "parent-not-frame",
        message:
          node.type === "Image"
            ? `\`${id}\` is an Image: an image has no children.`
            : node.type === "Svg"
              ? `\`${id}\` is an Svg: its content is its markup, it has no child nodes.`
              : `\`${id}\` is not a Frame: it cannot have children.`,
      };
    }
    if (seen.has(id)) {
      return { ok: false, reason: "cycle", message: `\`${id}\` does not lead up to a page.` };
    }
    seen.add(id);
    tags.push(node.tag);
    id = relation.parent;
  }
  return tags.reduceRight(enterTag, PAGE_CONTEXT);
}

function sortIdsByKey(ids: string[], entries: Record<string, { sortKey: string }>): string[] {
  if (ids.length > 1) {
    ids.sort((a, b) => {
      const ka = (entries[a] as { sortKey: string }).sortKey;
      const kb = (entries[b] as { sortKey: string }).sortKey;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  }
  return ids;
}
