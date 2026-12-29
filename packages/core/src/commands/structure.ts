import {
  artboardPlacer,
  ArtboardWidths,
  isArtboard,
  isCoordinate,
  MAX_COORDINATE,
  noRoomForArtboards,
  placeBeside,
} from "../artboards.ts";
import { isAssetReference } from "../assets.ts";
import {
  type Document,
  type FrameNode,
  IMAGE_TAG,
  type ImageNode,
  isTag,
  isValidName,
  type Node,
  type NodeId,
  type NodeTag,
  normalizeText,
  type PageId,
  type ParentId,
  type Position,
  type Relation,
  SVG_TAG,
  type TextNode,
} from "../document.ts";
import { readDeclarationList } from "../css-parse.ts";
import { longhandsOf, type ReadDeclaration } from "../css-dependents.ts";
import {
  isRejection,
  readDeclaration,
  settleDeclarations,
  longhandName,
  wrappedWhiteSpace,
  wrapsText,
  type Styles,
  unreadDeclaration,
} from "../css-styles.ts";
import { validateDeclaration } from "../css-values.ts";
import type { Patch } from "../patch.ts";
import { keyBetween, keysBetween, type SortKey } from "../sort-key.ts";
import type { ImportedNode } from "../html-import.ts";
import { nodeName } from "../node-name.ts";
import { checkNesting, childrenIndex, getChildren, getPages, type TagTree } from "../tree.ts";
import {
  childCount,
  clampIndex,
  type Command,
  hasNode,
  hasPage,
  type IndexDiagnostic,
  invalid,
  readIdList,
  readIndex,
  readObject,
  withDiagnostics,
} from "./contract.ts";
import { preservesWhiteSpace } from "../rich-text.ts";
import type { Tokens } from "../tokens.ts";
import { missingNodes, missingPage, type NodeRef } from "../unknown-ids.ts";
import type { StyleDiagnostic } from "./styles.ts";
import {
  addSubtrees,
  type CopiesOutput,
  CopyTracker,
  type Placement,
  removeNodes,
  subtreeIds,
} from "./subtree.ts";

export type CreatePageInput = { name: string };
export type CreatePageOutput = { pageId: PageId };

/** Adds a page after the existing ones. */
export const createPage: Command<CreatePageInput, CreatePageOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["name"], []);
    if (!fields.ok) return fields;
    const { name } = fields.value;
    if (!isValidName(name)) return invalid(NAME_MESSAGE);
    return { ok: true, value: { name } };
  },
  compute(doc, { name }, { ids }) {
    const pages = getPages(doc);
    const last = pages.at(-1);
    const sortKey = keyBetween(
      last === undefined ? null : (doc.pages[last]?.sortKey ?? null),
      null,
    );
    const pageId = ids.next(doc);
    return {
      ok: true,
      patches: [{ op: "add", path: ["pages", pageId], value: { name, sortKey } }],
      output: { pageId },
    };
  },
};

export type CreateNodeInput = {
  parent: ParentId;
  index: number | undefined;
  /** An Svg is created by `insertHtml`, which sanitizes its markup and reports what it drops. */
  type: Exclude<Node["type"], "Svg">;
  /** `img` for an Image, and for no other type. */
  tag: NodeTag;
  /** Absent: the node is shown under a name derived from it (`nodeName`). */
  name: string | undefined;
  /** Present exactly when `type` is `Text`. */
  text: string | undefined;
  /** An asset reference, present exactly when `type` is `Image`. */
  src: string | undefined;
  /** Only when `parent` is a page: where the new artboard goes, instead of being placed. */
  position: Position | undefined;
};
export type CreateNodeOutput = { nodeId: NodeId; diagnostics?: IndexDiagnostic[] };

/**
 * Inserts a new node with no styles at `index` among the children of `parent` (at the end if
 * absent). On a page, it is an artboard: at `position`, or else to the right of the page's
 * artboards.
 */
export const createNode: Command<CreateNodeInput, CreateNodeOutput> = {
  parseInput(input) {
    const fields = readObject(
      input,
      ["parent", "type", "tag"],
      ["name", "index", "text", "src", "position"],
    );
    if (!fields.ok) return fields;
    const { parent, type, tag, name, text, src } = fields.value;
    if (typeof parent !== "string") return invalid("`parent` must be an ID.");
    const index = readIndex(fields.value.index);
    if (!index.ok) return index;
    const position = readPosition(fields.value.position, "`position`");
    if (!position.ok) return position;
    if (type === "Svg") {
      return invalid("An Svg is inserted with `insertHtml`, which sanitizes its markup.");
    }
    if (type !== "Frame" && type !== "Text" && type !== "Image") {
      return invalid("`type` must be `Frame`, `Text` or `Image`.");
    }
    if (type === "Image") {
      if (tag !== IMAGE_TAG) return invalid("The `tag` of an Image must be `img`.");
    } else if (tag === IMAGE_TAG) {
      return invalid("`img` is the tag of an Image node only.");
    } else if (tag === SVG_TAG) {
      return invalid("`svg` is the tag of an Svg node only.");
    } else if (!isTag(tag)) {
      return invalid(`\`${String(tag)}\` is not an accepted tag.`);
    }
    if (name !== undefined && !isValidName(name)) return invalid(NAME_MESSAGE);
    if (type === "Text" && typeof text !== "string") {
      return invalid("`text` is required for a Text node and must be a string.");
    }
    if (type !== "Text" && text !== undefined) return invalid(`A ${type} has no \`text\`.`);
    if (type === "Image") {
      const checked = checkImageSource(src);
      if (!checked.ok) return checked;
    } else if (src !== undefined) {
      return invalid(`A ${type} has no \`src\`: only an Image has one.`);
    }
    return {
      ok: true,
      value: {
        parent,
        index: index.value,
        type,
        tag,
        name,
        text: text as string | undefined,
        src: src as string | undefined,
        position: position.value,
      },
    };
  },
  compute(doc, input, { ids, widths: measured }) {
    const { parent, type, tag, name } = input;
    const missing = missingNodes(doc, [parentRef(parent)]);
    if (missing !== undefined) return missing;
    const nesting = checkNesting(doc, parent, [{ tag, children: [] }]);
    if (!nesting.ok) return invalid(nesting.message);

    const siblings = getChildren(doc, parent);
    const { index, diagnostics } = clampIndex(
      input.index,
      siblings.length,
      childCount(siblings.length),
    );
    const sortKey = keyBetween(
      sortKeyAt(doc, siblings, index - 1),
      sortKeyAt(doc, siblings, index),
    );

    const given = name === undefined ? {} : { name };
    const base = { ...given, styles: {}, hidden: false, locked: false };
    // `parseInput` has checked that the tag fits the type.
    let node: Node;
    if (type === "Image") {
      node = { type, ...base, tag: IMAGE_TAG, src: input.src ?? "" } satisfies ImageNode;
    } else {
      const textTag = tag as TextNode["tag"];
      node =
        type === "Text"
          ? { type, ...base, tag: textTag, text: normalizeText(input.text ?? "", textTag) }
          : { type, ...base, tag: textTag };
    }
    let relation: Relation = { parent, sortKey };
    if (hasPage(doc, parent)) {
      const widths = new ArtboardWidths(doc.tokens, measured);
      const position = input.position ?? artboardPlacer(doc, parent, widths).next(node.styles, 0);
      const unmeasured = widths.refusal();
      if (unmeasured !== undefined) return unmeasured;
      if (position === null) return invalid(noRoomForArtboards(parent));
      relation = { parent, sortKey, position };
    } else if (input.position !== undefined) {
      return invalid(POSITION_OFF_PAGE);
    }
    // Only once nothing can refuse: a refused command uses no ID.
    const nodeId = ids.next(doc);
    return {
      ok: true,
      patches: [
        { op: "add", path: ["nodes", nodeId], value: node },
        { op: "add", path: ["relations", nodeId], value: relation },
      ],
      output: withDiagnostics({ nodeId }, diagnostics),
    };
  },
};

/** `style`: CSS text of more styles, as in a `style` attribute (#150). */
export type CreateArtboardInput = {
  pageId: PageId;
  name: string;
  width: number;
  height: number;
  style: string | undefined;
  /** Where the artboard goes, instead of being placed: a canvas gesture's (#171). */
  position: Position | undefined;
};
/** `diagnostics`, present exactly when `style` was given: its declarations refused. */
export type CreateArtboardOutput = { nodeId: NodeId; diagnostics?: StyleDiagnostic[] };

/**
 * Styles of a new artboard besides its size (#122), stored as ordinary styles: a white flex column
 * in `border-box` that holds its absolutely positioned children. HTML written as agents write it
 * then renders as meant: a first child's margin does not collapse through the artboard, a padding
 * stays inside its width, and an `overflow` set on it clips its absolute children. No `overflow`:
 * what spills stays on the canvas and in `lint`'s `overflow` findings.
 */
const ARTBOARD_STYLES = {
  "background-color": "#ffffff",
  "box-sizing": "border-box",
  display: "flex",
  "flex-direction": "column",
  position: "relative",
} as const;

/**
 * Adds an artboard at the end of a page: a `div` Frame with `width` and `height` in `px` and the
 * `ARTBOARD_STYLES`, at `position` or else to the right of the page's artboards (`artboardPlacer`). One command,
 * so an artboard never exists without a size. Only a page is accepted as `pageId`: `createNode`
 * would nest the frame under a node instead. `style`, CSS text read as `setStyles` reads it, adds
 * styles in the same command (one undo step) over the defaults (`background-color` replaces the
 * white); its declarations refused come back in `diagnostics`, the others are applied. `width` and
 * `height` there are refused: they come from the arguments, an artboard always has a pixel size.
 */
export const createArtboard: Command<CreateArtboardInput, CreateArtboardOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["pageId", "name", "width", "height"], ["style", "position"]);
    if (!fields.ok) return fields;
    const { pageId, name, width, height, style } = fields.value;
    if (typeof pageId !== "string") return invalid("`pageId` must be an ID.");
    if (style !== undefined && typeof style !== "string") {
      return invalid("`style` must be a string of CSS declarations.");
    }
    if (!isValidName(name)) return invalid(NAME_MESSAGE);
    const position = readPosition(fields.value.position, "`position`");
    if (!position.ok) return position;
    for (const [field, value] of [
      ["width", width],
      ["height", height],
    ] as const) {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return invalid(`\`${field}\` must be a finite positive number of pixels.`);
      }
      // A finite positive number gives a valid length; checked so no invalid style is ever stored.
      const checked = validateDeclaration(field, `${value}px`);
      if (!checked.ok) return invalid(`\`${field}\`: ${checked.diagnostic.message}`);
    }
    return {
      ok: true,
      value: {
        pageId,
        name,
        width: width as number,
        height: height as number,
        style,
        position: position.value,
      },
    };
  },
  compute(doc, { pageId, name, width, height, style, position: asked }, { ids, widths: measured }) {
    const missing = missingPage(doc, pageId);
    if (missing !== undefined) return missing;
    const siblings = getChildren(doc, pageId);
    const sortKey = keyBetween(sortKeyAt(doc, siblings, siblings.length - 1), null);
    const given = style === undefined ? undefined : artboardStyles(style, doc.tokens);
    const node: FrameNode = {
      type: "Frame",
      name,
      tag: "div",
      styles: {
        ...ARTBOARD_STYLES,
        ...given?.styles,
        height: canonicalLength("height", height),
        width: canonicalLength("width", width),
      },
      hidden: false,
      locked: false,
    };
    const widths = new ArtboardWidths(doc.tokens, measured);
    const position = asked ?? artboardPlacer(doc, pageId, widths).next(node.styles, 0);
    const unmeasured = widths.refusal();
    if (unmeasured !== undefined) return unmeasured;
    if (position === null) return invalid(noRoomForArtboards(pageId));
    // Only once nothing can refuse: a refused command uses no ID.
    const nodeId = ids.next(doc);
    const relation: Relation = { parent: pageId, sortKey, position };
    return {
      ok: true,
      patches: [
        { op: "add", path: ["nodes", nodeId], value: node },
        { op: "add", path: ["relations", nodeId], value: relation },
      ],
      output: given === undefined ? { nodeId } : { nodeId, diagnostics: given.diagnostics },
    };
  },
};

/** What an artboard's size sets: the arguments' only. */
const ARTBOARD_SIZE: ReadonlySet<string> = new Set(["width", "height"]);

/**
 * The styles of `createArtboard`'s `style` text, read as `setStyles` reads it, and the diagnostics
 * of the declarations refused: `width` and `height` (the arguments give them), and a preserving
 * `white-space`, refused on any Frame.
 */
function artboardStyles(
  style: string,
  tokens: Tokens,
): { styles: Styles; diagnostics: StyleDiagnostic[] } {
  const list: ReadDeclaration[] = [];
  readDeclarationList(style, {
    declaration: ({ property, value, important }) => {
      list.push(
        ARTBOARD_SIZE.has(longhandName(property))
          ? unreadDeclaration({
              property,
              value,
              reason: "unsupported-property",
              message:
                `\`${property}\` of an artboard is its \`${longhandName(property)}\` argument, in px: an ` +
                "artboard always has a pixel size. Dropped from `style`.",
            })
          : readDeclaration({ property, value, important }, tokens),
      );
    },
    diagnostic: (diagnostic) => list.push(unreadDeclaration(diagnostic)),
  });
  settleDeclarations(list, tokens);
  const styles = longhandsOf(list) as Styles; // `style` text sets only: no removal.
  const wrapped = wrapsText(list) ? wrappedWhiteSpace(styles) : undefined;
  if (wrapped !== undefined) styles["white-space"] = wrapped;
  let diagnostics: StyleDiagnostic[] = list.flatMap((each) => each.diagnostics);
  const whiteSpace = styles["white-space"];
  if (whiteSpace !== undefined && preservesWhiteSpace(styles)) {
    delete styles["white-space"];
    // A fallback's warning would say it was stored.
    diagnostics = diagnostics.filter(
      (diagnostic) => isRejection(diagnostic) || diagnostic.property !== "white-space",
    );
    diagnostics.push({
      property: "white-space",
      value: whiteSpace,
      reason: "unsupported-value",
      message:
        `\`white-space: ${whiteSpace}\` keeps a text's spaces and line breaks: set it on the ` +
        "Text nodes, not on an artboard (a Frame).",
    });
  }
  return { styles, diagnostics };
}

/** `value` px in canonical form. `parseInput` has already checked that it is valid. */
function canonicalLength(property: "width" | "height", value: number): string {
  const checked = validateDeclaration(property, `${value}px`);
  return checked.ok ? checked.value : `${value}px`;
}

export type DeleteNodesInput = { nodeIds: NodeId[] };
export type DeleteNodesOutput = {
  /** The roots deleted: each listed node not under another, in the order first listed. */
  deleted: NodeId[];
  /** How many nodes were removed, descendants included. Not their IDs, which can be thousands. */
  deletedCount: number;
};

/**
 * Deletes the listed nodes and all their descendants: one `remove` in `nodes` and one in
 * `relations` per node. A node listed twice, or under another listed node, is deleted once.
 */
export const deleteNodes: Command<DeleteNodesInput, DeleteNodesOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["nodeIds"], []);
    if (!fields.ok) return fields;
    const nodeIds = readIdList(fields.value.nodeIds, "nodeIds");
    if (!nodeIds.ok) return nodeIds;
    return { ok: true, value: { nodeIds: nodeIds.value } };
  },
  compute(doc, { nodeIds }) {
    const missing = missingNodes(
      doc,
      nodeIds.map((id) => ({ id })),
    );
    if (missing !== undefined) return missing;

    const listed = new Set(nodeIds);
    // Roots are disjoint subtrees, so no node is reached twice.
    const roots = [...listed].filter((root) => !hasListedAncestor(doc, root, listed));
    const removed = subtreeIds(childrenIndex(doc), roots);
    return {
      ok: true,
      patches: removeNodes(removed),
      output: { deleted: roots, deletedCount: removed.length },
    };
  },
};

export type DuplicateNodesInput = {
  nodeIds: NodeId[];
  parent: ParentId | undefined;
  index: number | undefined;
  /**
   * One per listed node, only when every copy goes on a page: where each copy goes, instead of
   * being placed.
   */
  positions: Position[] | undefined;
};
export type DuplicateNodesOutput = CopiesOutput & {
  /** The copies, in the order of `nodeIds`. */
  nodeIds: NodeId[];
  /** Only when `index` was past the end. */
  diagnostics?: IndexDiagnostic[];
};

/**
 * Copies each listed node with its whole subtree, every copy with new IDs and the same name, tag,
 * styles, text, source, markup and flags. Without `parent`, each copy goes right after its original;
 * a node listed twice gets two copies there. With `parent`, the copies go side by side, in
 * `nodeIds` order, at `index` among its children (at the end if absent). A node listed under
 * another listed node is copied on its own too. Only `add` patches: siblings keep their sort keys.
 */
export const duplicateNodes: Command<DuplicateNodesInput, DuplicateNodesOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["nodeIds"], ["parent", "index", "positions"]);
    if (!fields.ok) return fields;
    const nodeIds = readIdList(fields.value.nodeIds, "nodeIds");
    if (!nodeIds.ok) return nodeIds;
    const { parent } = fields.value;
    if (parent !== undefined && typeof parent !== "string")
      return invalid("`parent` must be an ID.");
    const index = readIndex(fields.value.index);
    if (!index.ok) return index;
    if (parent === undefined && index.value !== undefined) {
      return invalid(
        "`index` needs a `parent`: without one, each copy goes right after its original.",
      );
    }
    const positions = readPositions(fields.value.positions, nodeIds.value.length);
    if (!positions.ok) return positions;
    return {
      ok: true,
      value: { nodeIds: nodeIds.value, parent, index: index.value, positions: positions.value },
    };
  },
  compute(doc, { nodeIds, parent, index: requestedIndex, positions }, { ids, widths: measured }) {
    const missing = missingNodes(doc, [
      ...nodeIds.map((id) => ({ id })),
      ...(parent === undefined ? [] : [parentRef(parent)]),
    ]);
    if (missing !== undefined) return missing;
    const children = childrenIndex(doc);
    const widths = new ArtboardWidths(doc.tokens, measured);
    const tracker = new CopyTracker(doc, children, ids);
    const copies = nodeIds.map((id) => tracker.copy(id));

    const placements: Placement[] = [];
    let diagnostics: IndexDiagnostic[] = [];
    if (parent === undefined) {
      // Next to the original, under the same parent: the nesting is the original's.
      const count = new Map<NodeId, number>();
      for (const id of nodeIds) count.set(id, (count.get(id) ?? 0) + 1);
      const keys = new Map<NodeId, SortKey[]>();
      for (const [id, n] of count) {
        const relation = doc.relations[id] as Relation;
        const siblings = children.get(relation.parent) as NodeId[];
        const next = sortKeyAt(doc, siblings, siblings.indexOf(id) + 1);
        keys.set(id, keysBetween(relation.sortKey, next, n));
      }
      nodeIds.forEach((id, i) => {
        const sortKey = (keys.get(id) as SortKey[]).shift() as SortKey;
        const node = copies[i] as ImportedNode;
        placements.push({ node, parent: (doc.relations[id] as Relation).parent, sortKey });
      });
    } else {
      const nesting = checkNesting(doc, parent, copies);
      if (!nesting.ok) return invalid(nesting.message);
      const siblings = children.get(parent) ?? [];
      const clamped = clampIndex(requestedIndex, siblings.length, childCount(siblings.length));
      const { index } = clamped;
      diagnostics = clamped.diagnostics;
      const keys = keysBetween(
        sortKeyAt(doc, siblings, index - 1),
        sortKeyAt(doc, siblings, index),
        copies.length,
      );
      copies.forEach((node, i) => placements.push({ node, parent, sortKey: keys[i] as SortKey }));
    }
    // The copy of an artboard is as wide as it; that of a node inside one may not be as wide as there.
    for (const [i, placement] of placements.entries()) {
      const source = nodeIds[i] as NodeId;
      if (isArtboard(doc, source)) placement.copyOf = source;
    }
    if (positions !== undefined) {
      for (const [i, placement] of placements.entries()) {
        if (!hasPage(doc, placement.parent)) return invalid(POSITION_OFF_PAGE);
        placement.position = positions[i] as Position;
      }
    }
    const added = addSubtrees(doc, placements, ids, widths, (node, id) => tracker.added(node, id));
    if (!added.ok) return added;
    return {
      ok: true,
      patches: added.patches,
      output: withDiagnostics({ nodeIds: added.nodeIds, ...tracker.output() }, diagnostics),
    };
  },
};

/** The most variants one `createVariants` makes. */
export const MAX_VARIANTS = 6;

/** The name of variant `n` (from 1) of an artboard named `name`, when none is given. */
export function variantName(name: string, n: number): string {
  return `${name} · Variant ${n}`;
}

export type CreateVariantsInput = {
  artboardId: NodeId;
  count: number;
  /** One per variant, in order; absent: `variantName` of each. */
  names: string[] | undefined;
};
export type CreateVariantsOutput = CopiesOutput & {
  /** The variants, in order. */
  nodeIds: NodeId[];
};

/**
 * Makes `count` copies of an artboard to explore directions: each a copy as `duplicateNodes` makes
 * it (new IDs, everything else the same), but for its name (`names`, else `variantName`). They go
 * right after the original in page order, and side by side in free space to its right on the
 * canvas (`placeBeside`). Nothing links a variant to its original: it is an artboard like any other.
 */
export const createVariants: Command<CreateVariantsInput, CreateVariantsOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["artboardId", "count"], ["names"]);
    if (!fields.ok) return fields;
    const { artboardId, count, names } = fields.value;
    if (typeof artboardId !== "string") return invalid("`artboardId` must be an ID.");
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_VARIANTS
    ) {
      return invalid(`\`count\` must be an integer from 1 to ${MAX_VARIANTS}.`);
    }
    if (names === undefined) return { ok: true, value: { artboardId, count, names } };
    if (!Array.isArray(names) || names.length !== count) {
      return invalid("`names` must be a list of one name per variant: as many as `count`.");
    }
    // Each index read once, holes included, into a list of our own: what is checked is used.
    const list: string[] = [];
    for (let i = 0; i < count; i++) {
      const name: unknown = (names as unknown[])[i];
      if (!isValidName(name)) {
        return invalid("Each of `names` must be a non-empty string with no control character.");
      }
      list.push(name);
    }
    return { ok: true, value: { artboardId, count, names: list } };
  },
  compute(doc, { artboardId, count, names }, { ids, widths: measured }) {
    const missing = missingNodes(doc, [{ id: artboardId }]);
    if (missing !== undefined) return missing;
    const relation = doc.relations[artboardId] as Relation;
    if (!hasPage(doc, relation.parent) || relation.position === undefined) {
      return invalid(`\`${artboardId}\` is not an artboard: give a frame directly under a page.`);
    }
    const children = childrenIndex(doc);
    const siblings = children.get(relation.parent) as NodeId[];
    const keys = keysBetween(
      relation.sortKey,
      sortKeyAt(doc, siblings, siblings.indexOf(artboardId) + 1),
      count,
    );
    const widths = new ArtboardWidths(doc.tokens, measured);
    const positions = placeBeside(doc, artboardId, count, widths);
    const unmeasured = widths.refusal();
    if (unmeasured !== undefined) return unmeasured;
    if (positions === null) {
      return invalid(
        `There is no room for ${count} variants right of \`${artboardId}\` within ` +
          `${MAX_COORDINATE} px of the origin: move it left first.`,
      );
    }
    const original = nodeName(doc.nodes[artboardId] as Node, () => children.has(artboardId));
    const tracker = new CopyTracker(doc, children, ids);
    const placements: Placement[] = [];
    for (let i = 0; i < count; i++) {
      const node = tracker.copy(artboardId);
      node.name = names?.[i] ?? variantName(original, i + 1);
      placements.push({
        node,
        parent: relation.parent,
        sortKey: keys[i] as SortKey,
        position: positions[i] as Position,
      });
    }
    const added = addSubtrees(doc, placements, ids, widths, (node, id) => tracker.added(node, id));
    if (!added.ok) return added;
    const output = { nodeIds: added.nodeIds, ...tracker.output() };
    return { ok: true, patches: added.patches, output };
  },
};

export type MoveNodesInput = {
  nodeIds: NodeId[];
  parent: ParentId;
  index: number | undefined;
  /** One per listed node, only when `parent` is a page: where each goes, instead of being placed. */
  positions: Position[] | undefined;
};
/** Most children `moveNodes` lists in an answer, all its parents together. */
export const MAX_MOVED_CHILDREN = 200;

export type MoveNodesOutput = {
  /** Where each listed node is now, in `nodeIds` order. */
  moved: { id: NodeId; parent: ParentId; index: number }[];
  /**
   * Each parent whose children changed, the destination first: its children in their new order,
   * while `MAX_MOVED_CHILDREN` allows. Empty when the nodes were already in place.
   */
  affectedParents: { id: ParentId; childCount: number; children: NodeId[] }[];
  /** Present, `true`, when some `children` were left out: `childCount` still counts them. */
  childrenCut?: true;
  /** Only when `index` was past the end. */
  diagnostics?: IndexDiagnostic[];
};

/**
 * Places the listed nodes consecutively, in `nodeIds` order, at `index` among the children of
 * `parent` counted without the moved nodes (at the end if absent). Only updates the `parent` and
 * `sortKey` values that change, so a move to where the nodes already are emits no patch. A node
 * that becomes an artboard (moved onto a page from a frame or from another page) is placed to the
 * right of that page's artboards; an artboard reordered on its page keeps its position; a node
 * that stops being an artboard loses its position. With `positions`, each goes at its own, moved
 * or reordered.
 */
export const moveNodes: Command<MoveNodesInput, MoveNodesOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["nodeIds", "parent"], ["index", "positions"]);
    if (!fields.ok) return fields;
    const nodeIds = readIdList(fields.value.nodeIds, "nodeIds");
    if (!nodeIds.ok) return nodeIds;
    if (new Set(nodeIds.value).size !== nodeIds.value.length) {
      return invalid("`nodeIds` must not contain the same ID twice.");
    }
    const { parent } = fields.value;
    if (typeof parent !== "string") return invalid("`parent` must be an ID.");
    const index = readIndex(fields.value.index);
    if (!index.ok) return index;
    const positions = readPositions(fields.value.positions, nodeIds.value.length);
    if (!positions.ok) return positions;
    return {
      ok: true,
      value: { nodeIds: nodeIds.value, parent, index: index.value, positions: positions.value },
    };
  },
  compute(doc, { nodeIds, parent, index: requestedIndex, positions }, { widths: measured }) {
    const missing = missingNodes(doc, [...nodeIds.map((id) => ({ id })), parentRef(parent)]);
    if (missing !== undefined) return missing;
    if (positions !== undefined && !hasPage(doc, parent)) return invalid(POSITION_OFF_PAGE);
    const moved = new Set(nodeIds);
    if (moved.has(parent) || hasListedAncestor(doc, parent, moved)) {
      return invalid(`\`${parent}\` is one of the moved nodes or inside one of them.`);
    }

    const children = childrenIndex(doc);
    const subtrees = nodeIds.map((id) => tagTree(doc, children, id, moved));
    const nesting = checkNesting(doc, parent, subtrees);
    if (!nesting.ok) return invalid(nesting.message);

    const remaining = (children.get(parent) ?? []).filter((id) => !moved.has(id));
    const { index, diagnostics } = clampIndex(
      requestedIndex,
      remaining.length,
      `${childCount(remaining.length)}, the moved nodes not counted`,
    );
    const order = [...remaining.slice(0, index), ...nodeIds, ...remaining.slice(index)];
    const output = withDiagnostics(
      {
        moved: nodeIds.map((id, i) => ({ id, parent, index: index + i })),
        ...affectedParents(doc, children, parent, order, moved),
      },
      diagnostics,
    );
    const before = sortKeyAt(doc, remaining, index - 1);
    const after = sortKeyAt(doc, remaining, index);

    // Already in place: only the given positions may change.
    const inPlace = alreadyInPlace(doc, nodeIds, parent, before, after);
    if (inPlace && positions === undefined) return { ok: true, patches: [], output };
    const keys = inPlace ? null : keysBetween(before, after, nodeIds.length);
    const patches: Patch[] = [];
    // Every artboard already on `parent` stays there, moved ones included: all count.
    const widths = new ArtboardWidths(doc.tokens, measured);
    const placer = hasPage(doc, parent) ? artboardPlacer(doc, parent, widths) : null;
    for (let i = 0; i < nodeIds.length; i++) {
      const id = nodeIds[i] as NodeId;
      const relation = doc.relations[id] as Relation;
      const given = positions?.[i];
      if (relation.parent === parent && given !== undefined) {
        const { position } = relation as Required<Relation>;
        if (position.x !== given.x || position.y !== given.y) {
          patches.push({ op: "update", path: ["relations", id, "position"], value: { ...given } });
        }
      }
      if (relation.parent !== parent) {
        patches.push({ op: "update", path: ["relations", id, "parent"], value: parent });
        const path = ["relations", id, "position"];
        if (placer !== null) {
          const position =
            given === undefined ? placer.next((doc.nodes[id] as Node).styles, id) : { ...given };
          if (position === null) return widths.refusal() ?? invalid(noRoomForArtboards(parent));
          patches.push(
            relation.position === undefined
              ? { op: "add", path, value: position }
              : { op: "update", path, value: position },
          );
        } else if (relation.position !== undefined) {
          patches.push({ op: "remove", path });
        }
      }
      const sortKey = keys?.[i];
      if (sortKey !== undefined && relation.sortKey !== sortKey) {
        patches.push({ op: "update", path: ["relations", id, "sortKey"], value: sortKey });
      }
    }
    const unmeasured = widths.refusal();
    if (unmeasured !== undefined) return unmeasured;
    return { ok: true, patches, output };
  },
};

/** The parents a move changes: `parent`, whose children become `order`, and those `moved` leaves. */
function affectedParents(
  doc: Document,
  children: ReadonlyMap<ParentId, readonly NodeId[]>,
  parent: ParentId,
  order: readonly NodeId[],
  moved: ReadonlySet<NodeId>,
): Pick<MoveNodesOutput, "affectedParents" | "childrenCut"> {
  const orders = new Map<ParentId, readonly NodeId[]>();
  const current = children.get(parent) ?? [];
  if (order.length !== current.length || order.some((id, i) => id !== current[i])) {
    orders.set(parent, order);
  }
  for (const id of moved) {
    const left = (doc.relations[id] as Relation).parent;
    if (left === parent || orders.has(left)) continue;
    orders.set(
      left,
      (children.get(left) ?? []).filter((child) => !moved.has(child)),
    );
  }
  let room = MAX_MOVED_CHILDREN;
  let cut = false;
  const listed = [...orders].map(([id, all]) => {
    const shown = all.slice(0, room);
    room -= shown.length;
    cut ||= shown.length < all.length;
    return { id, childCount: all.length, children: shown };
  });
  return cut ? { affectedParents: listed, childrenCut: true } : { affectedParents: listed };
}

const POSITION_OFF_PAGE = "A position is only for a node that goes on a page, as an artboard.";
const COORDINATES = `finite numbers of pixels, at most ${MAX_COORDINATE} from 0`;

/** An optional `{ x, y }` within `MAX_COORDINATE`, copied: the input is not kept. */
function readPosition(
  value: unknown,
  what: string,
): { ok: true; value: Position | undefined } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: undefined };
  const fields = readObject(value, ["x", "y"], []);
  if (!fields.ok) return invalid(`${what} must be \`{ x, y }\`: ${fields.message}`);
  const { x, y } = fields.value;
  if (!isCoordinate(x) || !isCoordinate(y)) {
    return invalid(`${what}: \`x\` and \`y\` must be ${COORDINATES}.`);
  }
  return { ok: true, value: { x, y } };
}

/** Optional `positions`, one `{ x, y }` per listed node: `count` of them. */
function readPositions(
  value: unknown,
  count: number,
): { ok: true; value: Position[] | undefined } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(value) || value.length !== count) {
    return invalid("`positions` must be an array of `{ x, y }`, one per listed node.");
  }
  const positions: Position[] = [];
  // By index, read once: a list cannot change between validation and use.
  for (let i = 0; i < count; i++) {
    const item: unknown = value[i];
    const what = `\`positions[${i}]\``;
    if (item === undefined) return invalid(`${what} is missing: give one \`{ x, y }\` per node.`);
    const position = readPosition(item, what);
    if (!position.ok) return position;
    positions.push(position.value as Position);
  }
  return { ok: true, value: positions };
}

export type ArtboardPositionInput = { nodeId: NodeId; x: number; y: number };
export type SetArtboardPositionsInput = { positions: ArtboardPositionInput[] };
export type SetArtboardPositionsOutput = Record<string, never>;

/**
 * Moves artboards on their page's canvas: each listed node must be an artboard (a child of a
 * page), and gets its new top-left corner, in pixels. A node listed twice takes its last position.
 * Only the positions that change get a patch.
 */
export const setArtboardPositions: Command<SetArtboardPositionsInput, SetArtboardPositionsOutput> =
  {
    parseInput(input) {
      const fields = readObject(input, ["positions"], []);
      if (!fields.ok) return fields;
      const list = fields.value.positions;
      if (!Array.isArray(list) || list.length === 0) {
        return invalid("`positions` must be a non-empty array of `{ nodeId, x, y }`.");
      }
      const positions: ArtboardPositionInput[] = [];
      for (const item of list as unknown[]) {
        const entry = readObject(item, ["nodeId", "x", "y"], []);
        if (!entry.ok) return invalid(`A position is malformed: ${entry.message}`);
        const { nodeId, x, y } = entry.value;
        if (typeof nodeId !== "string") return invalid("A position's `nodeId` must be an ID.");
        if (!isCoordinate(x) || !isCoordinate(y)) {
          return invalid(`A position's \`x\` and \`y\` must be ${COORDINATES}.`);
        }
        positions.push({ nodeId, x, y });
      }
      return { ok: true, value: { positions } };
    },
    compute(doc, { positions }) {
      const missing = missingNodes(
        doc,
        positions.map(({ nodeId }) => ({ id: nodeId })),
      );
      if (missing !== undefined) return missing;
      const last = new Map<NodeId, Position>();
      for (const { nodeId, x, y } of positions) {
        const relation = doc.relations[nodeId] as Relation;
        if (!hasPage(doc, relation.parent) || relation.position === undefined) {
          return invalid(
            `\`${nodeId}\` is not an artboard: only a child of a page has a position.`,
          );
        }
        last.set(nodeId, { x, y });
      }
      const patches: Patch[] = [];
      for (const [id, position] of last) {
        const current = (doc.relations[id] as Relation).position as Position;
        if (current.x === position.x && current.y === position.y) continue;
        patches.push({ op: "update", path: ["relations", id, "position"], value: position });
      }
      return { ok: true, patches, output: {} };
    },
  };

const NAME_MESSAGE = "`name` must be a non-empty string with no control character.";

/**
 * An Image's `src`: an asset reference and nothing else. `core` never fetches: the app adds an
 * outside image to the library first, then passes its reference.
 */
export function checkImageSource(src: unknown): { ok: true } | { ok: false; message: string } {
  if (isAssetReference(src)) return { ok: true };
  if (src === undefined) return invalid("`src` is required for an Image.");
  return invalid(
    `\`src\` must be an image of the library, \`asset://\` followed by its SHA-256 in lowercase ` +
      `hexadecimal: ${JSON.stringify(typeof src === "string" ? src : String(src))} is not one.`,
  );
}

/** The parent a call gives: a page or a node. */
function parentRef(id: ParentId): NodeRef {
  return { id, orPage: true };
}

/** The sort key of `ids[position]`, or `null` before the first and after the last. */
function sortKeyAt(doc: Document, ids: readonly NodeId[], position: number): SortKey | null {
  const id = ids[position];
  return id === undefined ? null : (doc.relations[id] as Relation).sortKey;
}

/** True if a strict ancestor of `id` is in `listed`. */
function hasListedAncestor(doc: Document, id: NodeId, listed: ReadonlySet<NodeId>): boolean {
  let current = doc.relations[id]?.parent;
  while (current !== undefined && hasNode(doc, current)) {
    if (listed.has(current)) return true;
    current = doc.relations[current]?.parent;
  }
  return false;
}

/**
 * The tags of the subtree rooted at `rootId` as it will be after the move: a descendant that is
 * itself in `moved` leaves it, and is checked as its own subtree. Iterative, so a deep subtree
 * cannot overflow the stack.
 */
export function tagTree(
  doc: Document,
  children: Map<ParentId, NodeId[]>,
  rootId: NodeId,
  moved: ReadonlySet<NodeId>,
): TagTree {
  const root = { tag: (doc.nodes[rootId] as Node).tag, children: [] as TagTree[] };
  const stack: [NodeId, TagTree[]][] = [[rootId, root.children]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [id, out] = entry;
    for (const child of children.get(id) ?? []) {
      if (moved.has(child)) continue;
      const tree = {
        tag: (doc.nodes[child] as Node).tag,
        children: [] as TagTree[],
      };
      out.push(tree);
      stack.push([child, tree.children]);
    }
  }
  return root;
}

/**
 * True if the moved nodes are already children of `parent`, in `nodeIds` order, between the two
 * destination neighbors: no other child lies between those neighbors, so nothing has to change.
 */
function alreadyInPlace(
  doc: Document,
  nodeIds: readonly NodeId[],
  parent: ParentId,
  before: SortKey | null,
  after: SortKey | null,
): boolean {
  let previous = before;
  for (const id of nodeIds) {
    const relation = doc.relations[id] as Relation;
    if (relation.parent !== parent) return false;
    if (previous !== null && relation.sortKey <= previous) return false;
    previous = relation.sortKey;
  }
  return after === null || (previous as SortKey) < after;
}
