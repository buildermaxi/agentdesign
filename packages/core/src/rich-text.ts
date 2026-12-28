import type { Styles } from "./css-styles.ts";
import type { Tag } from "./document.ts";

/**
 * Rich text (#72): a `Text` node holds its whole text as one plain string, `\n` for each line break,
 * and an optional list of styled ranges over it. Pure functions on that pair: whitespace
 * normalization, ranges in canonical form, and the edits commands make (replacing a part of the
 * text, styling a part of it).
 */

/**
 * Characters `[start, end)` of a text, in UTF-16 code units, with styles that override the node's
 * own for them, as a `span` inside the element would. Canonical in a document (`checkRanges`).
 */
export type TextRange = { start: number; end: number; styles: Styles };

/**
 * The properties a range may set: inline text styles. Anything that would make the range a box of
 * its own (padding, `display`, borders, `line-height`…) belongs to a node.
 */
export const RANGE_PROPERTIES: ReadonlySet<string> = new Set([
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "word-spacing",
  "text-decoration-line",
  "text-decoration-color",
  "text-decoration-style",
  "text-decoration-thickness",
  "text-underline-offset",
  "text-transform",
  "font-variant-numeric",
  "text-shadow",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
  "background-color",
  "vertical-align",
]);

/** The `white-space` values that keep spaces and line breaks as written: on a Text node only. */
export const PRESERVING_WHITE_SPACE: ReadonlySet<string> = new Set(["pre", "pre-wrap"]);

/** Whether a node with these styles keeps its text's whitespace as written. */
export function preservesWhiteSpace(styles: Readonly<Styles>): boolean {
  const value = styles["white-space"];
  return value !== undefined && PRESERVING_WHITE_SPACE.has(value);
}

/** Tags whose leading and trailing whitespace Chrome renders, so `normalizeText` keeps it. */
const INLINE_TAGS: ReadonlySet<Tag> = new Set(["span", "a", "label"]);

/** What a normalization keeps: the text, and where each offset of the input went. */
export type Normalized = {
  text: string;
  /**
   * `offsets[i]`, for `i` from 0 to the input's length, is the offset in `text` of what was at `i`
   * in the input: a removed character takes the offset of the next kept one. `null` when nothing
   * changed.
   */
  offsets: Uint32Array | null;
};

/** Anything `normalizeText` may change: U+0000, CR, and in collapsed text tabs, form feeds and runs. */
const MAY_CHANGE_PRESERVED = /[\0\r]/;
const MAY_CHANGE_COLLAPSED = /[\0\r\t\f]| {2}| \n|\n /;

/**
 * A text as the model stores it in a node of tag `tag`. `\n` is a line break (a `<br>` in HTML).
 * Always: U+0000 is removed, CRLF and a lone CR become `\n`. In collapsed text (`preserve` false,
 * Chrome's `white-space: normal`): a tab or a form feed is a space, a run of spaces is one space, a
 * space next to a line break is dropped (Chrome lays none out at the end or start of a line), and so
 * is the leading and trailing space, except in an inline tag (`span`, `a`, `label`). Other spaces,
 * like U+00A0, are kept. In preserved text (`white-space: pre` or `pre-wrap`), nothing else changes.
 * Idempotent.
 */
export function normalizeText(text: string, tag: Tag, preserve = false): string {
  return normalizeWithOffsets(text, tag, preserve).text;
}

/** `normalizeText`, with where each offset of the input went (to carry ranges through it). */
export function normalizeWithOffsets(text: string, tag: Tag, preserve: boolean): Normalized {
  const inline = INLINE_TAGS.has(tag);
  const edges = !preserve && !inline && (text.startsWith(" ") || text.endsWith(" "));
  if (!edges && !(preserve ? MAY_CHANGE_PRESERVED : MAY_CHANGE_COLLAPSED).test(text)) {
    return { text, offsets: null };
  }
  // First pass: each character as stored, or none. `source[k]` is where the k-th one came from.
  const chars: string[] = [];
  const source: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let character = text[i] as string;
    if (character === "\0") continue;
    if (character === "\r") {
      if (text[i + 1] === "\n") continue;
      character = "\n";
    } else if (!preserve && (character === "\t" || character === "\f")) {
      character = " ";
    }
    chars.push(character);
    source.push(i);
  }
  // Second pass, collapsed text only: which spaces are laid out.
  const keep = chars.map(() => true);
  if (!preserve) {
    for (let k = 0; k < chars.length; k++) {
      if (chars[k] !== " ") continue;
      let end = k;
      while (chars[end + 1] === " ") end++;
      const before = k === 0 ? undefined : chars[k - 1];
      const after = end + 1 === chars.length ? undefined : chars[end + 1];
      // The first space of a run is kept between two characters, or at an inline tag's edge.
      const keepFirst =
        before !== "\n" &&
        after !== "\n" &&
        (inline || (before !== undefined && after !== undefined));
      for (let j = k; j <= end; j++) keep[j] = keepFirst && j === k;
      k = end;
    }
  }
  const out: string[] = [];
  const offsets = new Uint32Array(text.length + 1);
  let next = 0;
  for (let k = 0; k < chars.length; k++) {
    const at = source[k] as number;
    // Removed characters before this one point at it.
    for (; next < at; next++) offsets[next] = out.length;
    if (keep[k]) {
      offsets[at] = out.length;
      out.push(chars[k] as string);
    } else {
      offsets[at] = out.length;
    }
    next = at + 1;
  }
  for (; next <= text.length; next++) offsets[next] = out.length;
  return { text: out.join(""), offsets };
}

/** A text and its ranges: what a `Text` node holds. `ranges` is canonical, `[]` for none. */
export type RichText = { text: string; ranges: TextRange[] };

/** `rich` normalized for a node of tag `tag`, its ranges carried through and made canonical. */
export function normalizeRichText(rich: RichText, tag: Tag, preserve: boolean): RichText {
  const { text, offsets } = normalizeWithOffsets(rich.text, tag, preserve);
  if (offsets === null) return { text, ranges: canonicalRanges(rich.ranges, text) };
  const ranges = rich.ranges.map(({ start, end, styles }) => ({
    start: offsets[start] as number,
    end: offsets[end] as number,
    styles,
  }));
  return { text, ranges: canonicalRanges(ranges, text) };
}

/** A key that two equal sets of styles share, whatever the order of their properties. */
export function stylesKey(styles: Readonly<Styles>): string {
  return JSON.stringify(
    Object.entries(styles).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/**
 * Each character's styles as an index into `table` (`-1`: the node's own): the form edits work on.
 * Ranges may be out of order or overlap; a later one wins.
 */
type Runs = { styles: Int32Array; table: Styles[] };

function toRuns(length: number, ranges: readonly TextRange[]): Runs {
  const styles = new Int32Array(length).fill(-1);
  const table: Styles[] = [];
  const indexes = new Map<string, number>();
  for (const range of ranges) {
    // A range with no style sets nothing: it does not wipe the ranges under it.
    if (Object.keys(range.styles).length === 0) continue;
    const key = stylesKey(range.styles);
    let index = indexes.get(key);
    if (index === undefined) {
      index = table.length;
      table.push(range.styles);
      indexes.set(key, index);
    }
    styles.fill(index, Math.max(0, range.start), Math.min(length, range.end));
  }
  return { styles, table };
}

/** The canonical ranges of `runs` over `text`. */
function fromRuns({ styles, table }: Runs, text: string): TextRange[] {
  // Equal styles under two indexes are one: compare them by key.
  const keys = table.map((each) => (Object.keys(each).length === 0 ? null : stylesKey(each)));
  const ranges: TextRange[] = [];
  let start = 0;
  while (start < styles.length) {
    const key = keys[styles[start] as number] ?? null;
    let end = start + 1;
    while (end < styles.length && (keys[styles[end] as number] ?? null) === key) end++;
    // A range never splits a surrogate pair: one cut in two takes the whole pair.
    if (key !== null) {
      ranges.push({ start, end, styles: { ...(table[styles[start] as number] as Styles) } });
    }
    start = end;
  }
  return mendSurrogates(ranges, text);
}

/** Moves a boundary that splits a surrogate pair to after the pair, then merges again. */
function mendSurrogates(ranges: TextRange[], text: string): TextRange[] {
  const splits = (offset: number) =>
    offset > 0 && offset < text.length && isLowSurrogate(text, offset);
  if (!ranges.some(({ start, end }) => splits(start) || splits(end))) return ranges;
  const moved = ranges
    .map(({ start, end, styles }) => ({
      start: splits(start) ? start + 1 : start,
      end: splits(end) ? end + 1 : end,
      styles,
    }))
    .filter(({ start, end }) => start < end);
  // Moving a start past the pair may overlap the range before: the later one wins, as in `toRuns`.
  return fromRuns(toRuns(text.length, moved), text);
}

function isLowSurrogate(text: string, offset: number): boolean {
  const code = text.charCodeAt(offset);
  const previous = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff;
}

/**
 * `ranges` over `text` in canonical form: in order, each non-empty, inside the text, with at least
 * one style, not overlapping (a later range wins where they do), two that touch never with equal
 * styles, and no boundary inside a surrogate pair.
 */
export function canonicalRanges(ranges: readonly TextRange[], text: string): TextRange[] {
  if (ranges.length === 0) return [];
  return fromRuns(toRuns(text.length, ranges), text);
}

/** Why `ranges` over `text` are not canonical (`canonicalRanges`), or `undefined` when they are. */
export function rangesProblem(ranges: readonly TextRange[], text: string): string | undefined {
  let previous: TextRange | undefined;
  for (const [i, range] of ranges.entries()) {
    const { start, end, styles } = range;
    if (!(start >= 0 && start < end && end <= text.length)) {
      return `Range ${i} must have 0 ≤ start < end ≤ the text's length (${text.length}).`;
    }
    if (Object.keys(styles).length === 0) return `Range ${i} must set at least one style.`;
    if (previous !== undefined) {
      if (start < previous.end) return `Range ${i} must start after range ${i - 1} ends.`;
      if (start === previous.end && stylesKey(styles) === stylesKey(previous.styles)) {
        return `Ranges ${i - 1} and ${i} touch with the same styles: they must be one range.`;
      }
    }
    for (const offset of [start, end]) {
      if (offset > 0 && offset < text.length && isLowSurrogate(text, offset)) {
        return `Range ${i} must not split a character in two (a surrogate pair).`;
      }
    }
    previous = range;
  }
  return undefined;
}

/**
 * `rich` with `[from, to)` replaced by `insert`. What replaces characters takes the styles of the
 * first one it replaces (a bold word retyped stays bold); what is only inserted takes those of the
 * character before it, or at the start of the text those of the character after: what typing does.
 * Not normalized.
 */
export function spliceRichText(rich: RichText, from: number, to: number, insert: string): RichText {
  const text = rich.text.slice(0, from) + insert + rich.text.slice(to);
  if (rich.ranges.length === 0) return { text, ranges: [] };
  const runs = toRuns(rich.text.length, rich.ranges);
  const anchor = to > from ? from : from > 0 ? from - 1 : to < rich.text.length ? to : -1;
  const inserted = anchor === -1 ? -1 : (runs.styles[anchor] as number);
  const styles = new Int32Array(text.length);
  styles.set(runs.styles.subarray(0, from), 0);
  styles.fill(inserted, from, from + insert.length);
  styles.set(runs.styles.subarray(to), from + insert.length);
  return { text, ranges: fromRuns({ styles, table: runs.table }, text) };
}

/** A style to set on a part of a text, or to remove from it (`value` `null`). */
export type RangeDeclaration = { property: string; value: string | null };

/**
 * `rich` with `declarations` applied to the characters `[start, end)`, over the styles each already
 * has from its ranges. A removed property falls back to the node's own. Canonical.
 */
export function styleRichText(
  rich: RichText,
  start: number,
  end: number,
  declarations: readonly RangeDeclaration[],
): RichText {
  const runs = toRuns(rich.text.length, rich.ranges);
  const changed = new Map<number, number>();
  for (let i = start; i < end; i++) {
    const before = runs.styles[i] as number;
    let after = changed.get(before);
    if (after === undefined) {
      const styles: Styles = before === -1 ? {} : { ...(runs.table[before] as Styles) };
      for (const { property, value } of declarations) {
        if (value === null) delete styles[property];
        else styles[property] = value;
      }
      after = runs.table.length;
      runs.table.push(styles);
      changed.set(before, after);
    }
    runs.styles[i] = after;
  }
  return { text: rich.text, ranges: fromRuns(runs, rich.text) };
}

/** Where the styles of a text change: each part `[start, end)` with its ranges' styles (`{}`: none). */
export function textSegments(rich: RichText): { start: number; end: number; styles: Styles }[] {
  const segments: { start: number; end: number; styles: Styles }[] = [];
  let at = 0;
  for (const range of rich.ranges) {
    if (range.start > at) segments.push({ start: at, end: range.start, styles: {} });
    segments.push(range);
    at = range.end;
  }
  if (at < rich.text.length) segments.push({ start: at, end: rich.text.length, styles: {} });
  return segments;
}

/** A part `[start, end)` of a text as stored: where an edit was made in it. */
export type EditedSpan = { start: number; end: number };

/**
 * The smallest single replacement that turns `before` into `after`, never inside a surrogate pair.
 * Several can be the smallest when the change touches repeated characters (deleting either `A` of
 * `AA`): it is the last one, unless `edited` says where the edit was made in `before`. The
 * replacement then covers that part, and only grows to take what else changed beside it (a space
 * the edit made collapse, #241). A part away from where the texts differ is not this change: it is
 * not used.
 */
export function textDifference(
  before: string,
  after: string,
  edited?: EditedSpan,
): { from: number; to: number; insert: string } | null {
  if (before === after) return null;
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shortest && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < shortest &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix++;
  }
  let from = prefix;
  // At most what is left of the text past `edited`.
  let tail = before.length;
  if (edited !== undefined) {
    const start = Math.min(Math.max(0, edited.start), before.length);
    const end = Math.min(Math.max(start, edited.end), before.length);
    // Where the smallest replacements can be in `before`: from the earliest start one can have to
    // the latest end. A part that does not touch it is not this change.
    const earliest = Math.min(prefix, Math.max(0, shortest - suffix));
    const latest = Math.max(before.length - suffix, prefix + before.length - shortest);
    if (start <= latest && end >= earliest) {
      from = Math.min(start, prefix);
      tail = before.length - end;
    }
  }
  // Neither text is cut inside a pair, at the start or at the end of the replacement. The start
  // first: the end is shared past it, never in what it gave back (`😁😀` to `😀` deletes `😁`).
  while (from > 0 && (isLowSurrogate(before, from) || isLowSurrogate(after, from))) from--;
  let kept = Math.min(suffix, tail, shortest - from);
  while (
    kept > 0 &&
    (isLowSurrogate(before, before.length - kept) || isLowSurrogate(after, after.length - kept))
  ) {
    kept--;
  }
  return { from, to: before.length - kept, insert: after.slice(from, after.length - kept) };
}
