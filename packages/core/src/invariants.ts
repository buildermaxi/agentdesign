import type { Document, NodeId, ParentId } from "./document.ts";
import {
  enterTag,
  type NestingContext,
  type NestingViolation,
  nestingViolation,
  PAGE_CONTEXT,
} from "./nesting.ts";
import { getPages } from "./tree.ts";

export type InvariantReason =
  /** A relation whose ID is not a node. */
  | "missing-node"
  /** A node with no relation. */
  | "missing-relation"
  /** A `parent` that is neither a page nor a node. */
  | "unknown-parent"
  /** A `parent` that is a node of another type than `Frame`. */
  | "parent-not-frame"
  /** Walking up the parents from this node comes back to it instead of reaching a page. */
  | "cycle"
  /** Two pages, or two children of the same parent, share a `sortKey`. */
  | "duplicate-sort-key"
  /** A child of a page (an artboard) without a `position`. */
  | "missing-position"
  /** A `position` on a node whose parent is not a page: only an artboard has one. */
  | "unexpected-position"
  | NestingViolation;

export type InvariantError = { path: string[]; reason: InvariantReason; message: string };

/**
 * Checks the invariants across entries of a document whose shape is valid: every node has one
 * relation, every parent exists and is a page or a `Frame`, exactly the children of a page have a
 * position, every node leads up to a page, sort keys are unique among siblings, and the tree follows
 * the HTML nesting rule.
 */
export function checkInvariants(doc: Document): InvariantError[] {
  const errors: InvariantError[] = [];
  const parentErrors: InvariantError[] = [];
  const siblingKeyErrors: InvariantError[] = [];
  const { pages, nodes, relations } = doc;

  // Single pass over `relations`: checks missing nodes, parents, sibling sort keys, and builds the
  // parent -> children map needed for the nesting walk. Errors are buffered per category so the
  // returned order stays: missing-node, missing-relation, parent, cycle, sort-key, nesting.
  const children = new Map<ParentId, NodeId[]>();
  const siblingKeys = new Map<ParentId, string | Set<string>>();
  let relationCount = 0;
  let missingNodeCount = 0;

  for (const [id, relation] of Object.entries(relations)) {
    relationCount++;
    const hasNode = Object.hasOwn(nodes, id);
    if (!hasNode) {
      missingNodeCount++;
      errors.push(error(["relations", id], "missing-node", `No node has the ID \`${id}\`.`));
    }

    const { parent, sortKey } = relation;
    const onPage = Object.hasOwn(pages, parent);
    if (onPage && relation.position === undefined) {
      parentErrors.push(
        error(
          ["relations", id],
          "missing-position",
          `\`${id}\` is an artboard without a position.`,
        ),
      );
    } else if (!onPage && relation.position !== undefined) {
      parentErrors.push(
        error(
          ["relations", id, "position"],
          "unexpected-position",
          `\`${id}\` is not an artboard: only a child of a page has a position.`,
        ),
      );
    }
    if (!onPage) {
      const parentNode = Object.hasOwn(nodes, parent) ? nodes[parent] : undefined;
      if (!parentNode) {
        parentErrors.push(
          error(
            ["relations", id, "parent"],
            "unknown-parent",
            `\`${parent}\` is not a page or a node.`,
          ),
        );
      } else if (parentNode.type !== "Frame") {
        parentErrors.push(
          error(["relations", id, "parent"], "parent-not-frame", `\`${parent}\` is not a Frame.`),
        );
      }
    }

    const existing = siblingKeys.get(parent);
    if (existing === undefined) {
      siblingKeys.set(parent, sortKey);
    } else if (typeof existing === "string") {
      if (existing === sortKey) {
        siblingKeyErrors.push(
          error(["relations", id, "sortKey"], "duplicate-sort-key", "A sibling has this sortKey."),
        );
      } else {
        siblingKeys.set(parent, new Set([existing, sortKey]));
      }
    } else if (existing.has(sortKey)) {
      siblingKeyErrors.push(
        error(["relations", id, "sortKey"], "duplicate-sort-key", "A sibling has this sortKey."),
      );
    } else {
      existing.add(sortKey);
    }

    // `checkNestingRule` skips relations without a node, so exclude them from the child index.
    if (hasNode) {
      const siblings = children.get(parent);
      if (siblings) siblings.push(id);
      else children.set(parent, [id]);
    }
  }

  // If every relation matches a node and the counts match, every node has a relation.
  const nodeIds = Object.keys(nodes);
  if (missingNodeCount > 0 || nodeIds.length !== relationCount) {
    for (let i = 0; i < nodeIds.length; i++) {
      const id = nodeIds[i] as NodeId;
      if (!Object.hasOwn(relations, id)) {
        errors.push(error(["nodes", id], "missing-relation", `\`${id}\` has no relation.`));
      }
    }
  }

  appendAll(errors, parentErrors);

  // Walk down from pages in document order. Every reached node leads up to a page (acyclic), so if
  // every relation is reached, no cycle can exist and `checkCycles` can be skipped.
  const nestingErrors: InvariantError[] = [];
  const visitedCount = checkNestingRule(doc, children, nestingErrors);

  if (visitedCount < relationCount) checkCycles(doc, errors);

  checkPageSortKeys(pages, errors);
  appendAll(errors, siblingKeyErrors);
  appendAll(errors, nestingErrors);
  return errors;
}

/** Walks up from every node once in all, so a cycle is found without looping on it. */
function checkCycles({ relations }: Document, errors: InvariantError[]): void {
  const state = new Map<NodeId, 1 | 2>(); // 1 = walking, 2 = done
  const walked: NodeId[] = [];
  for (const [start, startRelation] of Object.entries(relations)) {
    // A node whose parent is not in `relations` leaves the graph in one step and cannot be on a cycle.
    if (state.has(start) || !Object.hasOwn(relations, startRelation.parent)) continue;
    walked.length = 0;
    let id: ParentId = start;
    let relation = startRelation as Document["relations"][string] | undefined;
    while (relation !== undefined && !state.has(id)) {
      state.set(id, 1);
      walked.push(id);
      id = relation.parent;
      relation = Object.hasOwn(relations, id) ? relations[id] : undefined;
    }
    // Back on a node of this walk: the walk closed a loop, made of that node and the ones after it.
    if (state.get(id) === 1) {
      for (let i = walked.indexOf(id); i < walked.length; i++) {
        const member = walked[i] as NodeId;
        errors.push(
          error(
            ["relations", member, "parent"],
            "cycle",
            `\`${member}\` does not lead up to a page.`,
          ),
        );
      }
    }
    for (let i = 0; i < walked.length; i++) state.set(walked[i] as NodeId, 2);
  }
}

function checkPageSortKeys(pages: Document["pages"], errors: InvariantError[]): void {
  const pageKeys = new Set<string>();
  for (const [id, { sortKey }] of Object.entries(pages)) {
    if (pageKeys.has(sortKey)) {
      errors.push(
        error(["pages", id, "sortKey"], "duplicate-sort-key", "Another page has this sortKey."),
      );
    }
    pageKeys.add(sortKey);
  }
}

/**
 * Walks down from the pages, in document order. Each node has one parent, so each is reached at
 * most once, and a node on a cycle is never reached: the walk ends even on a cyclic document.
 * Returns the number of distinct nodes reached.
 */
function checkNestingRule(
  doc: Document,
  children: Map<ParentId, NodeId[]>,
  errors: InvariantError[],
): number {
  if (children.size === 0) return 0;

  const { nodes, relations } = doc;
  const stackIds: NodeId[] = [];
  const stackContexts: NestingContext[] = [];
  // Sort each reachable parent's children on demand and push in reverse so they pop in document order.
  const push = (ids: NodeId[] | undefined, context: NestingContext) => {
    if (!ids) return;
    if (ids.length > 1) {
      ids.sort((a, b) => {
        const ka = (relations[a] as Document["relations"][string]).sortKey;
        const kb = (relations[b] as Document["relations"][string]).sortKey;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    }
    for (let i = ids.length - 1; i >= 0; i--) {
      stackIds.push(ids[i] as NodeId);
      stackContexts.push(context);
    }
  };

  const pages = getPages(doc);
  for (let i = pages.length - 1; i >= 0; i--)
    push(children.get(pages[i] as ParentId), PAGE_CONTEXT);
  let visited = 0;
  while (stackIds.length > 0) {
    const id = stackIds.pop() as NodeId;
    const context = stackContexts.pop() as NestingContext;
    const node = Object.hasOwn(nodes, id) ? nodes[id] : undefined;
    // A relation without a node, reported above.
    if (!node) continue;
    visited++;
    const violation = nestingViolation(context, node.tag);
    if (violation) errors.push(error(["nodes", id, "tag"], violation.reason, violation.message));
    push(children.get(id), enterTag(context, node.tag));
  }
  return visited;
}

function appendAll(target: InvariantError[], source: readonly InvariantError[]): void {
  for (let i = 0; i < source.length; i++) target.push(source[i] as InvariantError);
}

function error(path: string[], reason: InvariantReason, message: string): InvariantError {
  return { path, reason, message };
}
