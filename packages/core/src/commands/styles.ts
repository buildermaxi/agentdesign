import type { ReadDeclaration } from "../css-dependents.ts";
import type { CssDiagnostic } from "../css-parse.ts";
import {
  isRejection,
  readDeclaration,
  readRemoval,
  settleDeclarations,
  wrappedWhiteSpace,
  wrapsText,
  type Styles,
  unreadDeclaration,
} from "../css-styles.ts";
import type { Document, Node, NodeId } from "../document.ts";
import type { Patch } from "../patch.ts";
import { preservesWhiteSpace } from "../rich-text.ts";
import { whiteSpaceAt } from "../tree.ts";
import { missingNodes } from "../unknown-ids.ts";
import { atEntry, editNodes, entryRefs, hasUpdates, readEntries, type Updates } from "./batch.ts";
import { type Command, type InputResult, invalid, readIdList, readObject } from "./contract.ts";
import { readDeclarations, readStyleSource, type StyleSource } from "./style-source.ts";
import { normalizeFor, richTextOf, textPatches, withRichText } from "./text.ts";

/** One change of `setStyles`: the same declarations, merged into each of `nodeIds`. */
export type StylesUpdate = { nodeIds: NodeId[] } & StyleSource;

/**
 * `atomic`: all or nothing. A call whose declarations are not all accepted is rejected as a whole,
 * with every diagnostic in its message, and changes nothing: what a panel needs when one edit
 * writes several declarations (four paddings, a border).
 */
export type SetStylesInput = Updates<StylesUpdate> & { atomic: boolean };

/** A rejected declaration, as `normalizeDeclarations` reports it; `value` is `null` for a removal. */
export type StyleDiagnostic = Omit<CssDiagnostic, "value"> & { value: string | null };
/** In a batch, `update` is the index in `updates` of the one the diagnostic is about. */
export type SetStylesOutput = { diagnostics: (StyleDiagnostic & { update?: number })[] };

/** One step of the merge, the same for every node: set a longhand, or remove one. */
type StyleStep = { property: string; value: string | null };

/**
 * Merges `declarations` (or the declarations of `style`), in order, into the styles of each listed
 * node: unmentioned properties stay
 * as they are. A string value is normalized as by `normalizeDeclarations` (longhands, shorthands,
 * `var(--name)` of the document's tokens); `null` removes the property, or every longhand of a
 * shorthand. A rejected declaration changes nothing and is returned in `diagnostics`: the command
 * still applies the others, but those that depend on it (`refuseDependents`, the same on every
 * node), unless `atomic`, where it rejects the whole call. A warning on a
 * declaration kept (`var-fallback-used`) is returned too, and refuses nothing. Only the styles that
 * change get a patch. `white-space: pre` or `pre-wrap` is refused on a node that is not a Text
 * (#72); removed from a Text, its text is collapsed in the same command, its ranges carried through.
 *
 * With `updates` instead, each of them is merged in turn, over what the ones before it set (#175).
 * An update is judged on its own, as a call is, its diagnostics naming it; an unknown node in any
 * rejects the whole call, and `atomic` covers them all.
 */
export const setStyles: Command<SetStylesInput, SetStylesOutput> = {
  parseInput(input) {
    const batch = hasUpdates(input);
    const fields = batch
      ? readObject(input, ["updates"], ["atomic"])
      : readObject(input, ["nodeIds"], ["declarations", "style", "atomic"]);
    if (!fields.ok) return fields;
    const atomic = Object.hasOwn(fields.value, "atomic") ? fields.value.atomic : false;
    if (typeof atomic !== "boolean") return invalid("`atomic` must be a boolean.");
    if (batch) {
      const updates = readEntries(fields.value.updates, "updates", (entry) => {
        const each = readObject(entry, ["nodeIds"], ["declarations", "style"]);
        return each.ok ? readUpdate(each.value) : each;
      });
      return updates.ok ? { ok: true, value: { updates: updates.value, batch, atomic } } : updates;
    }
    const update = readUpdate(fields.value);
    return update.ok ? { ok: true, value: { updates: [update.value], batch, atomic } } : update;
  },
  compute(doc, { updates, batch, atomic }) {
    const at = (index: number, message: string) =>
      batch ? atEntry("updates", index, message) : message;
    const missing = missingNodes(doc, entryRefs(updates, batch));
    if (missing !== undefined) return missing;
    const edits = editNodes(doc, updates.length);
    const diagnostics: SetStylesOutput["diagnostics"] = [];
    const refused: string[] = [];
    for (const [i, update] of updates.entries()) {
      const merged = mergeStyles(edits.doc, update);
      for (const [id, node] of merged.nodes) edits.set(id, node);
      for (const diagnostic of merged.diagnostics) {
        diagnostics.push(batch ? { ...diagnostic, update: i } : diagnostic);
        // A warning (`var-fallback-used`) is on a declaration kept: only a refusal refuses the call.
        if (isRejection(diagnostic)) refused.push(at(i, diagnostic.message));
      }
    }
    if (atomic && refused.length > 0) {
      return invalid(`Nothing was changed: ${refused.join(" ")}`);
    }
    const patches: Patch[] = [];
    for (const [id, after] of edits.changed) {
      const before = doc.nodes[id] as Node;
      for (const patch of stylePatches(id, before.styles, after.styles)) patches.push(patch);
      if (before.type !== "Text" || after.type !== "Text") continue;
      for (const patch of textPatches(id, before, richTextOf(after))) patches.push(patch);
    }
    return { ok: true, patches, output: { diagnostics } };
  },
};

/** The fields of one update, of either form of the command. */
function readUpdate(fields: Record<string, unknown>): InputResult<StylesUpdate> {
  const nodeIds = readIdList(fields.nodeIds, "nodeIds");
  if (!nodeIds.ok) return nodeIds;
  const source = readStyleSource(fields);
  return source.ok ? { ok: true, value: { nodeIds: nodeIds.value, ...source.value } } : source;
}

/** The nodes of `update`, all in `doc`, as it leaves them, and what it says of its declarations. */
function mergeStyles(
  doc: Document,
  update: StylesUpdate,
): { nodes: Map<NodeId, Node>; diagnostics: StyleDiagnostic[] } {
  const { nodeIds } = update;
  // Normalizing does not depend on the node: done once, then replayed on each node.
  const list: ReadDeclaration[] = [];
  readDeclarations(
    update,
    ({ property, value, important }) => {
      list.push(
        value === null
          ? readRemoval(property)
          : readDeclaration({ property, value, important }, doc.tokens),
      );
    },
    (diagnostic) => list.push(unreadDeclaration(diagnostic)),
  );
  settleDeclarations(list, doc.tokens, {
    before: nodeIds.map((id) => (doc.nodes[id] as Node).styles),
  });
  const wraps = wrapsText(list);
  const steps: StyleStep[] = list.flatMap(({ longhands }) =>
    Object.entries(longhands).map(([property, value]) => ({ property, value })),
  );
  let diagnostics: StyleDiagnostic[] = list.flatMap((each) => each.diagnostics);

  const nodes = new Map<NodeId, Node>();
  // Whether a node keeps a `white-space` the steps set: a fallback's warning is then true.
  const setsWhiteSpace = steps.some((step) => step.property === "white-space" && step.value);
  let keepsWhiteSpace = false;
  // A node listed twice is set once.
  for (const id of new Set(nodeIds)) {
    const node = doc.nodes[id] as Node;
    const before = node.styles;
    const after: Styles = { ...before };
    for (const step of steps) {
      if (step.value === null) delete after[step.property];
      else after[step.property] = step.value;
    }
    const wrapped = wraps
      ? wrappedWhiteSpace(after, whiteSpaceAt(doc, doc.relations[id]?.parent))
      : undefined;
    if (wrapped !== undefined) after["white-space"] = wrapped;
    // Only a Text keeps its whitespace: the text it applies to is the node's own.
    if (node.type !== "Text" && preservesWhiteSpace(after) && !preservesWhiteSpace(before)) {
      const value = after["white-space"] as string;
      if (before["white-space"] === undefined) delete after["white-space"];
      else after["white-space"] = before["white-space"];
      diagnostics.push({
        property: "white-space",
        value,
        reason: "unsupported-value",
        message:
          `\`white-space: ${value}\` keeps a text's spaces and line breaks: set it on the Text ` +
          `nodes, not on \`${id}\` (a ${node.type}).`,
      });
    } else if (setsWhiteSpace) keepsWhiteSpace = true;
    // A text that no longer keeps its whitespace is collapsed, in the same command.
    nodes.set(
      id,
      node.type === "Text" && preservesWhiteSpace(before) && !preservesWhiteSpace(after)
        ? withRichText({ ...node, styles: after }, normalizeFor(richTextOf(node), node.tag, after))
        : { ...node, styles: after },
    );
  }
  // A fallback stored nowhere was not stored: only its refusal is said.
  if (setsWhiteSpace && !keepsWhiteSpace) {
    diagnostics = diagnostics.filter(
      (diagnostic) => isRejection(diagnostic) || diagnostic.property !== "white-space",
    );
  }
  return { nodes, diagnostics };
}

/** The `add`, `update` and `remove` patches that take `before` to `after`, in property order. */
function stylePatches(id: NodeId, before: Styles, after: Styles): Patch[] {
  const patches: Patch[] = [];
  const properties = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const property of [...properties].toSorted()) {
    const path = ["nodes", id, "styles", property];
    const old = Object.hasOwn(before, property) ? before[property] : undefined;
    const next = Object.hasOwn(after, property) ? after[property] : undefined;
    if (old === next) continue;
    if (next === undefined) patches.push({ op: "remove", path });
    else if (old === undefined) patches.push({ op: "add", path, value: next });
    else patches.push({ op: "update", path, value: next });
  }
  return patches;
}
