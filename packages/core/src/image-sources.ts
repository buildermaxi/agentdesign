import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
import { isAssetReference } from "./assets.ts";
import { type DeclarationLocation, readDeclarationList } from "./css-parse.ts";
import { isRejection, readDeclaration, readRemoval, settleDeclarations } from "./css-styles.ts";
import { locateUrls, type UrlLocation } from "./css-values.ts";
import { type ImportedNode, runImport } from "./html-import.ts";
import type { Tokens } from "./tokens.ts";

/**
 * The outside images of HTML given to `insertHtml`, and of styles given to `setStyles`: the app
 * resolves them into the image library before the command runs, then rewrites them to asset
 * references (#52). An image is the `src` of an `img`, or a `url()`
 * of a `background-image` (or `background`) declaration. `core` never fetches; these helpers only
 * say which sources to resolve and put the references in place. They read the HTML as
 * `importHtml` does, and CSS as the style parser does, never with a regular expression.
 */

/** Where HTML uses an image: an `img`'s `src`, or a `url()` in an element's `style`. */
export type ImageUse =
  | { source: string; tag: "img"; attribute: "src" }
  | {
      source: string;
      /** The element, as written (lowercase). */
      tag: string;
      attribute: "style";
      /** The declaration's property, lowercase: `background-image` or `background`. */
      property: string;
    };

/** An `img` the import keeps once its source is in the library, and where its `src` is written. */
type KeptImage = { kind: "img"; src: string; start: number; end: number };

/** A `style` attribute with declarations whose images the import keeps, and where it is written. */
type KeptStyle = {
  kind: "style";
  tag: string;
  style: string;
  start: number;
  end: number;
  declarations: ImageDeclaration[];
};

/** A declaration that holds a `url()`, located in its `style` text. */
type ImageDeclaration = {
  property: string;
  value: string;
  important: boolean;
  at: DeclarationLocation;
  urls: UrlLocation[];
};

/** A `style` attribute that holds a `url()`, wherever it is in the HTML. */
type StyleRecord = KeptStyle & { all: ImageDeclaration[]; node: boolean };

type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

/** What `findKept` reads an `od-clone` as: a node that may sit anywhere, with no text. */
const CLONE_PLACEHOLDER: ImportedNode = {
  type: "Frame",
  tag: "span",
  name: "Frame",
  styles: {},
  hidden: false,
  locked: false,
  children: [],
};

/** No token changes whether an `img` is kept: styles never drop an element. */
const NO_TOKENS: Tokens = { modes: ["default"], items: {} };

/**
 * The `img` and the background declarations the import of `html` keeps, in document order. As
 * written (`resolved`): an `img` of the library, a declaration the style parser accepts. Otherwise,
 * as if every outside source were an image of the library: the import then runs on the HTML with
 * each `url()` of a `style` read as an asset reference, so it makes the same choices as on the
 * HTML once rewritten (a `span` with a background image is a node of its own, not a range of a
 * text). Each declaration is judged as `setStyles` does, with those it depends on: one a later
 * declaration overrides still counts, so a shorthand keeps its other longhands and a fallback is ready when a
 * later image cannot be added.
 */
function findKept(html: string, resolved: boolean, tokens: Tokens): (KeptImage | KeptStyle)[] {
  const records = findStyleRecords(html, resolved, tokens);
  const edits: Edit[] = [];
  if (!resolved) {
    let index = 0;
    for (const record of records) {
      const urls = record.all.flatMap(({ at, urls: located }) =>
        located.map(({ start, end }) => ({
          start: at.valueStart + start,
          end: at.valueStart + end,
          text: `url(${placeholder(index++)})`,
        })),
      );
      const style = applyEdits(record.style, urls);
      edits.push({
        start: record.start,
        end: record.end,
        text: `style="${escapeAttribute(style)}"`,
      });
    }
  }
  const imported = applyEdits(html, edits);
  // Offsets in `imported` back to `html`: only `style` attributes were rewritten.
  const moves: { from: number; shift: number }[] = [];
  let moved = 0;
  for (const { start, end, text } of edits) {
    const from = start + moved + text.length;
    moved += text.length - (end - start);
    moves.push({ from, shift: moved });
  }
  const original = (offset: number): number => {
    let low = 0;
    let high = moves.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((moves[middle] as { from: number }).from <= offset) low = middle + 1;
      else high = middle;
    }
    return offset - (moves[low - 1]?.shift ?? 0);
  };
  const byStart = new Map(records.map((record) => [record.start, record]));
  const found: (KeptImage | KeptStyle)[] = [];
  runImport(
    imported,
    NO_TOKENS,
    // Which node a clone copies is not known here: any clone with a `node` is taken as kept, so
    // the images of its `style` are resolved. An empty `span` Frame sits anywhere.
    { clone: () => ({ ...CLONE_PLACEHOLDER, styles: {}, children: [] }) },
    {
      // Any written `src`, unless resolved: which ones the import keeps depends on everything else.
      keeps: resolved ? isAssetReference : (src) => src !== undefined,
      kept(element) {
        const src = element.attrs.find(({ name }) => name === "src")?.value;
        const location = element.sourceCodeLocation?.attrs?.src;
        if (src === undefined || location === undefined) return;
        const start = original(location.startOffset);
        found.push({
          kind: "img",
          src,
          start,
          end: start + location.endOffset - location.startOffset,
        });
      },
      read(element) {
        const location = element.sourceCodeLocation?.attrs?.style;
        if (location === undefined) return;
        const record = byStart.get(original(location.startOffset));
        if (record !== undefined) record.node = true;
      },
      locations: true,
    },
  );
  for (const { node, all: _all, ...kept } of records) {
    if (node && kept.declarations.length > 0) found.push(kept);
  }
  // Once each: a reopened formatting element is read again from the same source.
  const unique = new Map(found.map((each) => [each.start, each]));
  return [...unique.values()].toSorted((a, b) => a.start - b.start);
}

/**
 * Every `style` attribute of `html` that holds a `url()`, in source order, with the declarations
 * that hold one and, among them, those the style parser accepts (`resolved`), or would accept once
 * their outside images are in the library. The element may not be a node: `findKept` says.
 */
function findStyleRecords(html: string, resolved: boolean, tokens: Tokens): StyleRecord[] {
  const records = new Map<number, StyleRecord>();
  const stack: ParentNode[] = [parseFragment(html, { sourceCodeLocationInfo: true })];
  for (let parent = stack.pop(); parent !== undefined; parent = stack.pop()) {
    // In reverse, so they pop in document order.
    for (let i = parent.childNodes.length - 1; i >= 0; i--) {
      const child = parent.childNodes[i] as ChildNode;
      if ("childNodes" in child) stack.push(child);
    }
    if (!("tagName" in parent)) continue;
    // The attribute the import reads: `style` with no namespace.
    const style = parent.attrs.find(({ name, namespace }) => name === "style" && !namespace);
    const location = parent.sourceCodeLocation?.attrs?.style;
    if (style === undefined || location === undefined || !mayHoldUrl(style.value)) continue;
    const { all, kept } = readImages(style.value, resolved, tokens);
    if (all.length === 0) continue;
    // A formatting element the parser reopens shares the source location of the first one.
    records.set(location.startOffset, {
      kind: "style",
      tag: parent.tagName,
      style: style.value,
      start: location.startOffset,
      end: location.endOffset,
      all,
      declarations: kept,
      node: false,
    });
  }
  // In source order: the parser moves some elements (out of a `table`…), and edits are by offset.
  return [...records.values()].toSorted((a, b) => a.start - b.start);
}

/**
 * The declarations of a `style` text that hold a `url()` (`all`), in order, and among them those the
 * command keeps (`kept`): accepted as written (`resolved`), or once their outside images are in the
 * library, and not refused with another one they depend on (a `clip-path`, #123).
 */
function readImages(
  style: string,
  resolved: boolean,
  tokens: Tokens,
): { all: ImageDeclaration[]; kept: ImageDeclaration[] } {
  const declarations: ImageDeclaration[] = [];
  readDeclarationList(style, {
    declaration({ property, value, important }, at) {
      declarations.push({ property, value, important, at, urls: urlsIn(value, tokens) });
    },
    diagnostic() {},
  });
  const isKept = keptDeclarations(declarations, resolved, tokens);
  const all = declarations.filter(({ urls }) => urls.length > 0);
  return { all, kept: declarations.filter(({ urls }, i) => urls.length > 0 && isKept[i]) };
}

/** Every `url()` of a value that its tokens leave in use. */
function urlsIn(value: string, tokens: Tokens): UrlLocation[] {
  return mayHoldUrl(value) ? locateUrls(value, (name) => Object.hasOwn(tokens.items, name)) : [];
}

/**
 * Whether a write keeps each of its declarations, read together as the command reads them, as
 * written (`resolved`) or once their images are added: a declaration with no diagnostic, or only a
 * warning (`var-fallback-used`, a fallback stored in place of an unknown token).
 */
function keptDeclarations(
  declarations: readonly {
    property: string;
    value: string | null;
    important?: boolean;
    urls: readonly UrlLocation[];
  }[],
  resolved: boolean,
  tokens: Tokens,
): boolean[] {
  const list = declarations.map(({ property, value, important = false, urls }) => {
    if (value === null) return readRemoval(property);
    const edits = resolved
      ? []
      : urls
          .filter(({ url }) => !isAssetReference(url))
          .map(({ start, end }) => ({ start, end, text: `url(${placeholder(0)})` }));
    return readDeclaration({ property, value: applyEdits(value, edits), important }, tokens);
  });
  settleDeclarations(list, tokens);
  return list.map(({ diagnostics }) => !diagnostics.some(isRejection));
}

/**
 * Whether CSS text may hold a `url()`: CSS reads one only where `url(` is written as such (any
 * case; `\75rl(` is a function named by an escape, which no style accepts). Most styles hold none,
 * and are then never parsed again.
 */
function mayHoldUrl(text: string): boolean {
  return /url\(/i.test(text);
}

function placeholder(index: number): string {
  return `asset://${index.toString(16).padStart(64, "0")}`;
}

/**
 * Every image `html` uses that the import would keep if its outside sources were images of the
 * library, in document order, each use listed: asset references included.
 */
export function findImageUses(html: string, tokens: Tokens): ImageUse[] {
  return usesOf(findKept(html, false, tokens));
}

/**
 * The asset references `html` uses that the import keeps as written, in document order, each use
 * listed: what is left once `replaceImageSources` ran, an `img` or a declaration with an image
 * that could not be added left out.
 */
export function findAssetUses(html: string, tokens: Tokens): ImageUse[] {
  return usesOf(findKept(html, true, tokens)).filter(({ source }) => isAssetReference(source));
}

function usesOf(kept: readonly (KeptImage | KeptStyle)[]): ImageUse[] {
  const uses: ImageUse[] = [];
  for (const each of kept) {
    if (each.kind === "img") {
      uses.push({ source: each.src, tag: "img", attribute: "src" });
      continue;
    }
    for (const { property, urls } of each.declarations) {
      for (const { url } of urls) {
        uses.push({ source: url, tag: each.tag, attribute: "style", property });
      }
    }
  }
  return uses;
}

/**
 * The sources to resolve before `html` is imported: the `src` of every `img`, and every `url()` of
 * a background declaration, that the import would keep if that source were an image of the
 * library, each once, in document order, asset references left out. An `img` or a `style` inside a
 * subtree the import drops (a `template`, an invalid nesting…) is not listed: it would never be
 * kept, so it is never fetched.
 */
export function findImageSources(html: string, tokens: Tokens): string[] {
  const sources = new Set<string>();
  for (const { source } of findImageUses(html, tokens)) {
    if (!isAssetReference(source)) sources.add(source);
  }
  return [...sources];
}

/**
 * `html` with each source that `findImageSources` lists, and that `replacements` maps, replaced by
 * the mapped value (an asset reference). An `img` whose source has no replacement stays as
 * written, so the import drops it and says why; so does a background declaration with an outside
 * image that has no replacement, with the declarations that depend on it (#123). Everything else is
 * left exactly as written.
 */
export function replaceImageSources(
  html: string,
  replacements: ReadonlyMap<string, string>,
  tokens: Tokens,
): string {
  const edits: Edit[] = [];
  for (const kept of findKept(html, false, tokens)) {
    if (kept.kind === "img") {
      const replacement = replacements.get(kept.src);
      if (replacement === undefined || isAssetReference(kept.src)) continue;
      edits.push({
        start: kept.start,
        end: kept.end,
        text: `src="${escapeAttribute(replacement)}"`,
      });
      continue;
    }
    const styleEdits: Edit[] = [];
    for (const { at, urls } of kept.declarations) {
      const replaced = replaceUrls(urls, replacements);
      if (replaced === null) continue;
      for (const edit of replaced) {
        styleEdits.push({
          ...edit,
          start: at.valueStart + edit.start,
          end: at.valueStart + edit.end,
        });
      }
    }
    if (styleEdits.length === 0) continue;
    const style = applyEdits(kept.style, styleEdits);
    edits.push({ start: kept.start, end: kept.end, text: `style="${escapeAttribute(style)}"` });
  }
  return applyEdits(html, edits);
}

/**
 * The images of one declaration given to `setStyles`, read on its own, in order, asset references
 * included, when it would be accepted once its outside sources are images of the library; otherwise
 * none: it is refused whatever they hold, so they are never fetched.
 */
export function findDeclarationImages(property: string, value: string, tokens: Tokens): string[] {
  return findListImages([{ property, value }], tokens)[0]?.urls ?? [];
}

/**
 * `findDeclarationImages` for each declaration of a list given to `setStyles`, read together: one
 * refused with another it depends on has none either.
 */
export function findListImages(
  declarations: readonly { property: string; value: string | null }[],
  tokens: Tokens,
): StyleImages[] {
  const located = declarations.map(({ property, value }) => ({
    property,
    value,
    urls: value === null ? [] : urlsIn(value, tokens),
  }));
  const isKept = located.some(({ urls }) => urls.length > 0)
    ? keptDeclarations(located, false, tokens)
    : [];
  return located.map(({ property, urls }, i) => ({
    property,
    urls: isKept[i] === true ? urls.map(({ url }) => url) : [],
  }));
}

/**
 * `value` with each outside `url()` replaced by its mapped asset reference, or `null` when one has
 * no replacement: the command then refuses the declaration as written.
 */
export function replaceDeclarationImages(
  value: string,
  replacements: ReadonlyMap<string, string>,
  tokens: Tokens,
): string | null {
  const edits = replaceUrls(urlsIn(value, tokens), replacements);
  return edits === null ? null : applyEdits(value, edits);
}

/** The images of one declaration of a `style` text: its property, and its `url()`s in order. */
export type StyleImages = { property: string; urls: string[] };

/**
 * `findDeclarationImages` for `style` text given to `setStyles` (or `createArtboard`): each
 * declaration that holds a `url()` and would be accepted once its outside sources are images of the
 * library, in order, with its images, asset references included. It reads the text as the command
 * does (`readDeclarationList`), its declarations together.
 */
export function findStyleImages(style: string, tokens: Tokens): StyleImages[] {
  if (!mayHoldUrl(style)) return [];
  return readImages(style, false, tokens).kept.map(({ property, urls }) => ({
    property,
    urls: urls.map(({ url }) => url),
  }));
}

/**
 * `style` with each outside `url()` of a declaration `findStyleImages` lists replaced by its mapped
 * asset reference. A declaration with an outside image that has no replacement is left as written,
 * for the command to refuse with those that depend on it (#123), and listed in `dropped`: the caller
 * reports why, once. Everything else is left exactly as written.
 */
export function replaceStyleImages(
  style: string,
  replacements: ReadonlyMap<string, string>,
  tokens: Tokens,
): { style: string; dropped: StyleImages[] } {
  if (!mayHoldUrl(style)) return { style, dropped: [] };
  const edits: Edit[] = [];
  const dropped: StyleImages[] = [];
  for (const { at, urls, property } of readImages(style, false, tokens).kept) {
    const replaced = replaceUrls(urls, replacements);
    if (replaced === null) {
      dropped.push({ property, urls: urls.map(({ url }) => url) });
      continue;
    }
    for (const edit of replaced) {
      edits.push({ ...edit, start: at.valueStart + edit.start, end: at.valueStart + edit.end });
    }
  }
  return { style: applyEdits(style, edits), dropped };
}

/** The edits that write each outside `url()` as its replacement, or `null` if one has none. */
function replaceUrls(
  urls: readonly UrlLocation[],
  replacements: ReadonlyMap<string, string>,
): Edit[] | null {
  const edits: Edit[] = [];
  for (const { url, start, end } of urls) {
    if (isAssetReference(url)) continue;
    const replacement = replacements.get(url);
    if (replacement === undefined) return null;
    edits.push({ start, end, text: `url(${replacement})` });
  }
  return edits;
}

/** A piece of text to write in place of `start`…`end`. */
type Edit = { start: number; end: number; text: string };

/** `text` with `edits` applied: they do not overlap, in any order. */
function applyEdits(text: string, edits: readonly Edit[]): string {
  let result = "";
  let from = 0;
  for (const { start, end, text: replacement } of edits.toSorted((a, b) => a.start - b.start)) {
    result += text.slice(from, start) + replacement;
    from = end;
  }
  return result + text.slice(from);
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}
