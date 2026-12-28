import type { ReadDeclaration } from "../css-dependents.ts";
import type { CssDiagnostic } from "../css-parse.ts";
import {
  isRejection,
  isShorthand,
  normalizeDeclarations,
  readDeclaration,
  settleDeclarations,
  SHORTHAND_LONGHANDS,
  type Styles,
  unreadDeclaration,
} from "../css-styles.ts";
import type { Document, Node, NodeId, Tag, TextNode } from "../document.ts";
import { type ImportDiagnostic, readInlineHtml } from "../html-import.ts";
import type { JsonValue, Patch } from "../patch.ts";
import {
  type EditedSpan,
  normalizeRichText,
  normalizeText,
  preservesWhiteSpace,
  RANGE_PROPERTIES,
  type RangeDeclaration,
  type RichText,
  spliceRichText,
  styleRichText,
  stylesKey,
  textDifference,
  textSegments,
  type TextRange,
} from "../rich-text.ts";
import type { Tokens } from "../tokens.ts";
import { missingNodes } from "../unknown-ids.ts";
import { atEntry, editNodes, entryRefs, hasUpdates, readEntries, type Updates } from "./batch.ts";
import { type Command, type InputResult, invalid, readObject } from "./contract.ts";
import { readDeclarations, readStyleSource, type StyleSource } from "./style-source.ts";
import type { StyleDiagnostic } from "./styles.ts";

/** What a Text node holds: its text and its ranges (`[]` for none). */
export function richTextOf(node: TextNode): RichText {
  return { text: node.text, ranges: node.ranges ?? [] };
}

/** Text node `node` holding `rich`, canonical: no empty `ranges`. */
export function withRichText(node: TextNode, { text, ranges }: RichText): TextNode {
  const { ranges: _, ...rest } = node;
  return ranges.length === 0 ? { ...rest, text } : { ...rest, text, ranges };
}

/**
 * The patches that give Text node `nodeId` the text and ranges of `after`, which must be
 * normalized for it and canonical: an `update` of `text` when it changes, and `ranges` added,
 * updated as a whole or removed (absent when there is none).
 */
export function textPatches(nodeId: NodeId, node: TextNode, after: RichText): Patch[] {
  const patches: Patch[] = [];
  if (after.text !== node.text) {
    patches.push({ op: "update", path: ["nodes", nodeId, "text"], value: after.text });
  }
  const before = node.ranges ?? [];
  if (!sameRanges(before, after.ranges)) {
    const path = ["nodes", nodeId, "ranges"];
    const value = after.ranges as unknown as JsonValue;
    if (after.ranges.length === 0) patches.push({ op: "remove", path });
    else patches.push({ op: before.length === 0 ? "add" : "update", path, value });
  }
  return patches;
}

function sameRanges(a: readonly TextRange[], b: readonly TextRange[]): boolean {
  return (
    a.length === b.length &&
    a.every((range, i) => {
      const other = b[i] as TextRange;
      return (
        range.start === other.start &&
        range.end === other.end &&
        stylesKey(range.styles) === stylesKey(other.styles)
      );
    })
  );
}

/** `rich` normalized for a Text node with this tag and these styles. */
export function normalizeFor(rich: RichText, tag: Tag, styles: Readonly<Styles>): RichText {
  return normalizeRichText(rich, tag, preservesWhiteSpace(styles));
}

/** One change of `setText`: the new text of one Text node. */
export type TextUpdate =
  | {
      nodeId: NodeId;
      text: string;
      ranges?: TextRange[];
      edited?: EditedSpan;
      html?: undefined;
    }
  | { nodeId: NodeId; text?: undefined; ranges?: undefined; edited?: undefined; html: string };
export type SetTextInput = Updates<TextUpdate>;
/** In a batch, `update` is the index in `updates` of the one the diagnostic is about. */
export type SetTextOutput = { diagnostics?: (ImportDiagnostic & { update?: number })[] };

/**
 * Replaces the text of a Text node, normalized for its tag and its `white-space` (`\n` is a line
 * break). With `text` alone, the node's ranges are carried through the smallest single change, so
 * fixing a word keeps a bold word bold. `edited`, the part `[start, end)` of the text as stored that
 * the edit replaced (an editor knows it), places that change where it was made when several places
 * give the same text: deleting the first `A` of `AA` keeps the second one's styles (#241). With
 * `ranges` instead, they replace the node's (their offsets count in `text` as given, before it is
 * normalized). With `html` instead, inline markup is read as an import reads a text
 * (`readInlineHtml`: `<b>`, `<span style>`, `<br>`…), and what it drops is returned in
 * `diagnostics`; markup that is not inline is refused.
 *
 * With `updates` instead, a list of such changes (#175), each is made in turn; one that is refused
 * (an unknown node, one that is no Text) refuses them all, and the diagnostics name theirs.
 */
export const setText: Command<SetTextInput, SetTextOutput> = {
  parseInput(input) {
    if (hasUpdates(input)) {
      const fields = readObject(input, ["updates"], []);
      if (!fields.ok) return fields;
      const updates = readEntries(fields.value.updates, "updates", readTextUpdate);
      return updates.ok ? { ok: true, value: { updates: updates.value, batch: true } } : updates;
    }
    const update = readTextUpdate(input);
    return update.ok ? { ok: true, value: { updates: [update.value], batch: false } } : update;
  },
  compute(doc, { updates, batch }) {
    const missing = missingNodes(doc, entryRefs(updates, batch));
    if (missing !== undefined) return missing;
    const edits = editNodes(doc, updates.length);
    const output: SetTextOutput = {};
    for (const [i, update] of updates.entries()) {
      const written = writeText(edits.doc, update);
      if (!written.ok) return batch ? invalid(atEntry("updates", i, written.message)) : written;
      edits.set(update.nodeId, written.node);
      if (written.diagnostics === undefined) continue;
      output.diagnostics ??= [];
      for (const diagnostic of written.diagnostics) {
        output.diagnostics.push(batch ? { ...diagnostic, update: i } : diagnostic);
      }
    }
    const patches: Patch[] = [];
    for (const [id, after] of edits.changed) {
      const rich = richTextOf(after as TextNode);
      for (const patch of textPatches(id, doc.nodes[id] as TextNode, rich)) patches.push(patch);
    }
    return { ok: true, patches, output };
  },
};

function readTextUpdate(input: unknown): InputResult<TextUpdate> {
  const fields = readObject(input, ["nodeId"], ["text", "ranges", "html", "edited"]);
  if (!fields.ok) return fields;
  const { nodeId, text, ranges, html, edited } = fields.value;
  if (typeof nodeId !== "string") return invalid("`nodeId` must be an ID.");
  if (html !== undefined) {
    if (text !== undefined || ranges !== undefined || edited !== undefined) {
      return invalid("Give either `text` (and `ranges` or `edited`) or `html`, not both.");
    }
    if (typeof html !== "string") return invalid("`html` must be a string.");
    return { ok: true, value: { nodeId, html } };
  }
  if (typeof text !== "string") return invalid("`text` must be a string (or give `html`).");
  if (edited !== undefined) {
    if (ranges !== undefined) return invalid("Give `ranges` or `edited`, not both.");
    const span = readObject(edited, ["start", "end"], []);
    if (!span.ok) return invalid(`\`edited\` is malformed: ${span.message}`);
    const { start, end } = span.value;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      (start as number) < 0 ||
      (start as number) > (end as number)
    ) {
      return invalid("`edited` must have integers 0 ≤ `start` ≤ `end`.");
    }
    return {
      ok: true,
      value: { nodeId, text, edited: { start: start as number, end: end as number } },
    };
  }
  if (ranges === undefined) return { ok: true, value: { nodeId, text } };
  const read = readRanges(ranges, text);
  if (!read.ok) return read;
  return { ok: true, value: { nodeId, text, ranges: read.value } };
}

/** The Text node of `update` as it leaves it, with its `diagnostics` when it can have some. */
function writeText(
  doc: Document,
  update: TextUpdate,
): { ok: true; node: TextNode; diagnostics?: ImportDiagnostic[] } | { ok: false; message: string } {
  const node = textNode(doc.nodes, update.nodeId);
  if (!node.ok) return node;
  const { value } = node;
  const preserve = preservesWhiteSpace(value.styles);
  const write = (raw: RichText) => withRichText(value, normalizeRichText(raw, value.tag, preserve));
  if (update.html !== undefined) {
    const read = readInlineHtml(update.html, value.tag, preserve, doc.tokens);
    if (!read.ok) return invalid(read.message);
    const { text, ranges, diagnostics } = read;
    return { ok: true, node: write({ text, ranges }), diagnostics };
  }
  if (update.ranges !== undefined) {
    const styled = checkRangeStyles(update.ranges, doc.tokens);
    if (!styled.ok) return styled;
    const written = write({ text: update.text, ranges: styled.value });
    if (styled.warnings.length === 0) return { ok: true, node: written };
    const diagnostics = styled.warnings.map(({ property, value: warned, reason, message }) => ({
      reason,
      message,
      tag: value.tag,
      property,
      value: warned,
    }));
    return { ok: true, node: written, diagnostics };
  }
  // Against the text as stored: spaces that collapse away change nothing, and move no range.
  const before = richTextOf(value);
  const change = textDifference(
    before.text,
    normalizeText(update.text, value.tag, preserve),
    update.edited,
  );
  const raw =
    change === null ? before : spliceRichText(before, change.from, change.to, change.insert);
  return { ok: true, node: write(raw) };
}

/** `declarations`, or `style` text: the two forms of `setStyles` (`StyleSource`). */
export type SetTextStylesInput = {
  nodeId: NodeId;
  start: number;
  end: number;
  atomic: boolean;
} & StyleSource;
export type SetTextStylesOutput = { diagnostics: StyleDiagnostic[] };

/** The diagnostic of a property a part of a text does not take. */
function notRange(property: string, value: string | null): StyleDiagnostic {
  return {
    property,
    value,
    reason: "unsupported-property",
    message:
      `\`${property}\` is not a style of a part of a text: set it on the node (setStyles). ` +
      `A part of a text takes ${[...RANGE_PROPERTIES].join(", ")}.`,
  };
}

/**
 * Styles the characters `[start, end)` of a Text node: each declaration is set over the styles the
 * characters already have from their ranges (`null` removes it, so they take the node's own again),
 * and the ranges are made canonical again. Only the styles a range takes (`RANGE_PROPERTIES`), each
 * normalized as by `setStyles`; another one is refused in `diagnostics`, and the others still apply
 * unless `atomic`, where the whole call is refused. `style` text is read as `setStyles` reads it.
 */
export const setTextStyles: Command<SetTextStylesInput, SetTextStylesOutput> = {
  parseInput(input) {
    const fields = readObject(
      input,
      ["nodeId", "start", "end"],
      ["declarations", "style", "atomic"],
    );
    if (!fields.ok) return fields;
    const { nodeId, start, end } = fields.value;
    const atomic = Object.hasOwn(fields.value, "atomic") ? fields.value.atomic : false;
    if (typeof nodeId !== "string") return invalid("`nodeId` must be an ID.");
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return invalid("`start` and `end` must be integers.");
    }
    if ((start as number) < 0 || (start as number) > (end as number)) {
      return invalid("`start` and `end` must have 0 ≤ start ≤ end.");
    }
    if (typeof atomic !== "boolean") return invalid("`atomic` must be a boolean.");
    const source = readStyleSource(fields.value);
    if (!source.ok) return source;
    return {
      ok: true,
      value: { nodeId, start: start as number, end: end as number, atomic, ...source.value },
    };
  },
  compute(doc, input) {
    const { nodeId, start, end, atomic } = input;
    const missing = missingNodes(doc, [{ id: nodeId }]);
    if (missing !== undefined) return missing;
    const node = textNode(doc.nodes, nodeId);
    if (!node.ok) return node;
    const { id, value } = node;
    if (end > value.text.length) {
      return invalid(`\`end\` ${end} is past the end of the text (${value.text.length}).`);
    }
    const list: ReadDeclaration[] = [];
    readDeclarations(
      input,
      ({ property, value: written, important }) => {
        const read: ReadDeclaration =
          written === null
            ? {
                property,
                value: null,
                longhands: Object.fromEntries(
                  (isShorthand(property) ? SHORTHAND_LONGHANDS[property] : [property]).map(
                    (longhand) => [longhand, null],
                  ),
                ),
                diagnostics: [],
              }
            : readDeclaration({ property, value: written, important }, doc.tokens);
        // Set or removed, a shorthand a part of a text cannot take whole is refused. A fallback's
        // warning goes with it: it would say it was stored.
        const fits = Object.keys(read.longhands).every((longhand) =>
          RANGE_PROPERTIES.has(longhand),
        );
        list.push(fits ? read : unreadDeclaration(notRange(property, written)));
      },
      (diagnostic) => list.push(unreadDeclaration(diagnostic)),
    );
    // What each part it goes over already shows: the node's styles under its ranges' own.
    const parts = textSegments(richTextOf(value)).filter(
      (segment) => segment.start < end && segment.end > start,
    );
    settleDeclarations(list, doc.tokens, {
      part: true,
      before: parts.map(({ styles }) => {
        const { "background-color": _box, ...own } = styles;
        return Object.assign({}, value.styles, own);
      }),
    });
    const steps: RangeDeclaration[] = list.flatMap(({ longhands }) =>
      Object.entries(longhands).map(([property, longhand]) => ({ property, value: longhand })),
    );
    const diagnostics: StyleDiagnostic[] = list.flatMap((each) => each.diagnostics);
    const refused = diagnostics.filter(isRejection);
    if (atomic && refused.length > 0) {
      return invalid(
        `Nothing was changed: ${refused.map((diagnostic) => diagnostic.message).join(" ")}`,
      );
    }
    const after = styleRichText(richTextOf(value), start, end, steps);
    return { ok: true, patches: textPatches(id, value, after), output: { diagnostics } };
  },
};

/** Node `nodeId`, which `nodes` has, as a Text node, or why it is not one. */
function textNode(
  nodes: Readonly<Record<NodeId, Node>>,
  nodeId: NodeId,
): { ok: true; id: NodeId; value: TextNode } | { ok: false; message: string } {
  const node = nodes[nodeId] as Node;
  if (node.type === "Image") {
    return invalid(`\`${nodeId}\` is an Image: an image has no text, set its source instead.`);
  }
  if (node.type === "Svg") {
    return invalid(`\`${nodeId}\` is an Svg: it has no text, set its markup instead.`);
  }
  if (node.type !== "Text") return invalid(`\`${nodeId}\` is a Frame: it has no text.`);
  return { ok: true, id: nodeId, value: node };
}

/** `ranges` as given to `setText`: `{ start, end, styles }` inside `text`, styles as strings. */
function readRanges(
  value: unknown,
  text: string,
): { ok: true; value: TextRange[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) return invalid("`ranges` must be an array.");
  const ranges: TextRange[] = [];
  for (const [i, item] of (value as unknown[]).entries()) {
    const fields = readObject(item, ["start", "end", "styles"], []);
    if (!fields.ok) return invalid(`Range ${i} is malformed: ${fields.message}`);
    const { start, end, styles } = fields.value;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return invalid(`Range ${i}: \`start\` and \`end\` must be integers.`);
    }
    if (!(
      (start as number) >= 0 &&
      (start as number) <= (end as number) &&
      (end as number) <= text.length
    )) {
      return invalid(
        `Range ${i} must have 0 ≤ start ≤ end ≤ the length of \`text\` (${text.length}).`,
      );
    }
    const read = readObject(styles, [], Object.keys(styles ?? {}));
    if (!read.ok) return invalid(`Range ${i}: \`styles\` must be an object of styles.`);
    const copy: Styles = {};
    for (const [property, style] of Object.entries(read.value)) {
      if (typeof style !== "string")
        return invalid(`Range ${i}: \`${property}\` must be a string.`);
      copy[property] = style;
    }
    ranges.push({ start: start as number, end: end as number, styles: copy });
  }
  return { ok: true, value: ranges };
}

/**
 * Ranges whose styles are each a range style, valid, normalized; refused at the first that is not.
 * `warnings`: what was kept with a warning (`var-fallback-used`), in order.
 */
function checkRangeStyles(
  ranges: readonly TextRange[],
  tokens: Tokens,
): { ok: true; value: TextRange[]; warnings: CssDiagnostic[] } | { ok: false; message: string } {
  const out: TextRange[] = [];
  const warnings: CssDiagnostic[] = [];
  for (const [i, range] of ranges.entries()) {
    const declarations = Object.entries(range.styles).map(([property, value]) => ({
      property,
      value,
    }));
    const normalized = normalizeDeclarations(declarations, tokens);
    const first = normalized.diagnostics.find(isRejection);
    if (first !== undefined) return invalid(`Range ${i}: ${first.message}`);
    warnings.push(...normalized.diagnostics);
    const outside = Object.keys(normalized.styles).find(
      (property) => !RANGE_PROPERTIES.has(property),
    );
    if (outside !== undefined) {
      return invalid(
        `Range ${i}: \`${outside}\` is not a style of a part of a text: set it on the node (setStyles).`,
      );
    }
    out.push({ start: range.start, end: range.end, styles: normalized.styles });
  }
  // Later ranges win where they overlap, as in `canonicalRanges`.
  return { ok: true, value: out, warnings };
}
