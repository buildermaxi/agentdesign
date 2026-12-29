import { stylesCompactor } from "./css-compact.ts";
import { serializeInlineStyle, type Styles, resolveStyleValue } from "./css-styles.ts";
import type { Document, Node, NodeId, ParentId, SvgNode, TextNode } from "./document.ts";
import { unreadNodes } from "./read-tree.ts";
import { textSegments } from "./rich-text.ts";
import { splitSvg } from "./svg.ts";
import { tokensInMode } from "./tokens.ts";
import { childrenIndex } from "./tree.ts";

export type ExportHtmlOptions = {
  /**
   * `var` (default): `var(--name)` values are written as is. `resolved`: each is replaced with the
   * token's value.
   */
  tokens?: "var" | "resolved";
  /**
   * The token mode the values are taken in (the first mode by default): with `resolved`, the
   * values written; in a render page with `var`, the values the root carries.
   */
  mode?: string;
};

export type ExportHtmlResult =
  | { ok: true; html: string }
  | {
      ok: false;
      reason: "unknown-node" | "unknown-mode";
      message: string;
      unknownIds?: string[];
    };

/**
 * The HTML of node `nodeId` and its subtree, which `importHtml` reads back identically: one element
 * per node with its tag, attributes `data-od-type`, `data-od-name`, `data-od-hidden="true"`,
 * `data-od-locked="true"`, an Image's `src` and `alt=""`, an Svg's root attributes from its markup,
 * and `style` in that order (flags and `style` only when set), a Frame's children in `sortKey`
 * order, a Text node's text or an Svg's markup content as content. An Image is an `img` with no
 * closing tag. Styles are written short where a shorthand says the same (`stylesCompactor`). The
 * stored markup is written as is: its IDs are not scoped. No whitespace is added between
 * elements: in an inline context, it would change the rendering. Never throws on an unknown node.
 */
export function exportHtml(
  doc: Document,
  nodeId: NodeId,
  options: ExportHtmlOptions = {},
): ExportHtmlResult {
  const missing = unreadNodes(doc, [{ id: nodeId }]);
  if (missing !== undefined) return missing;
  if (options.mode !== undefined) {
    const shown = documentInMode(doc, options.mode);
    if (shown === undefined) return unknownMode(doc, options.mode);
    doc = shown;
  }
  const resolve = options.tokens === "resolved";
  const compact = stylesCompactor(doc.tokens);
  // Tokens resolved or not, then shorthands where they fit.
  const written = (styles: Styles) => compact(resolve ? resolveStyles(doc, styles) : styles);
  const html = writeSubtree(doc, nodeId, {
    openTag: (_, node, markupAttributes) => openTag(node, written(node.styles), markupAttributes),
    svg: (_, node) => splitSvg(node.markup),
    rangeStyles: written,
  });
  return { ok: true, html };
}

/**
 * The content of a Text node: its text escaped, each line break a `<br>`, each range a `<span>`
 * with its styles and no `data-od-*` attribute, which `importHtml` reads back as the same range.
 */
export function textContent(node: TextNode, writer: Pick<ElementWriter, "rangeStyles">): string {
  if (node.ranges === undefined) return line(node.text);
  const out: string[] = [];
  for (const { start, end, styles } of textSegments({ text: node.text, ranges: node.ranges })) {
    const content = line(node.text.slice(start, end));
    if (Object.keys(styles).length === 0) {
      out.push(content);
      continue;
    }
    const style = serializeInlineStyle(writer.rangeStyles?.(styles) ?? styles);
    out.push(`<span style="${escapeAttribute(style)}">`, content, "</span>");
  }
  return out.join("");
}

/** Text escaped, each line break a `<br>`. */
function line(text: string): string {
  return escapeText(text).replaceAll("\n", "<br>");
}

/** How `writeSubtree` writes each node's element. */
export type ElementWriter = {
  /** The start tag of node `id`; `markupAttributes` are an Svg's root attributes, else empty. */
  openTag(id: NodeId, node: Node, markupAttributes: string): string;
  /** An Svg's root attributes (with their leading space) and content. */
  svg(id: NodeId, node: SvgNode): { attributes: string; content: string };
  /** The styles written for a range of a Text node (its tokens resolved, or not). */
  rangeStyles?(styles: Styles): Styles;
};

/**
 * The HTML of node `nodeId` and its subtree, which must exist: one element per node, start tags
 * from `writer`, a Frame's children in `sortKey` order, a Text node's text or an Svg's content as
 * content, an Image with no end tag, and no whitespace between elements.
 */
export function writeSubtree(
  doc: Document,
  nodeId: NodeId,
  writer: ElementWriter,
  children: ReadonlyMap<ParentId, readonly NodeId[]> = childrenIndex(doc),
): string {
  const out: string[] = [];
  // Iterative, so a deep tree cannot overflow the call stack. An object entry is a closing tag.
  const stack: (NodeId | { close: string })[] = [nodeId];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    if (typeof entry !== "string") {
      out.push(entry.close);
      continue;
    }
    const node = doc.nodes[entry] as Node;
    if (node.type === "Svg") {
      const { attributes, content } = writer.svg(entry, node);
      out.push(writer.openTag(entry, node, attributes), content, "</svg>");
      continue;
    }
    out.push(writer.openTag(entry, node, ""));
    if (node.type === "Image") continue;
    const close = `</${node.tag}>`;
    if (node.type === "Text") {
      out.push(textContent(node, writer), close);
      continue;
    }
    stack.push({ close });
    const own = children.get(entry) ?? [];
    for (let i = own.length - 1; i >= 0; i--) stack.push(own[i] as NodeId);
  }
  return out.join("");
}

/** `styles` as written; `markupAttributes`: an Svg's root attributes, as its markup writes them. */
function openTag(node: Node, styles: Styles, markupAttributes: string): string {
  let tag = `<${node.tag} data-od-type="${node.type}"`;
  // Only a name that was given: a derived one comes back by itself.
  if (node.name !== undefined) tag += ` data-od-name="${escapeAttribute(node.name)}"`;
  if (node.hidden) tag += ' data-od-hidden="true"';
  if (node.locked) tag += ' data-od-locked="true"';
  if (node.type === "Image") tag += ` src="${escapeAttribute(node.src)}" alt=""`;
  tag += markupAttributes;
  const style = serializeInlineStyle(styles);
  if (style !== "") tag += ` style="${escapeAttribute(style)}"`;
  return `${tag}>`;
}

/**
 * `doc` as it shows in token mode `mode`: a copy that shares everything but `tokens`, whose `modes`
 * put `mode` first, so every reader of the first mode reads `mode`. `undefined` when there is no
 * such mode.
 */
export function documentInMode(doc: Document, mode: string): Document | undefined {
  if (!doc.tokens.modes.includes(mode)) return undefined;
  const tokens = tokensInMode(doc.tokens, mode);
  return tokens === doc.tokens ? doc : { ...doc, tokens };
}

export function unknownMode(
  doc: Document,
  mode: string,
): { ok: false; reason: "unknown-mode"; message: string } {
  const modes = doc.tokens.modes.map((each) => `\`${each}\``).join(", ");
  return {
    ok: false,
    reason: "unknown-mode",
    message: `There is no mode \`${mode}\`: the modes are ${modes}.`,
  };
}

/** `styles` with each `var(--name)` replaced with the token's value in the first mode. */
export function resolveStyles(doc: Document, styles: Styles): Styles {
  const resolved: Styles = {};
  for (const [property, value] of Object.entries(styles)) {
    resolved[property] = resolveStyleValue(property, value, doc.tokens) ?? value;
  }
  return resolved;
}

export function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}
