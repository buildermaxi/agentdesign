import {
  normalizeText,
  normalizeWithOffsets,
  type RichText,
  type Styles,
  type Tag,
  type TextRange,
  textSegments,
} from "@opendesign/core";
import { type Node as ProseMirrorNode, Schema } from "prosemirror-model";

/**
 * The mapping between a `Text` node and the ProseMirror document its editor works on, both ways,
 * pure. The document is the text itself (`doc: text*`, no paragraph), a line break a `\n` in it, so
 * a position in it is an offset in the text. A styled range is a mark that only shows: it carries
 * the CSS that places its glyphs (`css`), and the editor never reads styles back from it, since
 * the document's ranges follow the text through `setText` and change through `setTextStyles`.
 */
export const TEXT_SCHEMA = new Schema({
  nodes: {
    // `pre`: ProseMirror reads a line break typed or pasted as `\n`, not as a space.
    doc: { content: "text*", whitespace: "pre" },
    text: {},
  },
  marks: {
    range: {
      attrs: { css: {} },
      toDOM: (mark) => ["span", { style: mark.attrs.css as string }, 0],
    },
  },
});

/** A part of the text and the CSS its mark shows it with: `[from, to)` in the editor's text. */
export type LayerMark = { from: number; to: number; css: string };

/** The ProseMirror document that shows `text`, with `marks`. */
export function textToDoc(text: string, marks: readonly LayerMark[] = []): ProseMirrorNode {
  // ProseMirror has no empty text node: an empty text is an empty document.
  if (text === "") return TEXT_SCHEMA.node("doc", null, []);
  const parts: ProseMirrorNode[] = [];
  let at = 0;
  const plain = (to: number) => {
    if (to > at) parts.push(TEXT_SCHEMA.text(text.slice(at, to)));
  };
  for (const { from, to, css } of marks) {
    plain(from);
    if (to > from) {
      parts.push(
        TEXT_SCHEMA.text(text.slice(from, to), [TEXT_SCHEMA.marks.range!.create({ css })]),
      );
    }
    at = to;
  }
  plain(text.length);
  return TEXT_SCHEMA.node("doc", null, parts);
}

/** The marks a ProseMirror document shows, in order, as `LayerMark`s. */
export function docMarks(doc: ProseMirrorNode): LayerMark[] {
  const marks: LayerMark[] = [];
  doc.forEach((child, offset) => {
    const mark = child.marks[0];
    if (mark === undefined) return;
    const css = mark.attrs.css as string;
    const last = marks.at(-1);
    if (last !== undefined && last.to === offset && last.css === css) last.to += child.nodeSize;
    else marks.push({ from: offset, to: offset + child.nodeSize, css });
  });
  return marks;
}

/**
 * The text a `Text` node of tag `tag` holds for ProseMirror document `doc`: what was typed,
 * normalized exactly as an import would (`normalizeText`; `preserve` for `white-space: pre` or
 * `pre-wrap`).
 */
export function docToText(doc: ProseMirrorNode, tag: Tag, preserve = false): string {
  return normalizeText(doc.textContent, tag, preserve);
}

/** A run `[from, to)` of a text. */
export type TextRange_ = { from: number; to: number };
export type { TextRange_ as TextSpan };

/** HTML whitespace that collapses into a space (a line break is not one). */
const SPACES: ReadonlySet<string> = new Set([" ", "\t", "\f"]);

/**
 * The characters of the text `typed` in a node of tag `tag` that the scene does not lay out, so
 * the editor's layer gives them no room: what `normalizeText` drops (every space after the first of
 * a run, the spaces a block starts with, those next to a line break, U+0000), with one exception:
 * the first space typed at the end of a block's text after a word, which waits there, laid out,
 * for the word that will follow it. An inline tag keeps a space at its start in the document;
 * `leadingDropped` says the scene does not lay that one out either (at the start of a line, after
 * another space). A preserved text (`preserve`) lays out every character but U+0000.
 */
export function collapsedSpaces(
  typed: string,
  tag: Tag,
  leadingDropped: boolean,
  preserve = false,
): TextRange_[] {
  const { offsets } = normalizeWithOffsets(typed, tag, preserve);
  const collapsed = Array.from({ length: typed.length }, (_, i) =>
    offsets === null ? false : offsets[i] === offsets[i + 1],
  );
  if (!preserve) {
    let end = typed.length;
    while (end > 0 && SPACES.has(typed[end - 1] as string)) end--;
    const before = typed[end - 1];
    if (end < typed.length && before !== undefined && before !== "\n" && before !== "\u0000") {
      collapsed[end] = false;
    }
    // The first character laid out: a space there is the one the scene drops.
    const first = collapsed.indexOf(false);
    if (leadingDropped && first !== -1 && SPACES.has(typed[first] as string))
      collapsed[first] = true;
  }
  const ranges: TextRange_[] = [];
  for (let i = 0; i < typed.length; i++) {
    if (!collapsed[i]) continue;
    const last = ranges.at(-1);
    if (last !== undefined && last.to === i) last.to = i + 1;
    else ranges.push({ from: i, to: i + 1 });
  }
  return ranges;
}

/**
 * Text from outside (a paste) as plain text: its line breaks kept (CRLF and CR become `\n`),
 * U+0000 dropped, and outside a preserved text tabs and form feeds as spaces. The spaces are
 * collapsed on commit.
 */
export function pastedText(text: string, preserve = false): string {
  const lines = text.replaceAll("\u0000", "").replaceAll(/\r\n|\r/g, "\n");
  return preserve ? lines : lines.replaceAll(/[\t\f]/g, " ");
}

/** Replacing `[from, to)` of a text with `insert`. */
export type TextChange = { from: number; to: number; insert: string };

/**
 * The smallest single replacement that turns `before` into `after`, or `null` when they are equal:
 * what they share at the start and at the end stays, so a caret there stays where it was. It never
 * cuts a surrogate pair in two.
 */
export function textChange(before: string, after: string): TextChange | null {
  if (before === after) return null;
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(before.charCodeAt(start - 1))) start--;
  let end = 0;
  while (
    end < shortest - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end++;
  }
  if (end > 0 && isLowSurrogate(before.charCodeAt(before.length - end))) end--;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * The marks the editor shows for the document's `rich` text while the person's text is `typed`:
 * each typed character takes the styles of the document character it became, a space the
 * document dropped those of the next one kept (or the last). `css` gives a range's styles as the
 * mark shows them; a range whose `css` is empty shows no mark.
 */
export function layerMarks(
  typed: string,
  tag: Tag,
  preserve: boolean,
  rich: RichText,
  css: (styles: Styles) => string,
): LayerMark[] {
  if (rich.ranges.length === 0) return [];
  const { offsets } = normalizeWithOffsets(typed, tag, preserve);
  const byOffset: string[] = Array.from({ length: rich.text.length }, () => "");
  for (const { start, end, styles } of rich.ranges) byOffset.fill(css(styles), start, end);
  const marks: LayerMark[] = [];
  for (let i = 0; i < typed.length; i++) {
    const at = offsets === null ? i : (offsets[i] as number);
    // A character the document does not hold looks like the one before it, as it would once typed.
    const removed = offsets !== null && at === offsets[i + 1];
    const value = byOffset[Math.min(removed && at > 0 ? at - 1 : at, byOffset.length - 1)] ?? "";
    if (value === "") continue;
    const last = marks.at(-1);
    if (last !== undefined && last.to === i && last.css === value) last.to = i + 1;
    else marks.push({ from: i, to: i + 1, css: value });
  }
  return marks;
}

/** What one step of a ProseMirror transaction changed: ProseMirror's `StepMap`. */
export type StepChanges = {
  map(position: number, assoc?: number): number;
  forEach(each: (oldStart: number, oldEnd: number, newStart: number, newEnd: number) => void): void;
};

/**
 * The part `[from, to)` of the text before a transaction that its steps (`maps`, in order) replaced,
 * whatever else the text around it shares with what replaced it: deleting the first `A` of `AA` is
 * `[0, 1)`, never `[1, 2)`, though both leave `A` (#241). `null` when no step replaced anything.
 */
export function replacedSpan(
  maps: readonly StepChanges[],
  beforeLength: number,
  afterLength: number,
): TextRange_ | null {
  // What the steps so far replaced, in the text as they leave it.
  let from = -1;
  let to = -1;
  for (const map of maps) {
    if (from !== -1) {
      from = map.map(from, -1);
      to = map.map(to, 1);
    }
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      from = from === -1 ? newStart : Math.min(from, newStart);
      to = Math.max(to, newEnd);
    });
  }
  if (from === -1) return null;
  // Everything before `from` and after `to` is the text before, untouched.
  return { from, to: beforeLength - (afterLength - to) };
}

/** The document offsets of the typed text's `[from, to)`: where those characters went. */
export function documentSpan(
  typed: string,
  tag: Tag,
  preserve: boolean,
  from: number,
  to: number,
): { start: number; end: number } {
  const { offsets } = normalizeWithOffsets(typed, tag, preserve);
  if (offsets === null) return { start: from, end: to };
  return { start: offsets[from] as number, end: offsets[to] as number };
}

/** The styles of a node a toggle reads to know what its text looks like outside every range. */
export type BaseText = { bold: boolean; italic: boolean; underline: boolean };

export type TextToggle = "bold" | "italic" | "underline";

/** What each toggle sets, and what it sets to turn it off over a base that has it. */
const TOGGLES: Readonly<
  Record<TextToggle, { property: string; on: string; off: string; has(value: string): boolean }>
> = {
  bold: {
    property: "font-weight",
    on: "700",
    off: "400",
    has: (value) => value === "bold" || value === "bolder" || Number(value) >= 600,
  },
  italic: {
    property: "font-style",
    on: "italic",
    off: "normal",
    has: (value) => value === "italic" || value.startsWith("oblique"),
  },
  underline: {
    property: "text-decoration-line",
    on: "underline",
    off: "none",
    has: (value) => value.split(" ").includes("underline"),
  },
};

/** One style a toggle writes over `[start, end)` of a text (`null` removes it). */
export type ToggleStep = { start: number; end: number; property: string; value: string | null };

/**
 * What a bold, italic or underline toggle writes over `[start, end)` of `rich`: off when every
 * character there has it already (from its range, or from the node when no range says otherwise),
 * on otherwise. Off removes the style from the ranges when the node does not have it, and writes
 * the opposite when it does. Underline is one keyword of `text-decoration-line` among others: it is
 * added or removed part by part, so a strikethrough stays. Nothing for an empty span.
 */
export function toggleSteps(
  toggle: TextToggle,
  rich: RichText,
  start: number,
  end: number,
  base: BaseText,
): ToggleStep[] {
  if (start >= end) return [];
  const { property, on, off, has } = TOGGLES[toggle];
  const parts = textSegments(rich)
    .filter((segment) => segment.end > start && segment.start < end)
    .map((segment) => ({
      start: Math.max(segment.start, start),
      end: Math.min(segment.end, end),
      value: segment.styles[property],
    }));
  const all = parts.every(({ value }) => (value === undefined ? base[toggle] : has(value)));
  if (toggle !== "underline") {
    return [{ start, end, property, value: !all ? on : base[toggle] ? off : null }];
  }
  const steps: ToggleStep[] = [];
  for (const part of parts) {
    const kept = (part.value ?? "").split(" ").filter((one) => one !== "" && one !== "none");
    const others = kept.filter((one) => one !== on);
    const words = all ? others : [on, ...others];
    const value = words.length > 0 ? words.join(" ") : all && base.underline ? off : null;
    const last = steps.at(-1);
    if (last !== undefined && last.end === part.start && last.value === value) last.end = part.end;
    else steps.push({ start: part.start, end: part.end, property, value });
  }
  return steps;
}

/** Whether the node's own computed style already has each toggle. */
export function baseText(computed: { getPropertyValue(property: string): string }): BaseText {
  return {
    bold: TOGGLES.bold.has(computed.getPropertyValue("font-weight")),
    italic: TOGGLES.italic.has(computed.getPropertyValue("font-style")),
    underline: TOGGLES.underline.has(computed.getPropertyValue("text-decoration-line")),
  };
}

/** The properties of a range that move glyphs: what the layer's marks show. Paint stays out. */
const LAYOUT_PROPERTIES: readonly string[] = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "font-variant-numeric",
  "vertical-align",
];

/** A range's styles as the editor's layer shows them: only what places glyphs. */
export function layerCss(styles: Readonly<Styles>): string {
  return LAYOUT_PROPERTIES.filter((property) => styles[property] !== undefined)
    .map((property) => `${property}: ${styles[property]}`)
    .join("; ");
}

export type { TextRange };
