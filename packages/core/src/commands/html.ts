import { artboardPlacer, ArtboardWidths, noRoomForArtboards } from "../artboards.ts";
import type { Document, NodeId, ParentId, Position, Relation } from "../document.ts";
import {
  type ImportDiagnostic,
  type ImportedNode,
  importHtml,
  laysOutItems,
} from "../html-import.ts";
import type { Patch } from "../patch.ts";
import { keysBetween, type SortKey } from "../sort-key.ts";
import { checkNesting, childrenIndex, whiteSpaceAt } from "../tree.ts";
import { missingNodes } from "../unknown-ids.ts";
import {
  childCount,
  clampIndex,
  type Command,
  hasNode,
  type IndexDiagnostic,
  type InputResult,
  invalid,
  readIndex,
  readObject,
} from "./contract.ts";
import {
  addSubtrees,
  type CopiesOutput,
  CopyTracker,
  MAX_NAMED_NODES,
  NamedCount,
  type Placement,
  removeNodes,
  subtreeIds,
} from "./subtree.ts";

/**
 * `notAdded`: the `src` of `img` elements the caller could not add to the image library and
 * reports itself (#129): the import drops them without a diagnostic of its own.
 */
export type InsertHtmlInput = (
  | { parent: ParentId; index: number | undefined; replace: undefined; html: string }
  | { parent: undefined; index: undefined; replace: NodeId; html: string }
) & { notAdded: string[] | undefined };
/** A node the HTML named, with its new ID. */
export type NamedNode = { id: NodeId; name: string };

export type InsertHtmlOutput = CopiesOutput & {
  /** The top-level nodes inserted, in order. */
  nodeIds: NodeId[];
  /**
   * The nodes inserted whose name the HTML writes (`ImportHtmlOptions.named`), in document order,
   * names need not be unique, so it is a list. The named nodes an `od-clone` brings are in
   * `copies`, which shares the bound of this list (`MAX_NAMED_NODES` in all).
   */
  named: NamedNode[];
  /** The import's, after an `index-clamped` one when `index` was past the end. */
  diagnostics: (IndexDiagnostic | ImportDiagnostic)[];
  /** In replace mode only: the replaced node, as `deleteNodes` gives its roots. */
  deleted?: NodeId[];
  /** In replace mode only: how many nodes were removed, the replaced node's descendants included. */
  deletedCount?: number;
};

/** How many of the import's diagnostics a refused replacement quotes in its message. */
const QUOTED_DIAGNOSTICS = 5;

/**
 * Converts `html` with `importHtml` and inserts its top-level nodes at `index` among the children
 * of `parent` (at the end if absent), or, with `replace`, in place of that node, which is deleted
 * with its subtree in the same command. Returns the top-level nodes, and `named`: the nodes the HTML
 * names, with their IDs, so an agent styles them without reading the tree, as `copies` gives it the
 * named nodes inside each clone. An `<od-clone node="ID">` element in `html` is a copy of
 * node `ID`'s subtree, read from the document before anything changes (`CLONE_TAG`). Only `add`
 * patches, plus the replaced node's `remove` ones: siblings keep their sort keys. Rejected as a
 * whole if the destination breaks the nesting rule. HTML with nothing to keep succeeds with no
 * patch and its diagnostics, except in replace mode: there it is rejected, so the node stays.
 */
export const insertHtml: Command<InsertHtmlInput, InsertHtmlOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["html"], ["parent", "index", "replace", "notAdded"]);
    if (!fields.ok) return fields;
    const { parent, replace, html } = fields.value;
    if (typeof html !== "string") return invalid("`html` must be a string.");
    const notAdded = readSources(fields.value.notAdded);
    if (!notAdded.ok) return notAdded;
    if (replace !== undefined) {
      if (typeof replace !== "string") return invalid("`replace` must be an ID.");
      if (parent !== undefined || fields.value.index !== undefined) {
        return invalid(
          "Give either `parent` (and `index`) or `replace`: the replacement takes the node's place.",
        );
      }
      return {
        ok: true,
        value: { parent: undefined, index: undefined, replace, html, notAdded: notAdded.value },
      };
    }
    if (parent === undefined) return invalid("Give `parent`, or `replace` to replace a node.");
    if (typeof parent !== "string") return invalid("`parent` must be an ID.");
    const index = readIndex(fields.value.index);
    if (!index.ok) return index;
    return {
      ok: true,
      value: { parent, index: index.value, replace: undefined, html, notAdded: notAdded.value },
    };
  },
  compute(doc, input, { ids, widths: measured }) {
    const { replace } = input;
    const missing = missingNodes(doc, [
      replace === undefined ? { id: input.parent, orPage: true } : { id: replace },
    ]);
    if (missing !== undefined) return missing;
    const children = childrenIndex(doc);
    let parent: ParentId;
    let before: SortKey | null;
    let after: SortKey | null;
    if (input.replace !== undefined) {
      const relation = doc.relations[input.replace] as Relation;
      parent = relation.parent;
      const siblings = children.get(parent) as NodeId[];
      const position = siblings.indexOf(input.replace);
      before = sortKeyAt(doc, siblings, position - 1);
      after = sortKeyAt(doc, siblings, position + 1);
    } else {
      parent = input.parent;
      before = null;
      after = null;
    }

    const destination = Object.hasOwn(doc.nodes, parent) ? doc.nodes[parent] : undefined;
    const flexParent = destination !== undefined && laysOutItems(destination.styles, doc.tokens);
    const count = new NamedCount();
    const copies = new CopyTracker(doc, children, ids, count);
    const clone = (id: string): ImportedNode | undefined =>
      hasNode(doc, id) ? copies.copy(id) : undefined;
    const namedNodes = new Set<ImportedNode>();
    const named = (node: ImportedNode) => {
      if (namedNodes.size <= MAX_NAMED_NODES) namedNodes.add(node);
    };
    const { nodes, diagnostics } = importHtml(input.html, doc.tokens, {
      flexParent,
      whiteSpace: whiteSpaceAt(doc, parent),
      clone,
      named,
      ...(input.notAdded === undefined ? {} : { notAdded: new Set(input.notAdded) }),
    });
    // Also checks that `parent` is a page or a Frame, even when there is nothing to insert.
    const nesting = checkNesting(doc, parent, nodes);
    if (!nesting.ok) return invalid(nesting.message);

    const patches: Patch[] = [];
    let deletedCount: number | undefined;
    let clampDiagnostics: IndexDiagnostic[] = [];
    if (input.replace !== undefined) {
      if (nodes.length === 0) return nothingToReplaceWith(input.replace, diagnostics);
      const removed = subtreeIds(children, [input.replace]);
      for (const patch of removeNodes(removed)) patches.push(patch);
      deletedCount = removed.length;
    } else {
      const siblings = children.get(parent) ?? [];
      const clamped = clampIndex(input.index, siblings.length, childCount(siblings.length));
      const { index } = clamped;
      clampDiagnostics = clamped.diagnostics;
      before = sortKeyAt(doc, siblings, index - 1);
      after = sortKeyAt(doc, siblings, index);
    }

    const keys = keysBetween(before, after, nodes.length);
    // A replaced artboard's place on the canvas goes to the first node that replaces it; the next
    // ones go to its right, among the page's other artboards (the replaced one no longer counts).
    const replacedPosition =
      input.replace === undefined ? undefined : (doc.relations[input.replace] as Relation).position;
    const positions: (Position | undefined)[] = [];
    const widths = new ArtboardWidths(doc.tokens, measured);
    if (replacedPosition !== undefined && input.replace !== undefined) {
      const placer = artboardPlacer(doc, parent, widths, new Set([input.replace]));
      for (const [i, node] of nodes.entries()) {
        if (i === 0) {
          placer.occupy(replacedPosition, node.styles, i);
          positions.push(replacedPosition);
          continue;
        }
        const position = placer.next(node.styles, i);
        if (position === null) return widths.refusal() ?? invalid(noRoomForArtboards(parent));
        positions.push(position);
      }
      const unmeasured = widths.refusal();
      if (unmeasured !== undefined) return unmeasured;
    }
    const placements: Placement[] = nodes.map((node, i) => {
      const position = positions[i];
      return position === undefined
        ? { node, parent, sortKey: keys[i] as SortKey }
        : { node, parent, sortKey: keys[i] as SortKey, position };
    });
    // In document order, as the HTML names them: `addSubtrees` adds in that order too.
    const namedIds: NamedNode[] = [];
    const added = addSubtrees(doc, placements, ids, widths, (node, id) => {
      if (node.name !== undefined && namedNodes.has(node) && count.take()) {
        namedIds.push({ id, name: node.name });
      }
      copies.added(node, id);
    });
    if (!added.ok) return added;
    // One by one: spreading a huge list of patches overflows the call stack.
    for (const patch of added.patches) patches.push(patch);
    const output: InsertHtmlOutput = {
      nodeIds: added.nodeIds,
      named: namedIds,
      ...copies.output(),
      diagnostics:
        clampDiagnostics.length === 0 ? diagnostics : [...clampDiagnostics, ...diagnostics],
    };
    if (input.replace !== undefined && deletedCount !== undefined) {
      output.deleted = [input.replace];
      output.deletedCount = deletedCount;
    }
    return { ok: true, patches, output };
  },
};

/** An optional list of strings, copied. */
function readSources(value: unknown): InputResult<string[] | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(value)) return invalid("`notAdded` must be an array of strings.");
  const sources: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const source: unknown = value[i];
    if (typeof source !== "string") return invalid("`notAdded` must be an array of strings.");
    sources.push(source);
  }
  return { ok: true, value: sources };
}

function sortKeyAt(doc: Document, ids: readonly NodeId[], position: number): SortKey | null {
  const id = ids[position];
  return id === undefined ? null : (doc.relations[id] as Relation).sortKey;
}

/** The refusal of a replacement whose HTML yields no node: the node is not deleted. */
function nothingToReplaceWith(
  nodeId: NodeId,
  diagnostics: readonly ImportDiagnostic[],
): { ok: false; message: string } {
  let message = `The HTML yields no node to put in place of \`${nodeId}\`: nothing was replaced.`;
  if (diagnostics.length > 0) {
    const quoted = diagnostics.slice(0, QUOTED_DIAGNOSTICS).map((d) => d.message);
    const more = diagnostics.length - quoted.length;
    message += ` Dropped: ${quoted.join(" ")}${more > 0 ? ` (and ${more} more)` : ""}`;
  }
  return invalid(message);
}
