import {
  IMAGE_TAG,
  isTag,
  isValidName,
  type Node,
  type NodeId,
  SVG_TAG,
  type Tag,
  TAGS,
} from "../document.ts";
import type { Patch } from "../patch.ts";
import { sanitizeSvgMarkup, type SvgDiagnostic } from "../svg.ts";
import { checkNesting, childrenIndex } from "../tree.ts";
import { missingNodes } from "../unknown-ids.ts";
import { editNodes, entryRefs, hasUpdates, readEntries, type Updates } from "./batch.ts";
import { type Command, type InputResult, invalid, readIdList, readObject } from "./contract.ts";
import { checkImageSource, tagTree } from "./structure.ts";
import { normalizeFor, richTextOf, textPatches } from "./text.ts";

/** One change of `setNodeProps`: the same properties, given to each of `nodeIds`. */
export type NodePropsUpdate = {
  nodeIds: NodeId[];
  name: string | undefined;
  hidden: boolean | undefined;
  locked: boolean | undefined;
};
export type SetNodePropsInput = Updates<NodePropsUpdate>;
export type SetNodePropsOutput = Record<string, never>;

const NODE_PROPS = ["name", "hidden", "locked"] as const;

/**
 * Sets the given properties on each listed node. Only updates the values that change. A `name` given
 * is stored, and shown from then on in place of the one derived from the node (`nodeName`), even
 * when they are equal. `locked` is a stored flag: no command checks it. With `updates` instead (#175), each entry gives one node its
 * own, the last one winning where they meet; an unknown node in any rejects the whole call.
 */
export const setNodeProps: Command<SetNodePropsInput, SetNodePropsOutput> = {
  parseInput(input) {
    if (hasUpdates(input)) {
      const fields = readObject(input, ["updates"], []);
      if (!fields.ok) return fields;
      const updates = readEntries(fields.value.updates, "updates", (entry) => {
        const each = readObject(entry, ["nodeId"], NODE_PROPS);
        if (!each.ok) return each;
        const { nodeId } = each.value;
        if (typeof nodeId !== "string") return invalid("`nodeId` must be an ID.");
        return readNodeProps([nodeId], each.value);
      });
      return updates.ok ? { ok: true, value: { updates: updates.value, batch: true } } : updates;
    }
    const fields = readObject(input, ["nodeIds"], NODE_PROPS);
    if (!fields.ok) return fields;
    const nodeIds = readIdList(fields.value.nodeIds, "nodeIds");
    if (!nodeIds.ok) return nodeIds;
    const update = readNodeProps(nodeIds.value, fields.value);
    return update.ok ? { ok: true, value: { updates: [update.value], batch: false } } : update;
  },
  compute(doc, { updates, batch }) {
    const missing = missingNodes(doc, entryRefs(updates, batch));
    if (missing !== undefined) return missing;
    const edits = editNodes(doc, updates.length);
    for (const update of updates) {
      const { name, hidden, locked } = update;
      // A node listed twice is set once.
      for (const id of new Set(update.nodeIds)) {
        const node = edits.doc.nodes[id] as Node;
        edits.set(id, {
          ...node,
          ...(name === undefined ? {} : { name }),
          hidden: hidden ?? node.hidden,
          locked: locked ?? node.locked,
        });
      }
    }
    const patches: Patch[] = [];
    for (const [id, after] of edits.changed) {
      const before = doc.nodes[id] as Node;
      for (const prop of NODE_PROPS) {
        const value = after[prop];
        if (value === undefined || value === before[prop]) continue;
        // A node given its first name had none stored.
        const op = before[prop] === undefined ? "add" : "update";
        patches.push({ op, path: ["nodes", id, prop], value });
      }
    }
    return { ok: true, patches, output: {} };
  },
};

function readNodeProps(
  nodeIds: NodeId[],
  { name, hidden, locked }: Record<string, unknown>,
): InputResult<NodePropsUpdate> {
  if (name === undefined && hidden === undefined && locked === undefined) {
    return invalid("Give at least one of `name`, `hidden` and `locked`.");
  }
  if (name !== undefined && !isValidName(name)) {
    return invalid("`name` must be a non-empty string with no control character.");
  }
  if (hidden !== undefined && typeof hidden !== "boolean") {
    return invalid("`hidden` must be a boolean.");
  }
  if (locked !== undefined && typeof locked !== "boolean") {
    return invalid("`locked` must be a boolean.");
  }
  return { ok: true, value: { nodeIds, name, hidden, locked } };
}

export type SetImageSourceInput = { nodeId: NodeId; src: string };
export type SetImageSourceOutput = Record<string, never>;

/** Points an Image node at another image of the library. `src` is an asset reference. */
export const setImageSource: Command<SetImageSourceInput, SetImageSourceOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["nodeId", "src"], []);
    if (!fields.ok) return fields;
    const { nodeId, src } = fields.value;
    if (typeof nodeId !== "string") return invalid("`nodeId` must be an ID.");
    const checked = checkImageSource(src);
    if (!checked.ok) return checked;
    return { ok: true, value: { nodeId, src: src as string } };
  },
  compute(doc, { nodeId, src }) {
    const missing = missingNodes(doc, [{ id: nodeId }]);
    if (missing !== undefined) return missing;
    const node = doc.nodes[nodeId] as Node;
    if (node.type !== "Image") {
      return invalid(`\`${nodeId}\` is ${article(node.type)}, not an Image: it has no source.`);
    }
    const patches: Patch[] =
      src === node.src ? [] : [{ op: "update", path: ["nodes", nodeId, "src"], value: src }];
    return { ok: true, patches, output: {} };
  },
};

export type SetSvgInput = { nodeId: NodeId; markup: string };
export type SetSvgOutput = { diagnostics: SvgDiagnostic[] };

/**
 * Replaces the markup of an Svg node with `markup`, sanitized (`sanitizeSvgMarkup`): what the
 * sanitizer drops comes back in `diagnostics`. Rejected when `markup` holds no `<svg>` element. The
 * node's styles, name and flags do not change: a `style` or `data-od-*` attribute on the root is
 * dropped with a diagnostic.
 */
export const setSvg: Command<SetSvgInput, SetSvgOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["nodeId", "markup"], []);
    if (!fields.ok) return fields;
    const { nodeId, markup } = fields.value;
    if (typeof nodeId !== "string") return invalid("`nodeId` must be an ID.");
    if (typeof markup !== "string") return invalid("`markup` must be a string.");
    return { ok: true, value: { nodeId, markup } };
  },
  compute(doc, { nodeId, markup }) {
    const missing = missingNodes(doc, [{ id: nodeId }]);
    if (missing !== undefined) return missing;
    const node = doc.nodes[nodeId] as Node;
    if (node.type !== "Svg") {
      return invalid(`\`${nodeId}\` is ${article(node.type)}, not an Svg: it has no markup.`);
    }
    const sanitized = sanitizeSvgMarkup(markup);
    if (!sanitized.ok) return invalid(sanitized.message);
    const patches: Patch[] =
      sanitized.markup === node.markup
        ? []
        : [{ op: "update", path: ["nodes", nodeId, "markup"], value: sanitized.markup }];
    return { ok: true, patches, output: { diagnostics: sanitized.diagnostics } };
  },
};

export type SetTagInput = { nodeId: NodeId; tag: Tag };
export type SetTagOutput = Record<string, never>;

/**
 * Changes the tag of a Frame or a Text node. The node, with its new tag and its whole subtree, must
 * pass the nesting rule where it sits (no `div` under a `p`, no `a` in an `a`). A Text node's text
 * is normalized again for its new tag, as an import would read it, its ranges carried through. An Image keeps `img`, an Svg
 * keeps `svg`, and no other node takes them.
 */
export const setTag: Command<SetTagInput, SetTagOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["nodeId", "tag"], []);
    if (!fields.ok) return fields;
    const { nodeId, tag } = fields.value;
    if (typeof nodeId !== "string") return invalid("`nodeId` must be an ID.");
    if (!isTag(tag)) {
      const only =
        tag === IMAGE_TAG || tag === SVG_TAG
          ? " (`img` and `svg` belong to Image and Svg nodes)"
          : "";
      return invalid(`\`tag\` must be one of: ${TAGS.join(", ")}${only}.`);
    }
    return { ok: true, value: { nodeId, tag } };
  },
  compute(doc, { nodeId, tag }) {
    const missing = missingNodes(doc, [{ id: nodeId }]);
    if (missing !== undefined) return missing;
    const node = doc.nodes[nodeId] as Node;
    if (node.type === "Image")
      return invalid(`\`${nodeId}\` is an Image: its tag is always \`img\`.`);
    if (node.type === "Svg") return invalid(`\`${nodeId}\` is an Svg: its tag is always \`svg\`.`);
    if (node.tag === tag) return { ok: true, patches: [], output: {} };
    const parent = doc.relations[nodeId]?.parent;
    if (parent === undefined) return invalid(`\`${nodeId}\` has no parent.`);
    const tree = { ...tagTree(doc, childrenIndex(doc), nodeId, new Set()), tag };
    const nesting = checkNesting(doc, parent, [tree]);
    if (!nesting.ok) return invalid(`\`${nodeId}\` cannot become a \`${tag}\`: ${nesting.message}`);
    const patches: Patch[] = [{ op: "update", path: ["nodes", nodeId, "tag"], value: tag }];
    if (node.type === "Text") {
      for (const patch of textPatches(
        nodeId,
        node,
        normalizeFor(richTextOf(node), tag, node.styles),
      )) {
        patches.push(patch);
      }
    }
    return { ok: true, patches, output: {} };
  },
};

/** A node type with its article: `a Frame`, `an Image`. */
function article(type: Node["type"]): string {
  return type === "Image" ? "an Image" : type === "Svg" ? "an Svg" : `a ${type}`;
}
