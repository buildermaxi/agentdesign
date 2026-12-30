import { type CopiedLayers, readCopiedLayers } from "@opendesign/core";

/**
 * What a paste on the canvas brings (#171), read from the clipboard's data. Pure: nothing is
 * inserted or sanitized here, the import does that.
 */
export type Pasted =
  /** Layers copied from a design (#118). */
  | { kind: "layers"; layers: CopiedLayers }
  /** The same, damaged or of another version. */
  | { kind: "unreadable-layers" }
  | { kind: "images"; files: File[] }
  /** HTML or SVG markup, without what the clipboard wraps it in. */
  | { kind: "markup"; html: string }
  | { kind: "nothing" };

/**
 * - Layers come before all: their text beside them is for other programs.
 * - Plain text that is markup comes first: a code editor also gives that code as colored HTML, and
 *   the code is what was copied.
 * - Then an image: a browser's "Copy image" gives it with an `<img>` of its address.
 * - Then HTML with more than an image in it: a spreadsheet also gives a picture of its cells.
 */
export function readPasted(data: DataTransfer): Pasted {
  const html = data.getData("text/html");
  const layers = readCopiedLayers(html);
  if (layers === "unreadable") return { kind: "unreadable-layers" };
  if (layers !== "none") return { kind: "layers", layers };
  const text = data.getData("text/plain");
  if (isMarkup(text)) return { kind: "markup", html: markupOf(text) };
  const files = Array.from(data.files);
  if (files.length > 0 && !holdsText(html)) return { kind: "images", files };
  const markup = markupOf(html);
  return markup.trim() === "" ? { kind: "nothing" } : { kind: "markup", html: markup };
}

/**
 * Whether `text` is HTML or SVG source: it starts with a tag, ends with one, and closes one or has
 * one that never closes (`<img>`).
 */
export function isMarkup(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^<(?:\?xml\s|!doctype\s|!--|[a-z][a-z0-9-]*[\s/>])/i.test(trimmed) &&
    trimmed.endsWith(">") &&
    /<\/[a-z]|\/>|<(?:img|input|br|hr)[\s>]/i.test(trimmed)
  );
}

/**
 * The markup to import from `html`: what is between the clipboard's fragment comments if it has
 * them, else without the page around it (`<html>`, the `<head>` but its style sheets, `<meta>`).
 * What is left out here is the clipboard's or the page's wrapping, never a loss to report: a style
 * sheet and a `<body>` with attributes stay, for the import to say that it drops them.
 */
export function markupOf(html: string): string {
  const start = html.indexOf(FRAGMENT_START);
  const end = html.lastIndexOf(FRAGMENT_END);
  const fragment =
    start === -1
      ? html
      : html.slice(start + FRAGMENT_START.length, end > start ? end : html.length);
  return cut(withoutHead(fragment), WRAPPING, () => TAG_END).rest.replaceAll(FRAGMENT_END, "");
}

const FRAGMENT_START = "<!--StartFragment-->";
const FRAGMENT_END = "<!--EndFragment-->";
/** What starts a tag of the page: a `<body>` with attributes is not one. */
const WRAPPING = /<(?:(?:meta|\/?html)(?=[\s>])|\/?body(?=\s*>))/gi;

const TAG_END = />/g;
const COMMENT_END = /--!?>/g;
const STYLE_END = /<\/style>/gi;

/** `html` with the style sheets of its `<head>` in its place. */
function withoutHead(html: string): string {
  const start = html.search(/<head[\s>]/i);
  const inside = start === -1 ? 0 : html.indexOf(">", start) + 1;
  if (inside === 0) return html;
  const head = html.slice(inside);
  const end = /<\/head>/i.exec(head);
  if (end === null) return html;
  const { parts } = cut(head.slice(0, end.index), /<style/gi, () => STYLE_END);
  return html.slice(0, start) + parts.join("") + head.slice(end.index + end[0].length);
}

/** Where each element that shows no text ends, by how it starts. */
const UNSHOWN: Readonly<Record<string, RegExp>> = {
  "<style": STYLE_END,
  "<script": /<\/script>/gi,
  "<title": /<\/title>/gi,
};

/** Whether `html` shows any text, tags and comments aside. */
function holdsText(html: string): boolean {
  const shown = cut(html, /<!--/g, () => COMMENT_END).rest;
  const text = cut(shown, /<(?:style|script|title)\b/gi, (open) => UNSHOWN[open] as RegExp).rest;
  return cut(text, /</g, () => TAG_END).rest.replaceAll(/&nbsp;|\s/g, "") !== "";
}

/**
 * `text` cut at each of its parts that go from a match of `open` to the first `closeOf` it, given in
 * lower case, as `/open[^]*?close/g` finds them. A close that is not there is looked for once, where that
 * expression looks for it again from each `open`: the time of a long text would grow as its square.
 */
function cut(text: string, open: RegExp, closeOf: (open: string) => RegExp) {
  const parts: string[] = [];
  const missing = new Set<RegExp>();
  let rest = "";
  let end = 0;
  for (const { 0: opened, index } of text.matchAll(open)) {
    const close = closeOf(opened.toLowerCase());
    if (index < end || missing.has(close)) continue;
    close.lastIndex = index + opened.length;
    if (close.test(text)) {
      rest += text.slice(end, index);
      end = close.lastIndex;
      parts.push(text.slice(index, end));
    } else missing.add(close);
  }
  return { parts, rest: rest + text.slice(end) };
}
