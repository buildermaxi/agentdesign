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
  return fragment
    .replace(/<head(?:\s[^>]*)?>([\s\S]*?)<\/head>/i, (_, head: string) =>
      (head.match(/<style[\s\S]*?<\/style>/gi) ?? []).join(""),
    )
    .replaceAll(/<meta(?:\s[^>]*)?>|<\/?html(?:\s[^>]*)?>|<body\s*>|<\/body\s*>/gi, "")
    .replaceAll(FRAGMENT_END, "");
}

const FRAGMENT_START = "<!--StartFragment-->";
const FRAGMENT_END = "<!--EndFragment-->";

/** Whether `html` shows any text, tags and comments aside. */
function holdsText(html: string): boolean {
  const text = html
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .replaceAll(/<(style|script|title)\b[\s\S]*?<\/\1>/gi, "")
    .replaceAll(/<[^>]*>/g, "")
    .replaceAll(/&nbsp;|\s/g, "");
  return text !== "";
}
