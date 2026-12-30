import { type DefaultTreeAdapterTypes, html as parse5Html, parseFragment } from "parse5";
import { asciiLowercase, parseCssValue, readDeclarationList } from "./css-parse.ts";
import { matchesGrammar } from "./css-values.ts";
import { fontFamilyList } from "./fonts.ts";

/**
 * Sanitized inline SVG, the content of an Svg node. The sanitizer keeps an allowlist of elements
 * and attributes and reports every removal; its output, the markup, is canonical: the same icon
 * always serializes the same way, and sanitizing it again changes nothing. Pure, on `parse5`.
 */

type Element = DefaultTreeAdapterTypes.Element;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

/** The namespace of SVG elements, which the scene builds them in. */
export const SVG_NAMESPACE = parse5Html.NS.SVG;
const XMLNS_NAMESPACE = parse5Html.NS.XMLNS;
const XLINK_NAMESPACE = parse5Html.NS.XLINK;
/** The namespace of `xml:space`, which the scene sets it in: elsewhere Chrome does not read it. */
export const XML_NAMESPACE = parse5Html.NS.XML;
/** The attribute that keeps the white space of a `text` or a `tspan`, as the tree names it. */
export const XML_SPACE = "xml:space";

export type SvgDiagnosticReason =
  /** An element outside the allowlist (`script`, `foreignObject`, `image`, `a`, `animate`…), dropped with its content. */
  | "unsupported-element"
  /**
   * An attribute outside the allowlist (`on*`, `style` on the root, `class`…), dropped; or a
   * declaration of a `style` inside the svg that is no presentation attribute, or that cannot be read.
   */
  | "unsupported-attribute"
  /**
   * An attribute dropped for its value: an `href` that is not a same-document `#fragment`, a
   * `url()` that is not `url(#id)`, a quoted string outside one (`image-set()` and `src()` fetch
   * one with no `url(`), a CSS comment, or a backslash, which could hide a `url()` in a CSS escape.
   */
  | "unsupported-reference"
  /**
   * An attribute dropped for a token (`var()`) in its value. Tokens live in the node's styles,
   * where every token command sees them: the icon is drawn with `currentColor` and the node's
   * `color` style names the token (#113).
   */
  | "unsupported-token"
  /** Text outside a `title`, a `text` or a `tspan`, dropped: SVG renders none of it. */
  | "unsupported-text";

/** Something the sanitizer did not keep as written, and why. */
export type SvgDiagnostic = {
  reason: SvgDiagnosticReason;
  message: string;
  /** The element concerned, as the parser names it (`linearGradient`), or `#text`. */
  tag: string;
  attribute?: string;
  /** The attribute's value; for a declaration of a `style`, the declaration (`fill: red`). */
  value?: string;
};

/**
 * An element of sanitized SVG: its attributes sorted by name, and what it holds in order, its
 * elements and its text. Only a `title`, a `text` and a `tspan` hold text; no string is empty, and
 * no two follow each other.
 */
export type SvgElement = {
  name: string;
  attributes: [string, string][];
  children: SvgContent[];
};
export type SvgContent = SvgElement | string;

export type SanitizedSvg = {
  /** The root `<svg>`, sanitized. */
  tree: SvgElement;
  /** `tree` serialized: the canonical markup. */
  markup: string;
  diagnostics: SvgDiagnostic[];
};

/**
 * Elements kept, in SVG's case (`svgName`). Anything else is dropped with its content. Of the
 * filter primitives, those that load nothing: not `feImage`, which can load a URL.
 */
export const SVG_ELEMENTS: ReadonlySet<string> = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "use",
  "symbol",
  "pattern",
  "title",
  "text",
  "tspan",
  // Filters.
  "filter",
  "feBlend",
  "feColorMatrix",
  "feComponentTransfer",
  "feFuncA",
  "feFuncR",
  "feFuncG",
  "feFuncB",
  "feComposite",
  "feFlood",
  "feGaussianBlur",
  "feMerge",
  "feMergeNode",
  "feMorphology",
  "feOffset",
  "feDropShadow",
]);

/**
 * SVG names `parse5` leaves in lowercase: its table of the HTML standard predates them, while
 * Chrome's parser gives every SVG element its case (`<feDropShadow>` is an `SVGFEDropShadowElement`).
 */
const SVG_CASE: Readonly<Record<string, string>> = { fedropshadow: "feDropShadow" };

/** An element's name in SVG's case, as Chrome's HTML parser gives it. */
function svgName(element: Element): string {
  return SVG_CASE[element.tagName] ?? element.tagName;
}

/**
 * The elements whose text is drawn. A `tspan` is kept only inside one of them: Chrome draws it
 * nowhere else.
 */
const TEXT_ELEMENTS: ReadonlySet<string> = new Set(["text", "tspan"]);

/** What styles a text, as attributes and in a `style`. Kept on any element: a `text` inherits them. */
const TEXT_PROPERTIES = [
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "letter-spacing",
  "text-anchor",
  "dominant-baseline",
] as const;

/** Attributes kept, on any element kept: geometry, paint, stroke, text, gradients, clips, masks, IDs. */
const ATTRIBUTES: ReadonlySet<string> = new Set([
  // Geometry.
  "x",
  "y",
  "width",
  "height",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x1",
  "y1",
  "x2",
  "y2",
  "d",
  "points",
  "pathLength",
  "viewBox",
  "preserveAspectRatio",
  "transform",
  // Paint and stroke.
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "clip-rule",
  "clip-path",
  "mask",
  ...TEXT_PROPERTIES,
  // Gradients, clips and masks.
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "offset",
  "stop-color",
  "stop-opacity",
  "fx",
  "fy",
  "fr",
  "clipPathUnits",
  "maskUnits",
  "maskContentUnits",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  // Filters and their primitives.
  "filter",
  "filterUnits",
  "primitiveUnits",
  "color-interpolation-filters",
  "in",
  "in2",
  "result",
  "mode",
  "type",
  "values",
  "operator",
  "k1",
  "k2",
  "k3",
  "k4",
  "radius",
  "dx",
  "dy",
  "stdDeviation",
  "edgeMode",
  "flood-color",
  "flood-opacity",
  "tableValues",
  "slope",
  "intercept",
  "amplitude",
  "exponent",
  // References.
  "id",
  "href",
]);

/**
 * The properties a `style` inside the svg may set, each turned into the presentation attribute of
 * the same name: those whose CSS value is written as the attribute's. Not the geometry properties
 * (`d: path("…")`, `x: 1px`) nor `transform` (`rotate(45deg)`), whose attributes read other values.
 */
const STYLE_PROPERTIES: ReadonlySet<string> = new Set([
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "clip-rule",
  "clip-path",
  "mask",
  "stop-color",
  "stop-opacity",
  "flood-color",
  "flood-opacity",
  "color-interpolation-filters",
  "filter",
  ...TEXT_PROPERTIES,
]);

/**
 * What the `style` of the root holds that no style of a node does: kept in the markup, where the
 * texts inherit it. The rest of that `style` is the node's.
 */
export const SVG_ROOT_STYLES: ReadonlySet<string> = new Set(["text-anchor", "dominant-baseline"]);

/**
 * What the values of `white-space` do to the text of a `text` or a `tspan`, as `xml:space`: Chrome
 * draws both alike, and reads no `white-space` attribute. The text never wraps. `pre-wrap` and
 * `break-spaces` have no equal: Chrome draws no text that is only white space under them, so what is
 * kept leaves it out.
 */
const XML_SPACE_OF: ReadonlyMap<string, "preserve" | "default" | "pre-wrap"> = new Map([
  ["pre", "preserve"],
  ["pre-wrap", "pre-wrap"],
  ["break-spaces", "pre-wrap"],
  ["normal", "default"],
  ["nowrap", "default"],
  ["pre-line", "default"],
]);

/** Namespace declarations HTML ignores: dropped with no diagnostic when they have these values. */
const NAMESPACE_DECLARATIONS: Readonly<Record<string, string>> = {
  xmlns: SVG_NAMESPACE,
  xlink: XLINK_NAMESPACE,
};

/** A same-document reference: `#` then the ID. */
const FRAGMENT = /^#\S+$/;
/** A `var(`, CSS being case-insensitive: a token reference. */
const VAR_FUNCTION = /var\(/i;
/** A `url(`, CSS being case-insensitive. */
const URL_FUNCTION = /url\(/i;
/** A quoted string: `image-set()` and `src()` fetch one with no `url(`. */
const QUOTE = /["']/;
/** A `url()` that points into the same document, quoted or not. */
const LOCAL_URL = /url\(\s*(?:"#[^"]+"|'#[^']+'|#[^\s"'()]+)\s*\)/gi;
/** What precedes the ID in a local `url()`, so it can be prefixed. */
const LOCAL_URL_START = /(url\(\s*["']?#)/gi;
const WHITESPACE_ONLY = /^[ \t\n\r\f]*$/;

/**
 * Sanitizes a parsed `<svg>` element, in the SVG namespace. `readByCaller` names the attributes of
 * the root that the caller reads itself (an import reads `style` and `data-od-*` into the node):
 * they are left out of the markup with no diagnostic. Never throws.
 */
export function sanitizeSvgElement(
  root: Element,
  readByCaller: (name: string) => boolean = () => false,
): SanitizedSvg {
  const diagnostics: SvgDiagnostic[] = [];
  const tree = keptElement(root, true, readByCaller, diagnostics);
  // Iterative, so deeply nested markup cannot overflow the call stack. Items pop in document
  // order, so the diagnostics are in document order too. `wraps`: under a `pre-wrap` (`XML_SPACE_OF`).
  const stack: [child: ChildNode, parent: SvgElement, wraps: boolean][] = [];
  const pushChildren = (source: Element, out: SvgElement, wraps: boolean) => {
    if (out.name === "title") {
      addText(out, titleText(source, diagnostics));
      return;
    }
    for (let i = source.childNodes.length - 1; i >= 0; i--) {
      stack.push([source.childNodes[i] as ChildNode, out, wraps]);
    }
  };
  pushChildren(root, tree, false);
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [child, parent, wraps] = item;
    if (child.nodeName === "#comment") continue;
    if (child.nodeName === "#text") {
      const { value } = child as DefaultTreeAdapterTypes.TextNode;
      if (!TEXT_ELEMENTS.has(parent.name)) reportText(value, diagnostics);
      // As written, its white space too: what Chrome makes of it depends on what is around.
      else if (!wraps || !WHITESPACE_ONLY.test(value)) addText(parent, value);
      continue;
    }
    if (!("tagName" in child)) continue;
    if (!isKeptElement(child) || (child.tagName === "tspan" && !TEXT_ELEMENTS.has(parent.name))) {
      reportElement(child, diagnostics);
      continue;
    }
    const kept = keptElement(child, false, readByCaller, diagnostics);
    parent.children.push(kept);
    const space = kept.attributes.find((attribute) => attribute[0] === XML_SPACE);
    const inWrap = space === undefined ? wraps : space[1] === "pre-wrap";
    // Without the text it does not draw, it is a text that keeps its white space.
    if (space !== undefined && inWrap) space[1] = "preserve";
    pushChildren(child, kept, inWrap);
  }
  return { tree, markup: serializeSvg(tree), diagnostics };
}

export type SanitizeSvgMarkupResult =
  | ({ ok: true } & SanitizedSvg)
  | { ok: false; reason: "no-svg"; message: string };

/**
 * Sanitizes markup that holds one `<svg>` element. Whitespace and comments around it are ignored;
 * anything else outside it, a second `<svg>` included, is dropped with a diagnostic. The root's
 * `style` and `data-od-*` attributes are dropped too: they belong to the node, not to its markup.
 * Fails only when there is no `<svg>` element at the top level. Never throws.
 */
export function sanitizeSvgMarkup(markup: string): SanitizeSvgMarkupResult {
  const diagnostics: SvgDiagnostic[] = [];
  let sanitized: SanitizedSvg | undefined;
  for (const child of parseFragment(markup).childNodes) {
    if (child.nodeName === "#comment") continue;
    if (child.nodeName === "#text") {
      reportText((child as DefaultTreeAdapterTypes.TextNode).value, diagnostics);
      continue;
    }
    if (!("tagName" in child)) continue;
    if (sanitized !== undefined || !isSvgRoot(child)) {
      diagnostics.push({
        reason: "unsupported-element",
        tag: child.tagName,
        message:
          sanitized !== undefined && isSvgRoot(child)
            ? "Only one `<svg>` element is kept: dropped with its content."
            : `\`<${child.tagName}>\` is outside the \`<svg>\` element: dropped with its content.`,
      });
      continue;
    }
    sanitized = sanitizeSvgElement(child);
    // One by one: spreading a million arguments overflows the call stack.
    for (const diagnostic of sanitized.diagnostics) diagnostics.push(diagnostic);
  }
  if (sanitized === undefined) {
    return { ok: false, reason: "no-svg", message: "The markup holds no `<svg>` element." };
  }
  return { ok: true, tree: sanitized.tree, markup: sanitized.markup, diagnostics };
}

/**
 * Markup with each CSS attribute value (any but `id` and `href`) passed through `rewrite`, then
 * sanitized: what the rewrite leaves unacceptable is dropped. `rewrite` also gets the value with
 * each local `url()` masked (as many `_`, so indices match): what it reads there is an ID, never
 * CSS, whatever parentheses or `var(` it holds. For migrations, which read markup
 * an older sanitizer kept. `undefined` when the markup holds no `<svg>` element, or when this
 * sanitizer would drop anything from it but tokens: such markup is not one an older sanitizer
 * kept, and is left for validation to refuse.
 */
export function rewriteSvgValues(
  markup: string,
  rewrite: (value: string, masked: string) => string,
): string | undefined {
  const before = sanitizeSvgMarkup(markup);
  if (!before.ok || before.diagnostics.some(({ reason }) => reason !== "unsupported-token")) {
    return undefined;
  }
  const fragment = parseFragment(markup);
  const stack: ChildNode[] = [...fragment.childNodes];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!("tagName" in node)) continue;
    for (const attr of node.attrs) {
      if (!attr.namespace && attr.name !== "id" && attr.name !== "href") {
        attr.value = rewrite(attr.value, maskLocalUrls(attr.value));
      }
    }
    for (const child of node.childNodes) stack.push(child);
  }
  const root = fragment.childNodes.find(
    (child): child is Element => "tagName" in child && isSvgRoot(child),
  );
  return root === undefined ? undefined : sanitizeSvgElement(root).markup;
}

function maskLocalUrls(value: string): string {
  return value.replaceAll(LOCAL_URL, (match) => "_".repeat(match.length));
}

/** True for markup the sanitizer gives back unchanged, with no diagnostic: an Svg node's `markup`. */
export function isCanonicalSvg(markup: unknown): markup is string {
  if (typeof markup !== "string") return false;
  const sanitized = sanitizeSvgMarkup(markup);
  return sanitized.ok && sanitized.diagnostics.length === 0 && sanitized.markup === markup;
}

/** The tree of canonical markup (`isCanonicalSvg`), or `undefined` for any other string. */
export function parseSvg(markup: string): SvgElement | undefined {
  const sanitized = sanitizeSvgMarkup(markup);
  if (!sanitized.ok || sanitized.diagnostics.length > 0 || sanitized.markup !== markup) {
    return undefined;
  }
  return sanitized.tree;
}

/** True for an `<svg>` element in the SVG namespace: the root of an Svg node. */
export function isSvgRoot(element: Element): boolean {
  return element.namespaceURI === SVG_NAMESPACE && element.tagName === "svg";
}

/**
 * The canonical serialization: attributes sorted by name, double-quoted, with `&`, `"`, `<`, `>`
 * and a carriage return (`&#13;`) escaped; an end tag for every element; no whitespace between
 * elements but a `text`'s own; the text with `&`, `<`, `>` and a carriage return escaped. Since
 * `<` and `>` are always escaped, in a value too, each one is a tag's (`splitSvg`, `svgTitle` and
 * `svgFontFamilies` rely on it).
 */
export function serializeSvg(tree: SvgElement): string {
  const out: string[] = [];
  // Iterative, so a deep tree cannot overflow the call stack. A string entry is written as it is.
  const stack: (SvgElement | string)[] = [tree];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    if (typeof entry === "string") {
      out.push(entry);
      continue;
    }
    out.push(`<${entry.name}`);
    for (const [name, value] of entry.attributes) out.push(` ${name}="${escapeAttribute(value)}"`);
    out.push(">");
    stack.push(`</${entry.name}>`);
    for (let i = entry.children.length - 1; i >= 0; i--) {
      const child = entry.children[i] as SvgContent;
      stack.push(typeof child === "string" ? escapeText(child) : child);
    }
  }
  return out.join("");
}

/**
 * Canonical markup cut in two: the root's attributes as written in its start tag (with their
 * leading space, empty when it has none), and what sits between its start and end tags. The HTML
 * export writes the root's own attributes between them.
 */
export function splitSvg(markup: string): { attributes: string; content: string } {
  const end = markup.indexOf(">");
  return {
    attributes: markup.slice("<svg".length, end),
    content: markup.slice(end + 1, -"</svg>".length),
  };
}

/**
 * The text of the `<title>` of canonical markup: the root's own, not one that names a part inside
 * (`<g><title>`). Reads the tags rather than parsing, since canonical markup closes each element
 * and escapes every `<` and `>` that is not a tag's.
 */
export function svgTitle(markup: string): string | undefined {
  if (!markup.includes("<title")) return undefined;
  let depth = 0;
  // A name ends at a space or at the tag's end, so no text is read twice, closed or not.
  for (const tag of markup.matchAll(/<(\/?)([^\s<>]+)(?:\s[^<>]*)?>/g)) {
    if (tag[1] === "/") {
      depth--;
      continue;
    }
    if (depth === 1 && tag[2] === "title") {
      const start = tag.index + tag[0].length;
      return unescapeText(markup.slice(start, markup.indexOf("<", start)));
    }
    depth++;
  }
  return undefined;
}

/**
 * The `font-family` values canonical markup holds, each once: those its text may be drawn with, as
 * the styles of a node are. A CSS-wide keyword names no family and is left out. Reads the tags, as
 * `svgTitle`: a text may read `font-family="…"`, and is no tag.
 */
export function svgFontFamilies(markup: string): string[] {
  // A `<` is a tag's: with no text, none is drawn in the family a path or a group kept.
  if (!markup.includes("<text") || !markup.includes(FONT_FAMILY_START)) return [];
  const values = new Set<string>();
  for (const [tag] of markup.matchAll(/<[^<>]*>/g)) {
    // A `"` is escaped in a value: this is the attribute, never a part of another's.
    const at = tag.indexOf(FONT_FAMILY_START);
    if (at === -1) continue;
    const start = at + FONT_FAMILY_START.length;
    const value = unescapeText(tag.slice(start, tag.indexOf('"', start)));
    if (!CSS_WIDE_KEYWORD.test(value)) values.add(value);
  }
  return [...values];
}
const FONT_FAMILY_START = ' font-family="';
const CSS_WIDE_KEYWORD = /^\s*(?:inherit|initial|unset|revert|revert-layer)\s*$/i;

/**
 * A copy of `tree` whose IDs, and the references to them (`href="#id"`, `url(#id)`), start with
 * `prefix`. IDs are global to an HTML page: two icons defining the same ID, or a hidden copy of an
 * icon, would otherwise paint each other. Each rendered instance gets its own prefix, so a
 * reference only ever reaches its own icon; one to an ID the icon lacks reaches nothing.
 */
export function scopeSvgIds(tree: SvgElement, prefix: string): SvgElement {
  const copy = (element: SvgElement): SvgElement => ({
    name: element.name,
    attributes: element.attributes.map(([name, value]): [string, string] => {
      if (name === "id") return [name, `${prefix}${value}`];
      if (name === "href") return [name, `#${prefix}${value.slice(1)}`];
      // A function, so a `$` in the prefix is written as is, not read as a pattern.
      return [name, value.replaceAll(LOCAL_URL_START, (start) => `${start}${prefix}`)];
    }),
    children: [],
  });
  // Iterative, so a deep tree cannot overflow the call stack.
  const root = copy(tree);
  const stack: [SvgElement, SvgElement][] = [[tree, root]];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [source, target] = item;
    for (const child of source.children) {
      if (typeof child === "string") {
        target.children.push(child);
        continue;
      }
      const childCopy = copy(child);
      target.children.push(childCopy);
      stack.push([child, childCopy]);
    }
  }
  return root;
}

/** The ID in a local `url()`, quoted or not. */
const LOCAL_URL_ID = /url\(\s*(?:"#([^"]+)"|'#([^']+)'|#([^\s"'()]+))\s*\)/gi;

/** The IDs `tree` gives its elements, and those its `href`s and `url()`s refer to. */
export function svgIds(tree: SvgElement): { defined: Set<string>; used: Set<string> } {
  const defined = new Set<string>();
  const used = new Set<string>();
  const stack = [tree];
  for (let element = stack.pop(); element !== undefined; element = stack.pop()) {
    for (const [name, value] of element.attributes) {
      if (name === "id") defined.add(value);
      else if (name === "href") used.add(value.slice(1));
      else {
        for (const [, double, single, bare] of value.matchAll(LOCAL_URL_ID)) {
          used.add((double ?? single ?? bare) as string);
        }
      }
    }
    for (const child of element.children) if (typeof child !== "string") stack.push(child);
  }
  return { defined, used };
}

function isKeptElement(element: Element): boolean {
  return element.namespaceURI === SVG_NAMESPACE && SVG_ELEMENTS.has(svgName(element));
}

/** An element kept, with its attributes sanitized and sorted, and no children yet. */
function keptElement(
  element: Element,
  isRoot: boolean,
  readByCaller: (name: string) => boolean,
  diagnostics: SvgDiagnostic[],
): SvgElement {
  const tag = svgName(element);
  const kept = new Map<string, string>();
  // A `style` inside the svg: its declarations win over the attributes, wherever it is written.
  let fromStyle: [string, string][] = [];
  let xlinkHref: string | undefined;
  const hasHref = element.attrs.some((attr) => !attr.namespace && attr.name === "href");
  for (const attr of element.attrs) {
    const written = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
    const drop = (reason: SvgDiagnosticReason, message: string) => {
      diagnostics.push({ reason, message, tag, attribute: written, value: attr.value });
    };
    if (attr.namespace === XMLNS_NAMESPACE) {
      if (NAMESPACE_DECLARATIONS[attr.name] !== attr.value) {
        drop("unsupported-attribute", `\`${written}\` declares another namespace: dropped.`);
      }
      continue;
    }
    if (attr.namespace === XLINK_NAMESPACE && attr.name === "href" && !hasHref) {
      // The older spelling of `href`, read as one.
      xlinkHref = attr.value;
      continue;
    }
    if (written === XML_SPACE) {
      // Chrome reads it on a text and its parts alone: anywhere else it changes nothing drawn.
      if (TEXT_ELEMENTS.has(tag)) {
        kept.set(XML_SPACE, attr.value === "preserve" ? "preserve" : "default");
      }
      continue;
    }
    if (attr.namespace) {
      drop("unsupported-attribute", `\`${written}\` is not supported in an svg: dropped.`);
      continue;
    }
    if (attr.name === "style") {
      let ofNode = false;
      const leave = isRoot ? () => (ofNode = true) : undefined;
      fromStyle = styleAttributes(attr.value, tag, diagnostics, leave);
      if (ofNode && !readByCaller("style")) {
        drop("unsupported-attribute", unsupportedAttributeMessage("style", isRoot));
      }
      continue;
    }
    if (isRoot && readByCaller(attr.name)) continue;
    if (!ATTRIBUTES.has(attr.name)) {
      drop("unsupported-attribute", unsupportedAttributeMessage(attr.name, isRoot));
      continue;
    }
    const refused = refusedValue(attr.name, attr.value);
    if (refused !== undefined) drop("unsupported-reference", refused);
    else if (isTokenValue(attr.name, attr.value)) drop("unsupported-token", TOKEN_MESSAGE);
    else if (attr.name === "font-family" && !isValidValue(attr.name, attr.value)) {
      drop("unsupported-attribute", invalidMessage(attr.name, attr.value));
    } else kept.set(attr.name, attr.value);
  }
  if (xlinkHref !== undefined) {
    const refused = refusedValue("href", xlinkHref);
    if (refused === undefined) kept.set("href", xlinkHref);
    else {
      diagnostics.push({
        reason: "unsupported-reference",
        message: refused,
        tag,
        attribute: "xlink:href",
        value: xlinkHref,
      });
    }
  }
  for (const [name, value] of fromStyle) kept.set(name, value);
  const attributes = [...kept].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { name: tag, attributes, children: [] };
}

/** Adds text at the end of `element`, joined to the text before it, as the next parse reads it. */
function addText(element: SvgElement, text: string): void {
  if (text === "") return;
  const last = element.children.at(-1);
  if (typeof last === "string") element.children[element.children.length - 1] = last + text;
  else element.children.push(text);
}

/**
 * The attributes a `style` inside the svg sets, as CSS picks them: per property, the
 * last `!important` declaration, else the last one. Only a declaration of `STYLE_PROPERTIES` whose
 * value passes the checks of an attribute and the property's grammar takes part. Any other one,
 * and what cannot be read, is dropped with a diagnostic, as Chrome ignores an invalid one: the
 * attribute of that name, if any, then stays. On the root, `leave` is called for each declaration
 * that is the node's (all but `SVG_ROOT_STYLES`), which is neither kept nor reported.
 */
function styleAttributes(
  style: string,
  tag: string,
  diagnostics: SvgDiagnostic[],
  leave?: () => void,
): [string, string][] {
  const out = new Map<string, { value: string; important: boolean }>();
  const drop = (reason: SvgDiagnosticReason, declaration: string, message: string) => {
    diagnostics.push({ reason, message, tag, attribute: "style", value: declaration });
  };
  readDeclarationList(style, {
    declaration: ({ property, value, important }) => {
      if (leave !== undefined && !SVG_ROOT_STYLES.has(property)) {
        leave();
        return;
      }
      const declaration = `${property}: ${value}`;
      const set = (name: string, kept: string) => {
        if (important || out.get(name)?.important !== true)
          out.set(name, { value: kept, important });
      };
      const space = XML_SPACE_OF.get(asciiLowercase(value));
      if (property === "white-space" && TEXT_ELEMENTS.has(tag) && space !== undefined) {
        set(XML_SPACE, space);
        return;
      }
      if (!STYLE_PROPERTIES.has(property)) {
        drop(
          "unsupported-attribute",
          declaration,
          `\`${property}\` in a \`style\` inside an svg is not kept: only paint, stroke, opacity, ` +
            `clip, mask and filter properties, and ${TEXT_PROPERTIES.join(", ")}, become ` +
            "attributes. Dropped.",
        );
        return;
      }
      const refused = refusedValue(property, value);
      if (refused !== undefined) drop("unsupported-reference", declaration, refused);
      else if (isTokenValue(property, value)) drop("unsupported-token", declaration, TOKEN_MESSAGE);
      else if (!isValidValue(property, value)) {
        drop("unsupported-attribute", declaration, invalidMessage(property, value));
      } else set(property, value);
    },
    diagnostic: ({ property, value, message }) => {
      if (leave !== undefined && !SVG_ROOT_STYLES.has(property)) {
        leave();
        return;
      }
      drop(
        "unsupported-attribute",
        property === "" ? value : `${property}: ${value}`,
        `\`style\`: ${message} Dropped.`,
      );
    },
  });
  return [...out].map(([property, { value }]): [string, string] => [property, value]);
}

/** Properties whose lengths Chrome reads with no unit in the `style` of an SVG element. */
const UNITLESS_LENGTHS: ReadonlySet<string> = new Set(["font-size", "letter-spacing"]);
const CSS_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * Whether `property`'s CSS grammar accepts `value`; a `font-family` is a list of names. Not checked
 * for `clip-path`: css-tree 3.2.1 refuses its `circle()` and `ellipse()` shapes, which Chrome draws.
 */
function isValidValue(property: string, value: string): boolean {
  if (property === "clip-path") return true;
  if (UNITLESS_LENGTHS.has(property) && CSS_NUMBER.test(value)) {
    return property !== "font-size" || Number(value) >= 0;
  }
  const ast = parseCssValue(value);
  if (ast === null || !matchesGrammar(property, ast)) return false;
  return property !== "font-family" || fontFamilyList(value) !== undefined;
}

function invalidMessage(property: string, value: string): string {
  const quotes =
    property === "font-family" ? " A name with a word that starts with a digit takes quotes." : "";
  return `\`${value}\` is not a valid value for \`${property}\`: dropped, as the browser ignores it.${quotes}`;
}

function unsupportedAttributeMessage(name: string, isRoot: boolean): string {
  if (/^on/i.test(name)) return `\`${name}\`: event handler attributes are never kept: dropped.`;
  if (isRoot && name === "style") {
    return "The root's `style` is the node's own styles, not part of the markup: dropped. Set them with setStyles.";
  }
  if (isRoot && name.startsWith("data-od-")) {
    return `The root's \`${name}\` belongs to the node, not to its markup: dropped.`;
  }
  // `strokeWidth`, as JSX writes it: the HTML parser read it in lower case.
  const kebab = [...ATTRIBUTES].find((each) => each !== name && each.replaceAll("-", "") === name);
  return (
    `\`${name}\` is not supported in an svg: dropped.` +
    (kebab === undefined ? "" : ` Did you mean \`${kebab}\`?`)
  );
}

const TOKEN_MESSAGE =
  "A token (`var()`) is not kept inside an svg, where no token command would see it: draw with " +
  "`currentColor` and set `color: var(--token)` in the node's styles, or write the value. Dropped.";

/**
 * True when attribute `name`, read as CSS, names a token. An `id` or an `href` is never CSS, and
 * the ID inside a local `url()` is a name too, whatever it reads.
 */
function isTokenValue(name: string, value: string): boolean {
  return name !== "id" && name !== "href" && VAR_FUNCTION.test(value.replaceAll(LOCAL_URL, ""));
}

/** Why `value` is refused for attribute `name`, or `undefined` when it is kept. */
function refusedValue(name: string, value: string): string | undefined {
  if (value.includes("\\")) {
    return "A backslash is not accepted in an svg attribute (a CSS escape could hide a `url()`): dropped.";
  }
  if (name === "href") {
    return FRAGMENT.test(value)
      ? undefined
      : "Only a same-document reference (`#id`) is kept in an `href`: dropped.";
  }
  // An ID is a name, never read as CSS: the rules below are for values that are.
  if (name === "id") return undefined;
  if (value.includes("/*")) {
    return "A CSS comment is not accepted in an svg attribute (one could hide what the value holds): dropped.";
  }
  if (name === "font-family") {
    // Its quotes are around names: what is no list of names is refused with its grammar.
    return URL_FUNCTION.test(value)
      ? "A `font-family` is a name, never a `url()`: dropped."
      : undefined;
  }
  const outside = value.replaceAll(LOCAL_URL, "");
  if (URL_FUNCTION.test(outside)) {
    return "Only a `url(#id)` reference to the same svg is kept: dropped.";
  }
  if (QUOTE.test(outside)) {
    return "A quoted string is kept only inside a `url(#id)` (`image-set()` or `src()` could fetch one): dropped.";
  }
  return undefined;
}

/** A `title`'s text: its text children joined; its child elements are dropped. */
function titleText(title: Element, diagnostics: SvgDiagnostic[]): string {
  let text = "";
  for (const child of title.childNodes) {
    if (child.nodeName === "#text") text += (child as DefaultTreeAdapterTypes.TextNode).value;
    else if ("tagName" in child) reportElement(child, diagnostics);
  }
  return text;
}

function reportText(value: string, diagnostics: SvgDiagnostic[]): void {
  if (WHITESPACE_ONLY.test(value)) return;
  diagnostics.push({
    reason: "unsupported-text",
    tag: "#text",
    value,
    message: "Text outside a `<text>` or a `title` is not rendered in an svg: dropped.",
  });
}

function reportElement(element: Element, diagnostics: SvgDiagnostic[]): void {
  const tag = element.tagName;
  diagnostics.push({ reason: "unsupported-element", tag, message: elementMessage(element) });
}

function elementMessage(element: Element): string {
  const tag = element.tagName;
  if (element.namespaceURI !== SVG_NAMESPACE) {
    return `\`<${tag}>\` is an HTML element inside an svg: dropped with its content.`;
  }
  if (tag === "feImage") {
    return "`<feImage>` is never kept: it can load an image from outside. Dropped.";
  }
  if (tag === "tspan") {
    return "A `<tspan>` is drawn only inside a `<text>` or another `<tspan>`: dropped with its content.";
  }
  return `\`<${tag}>\` is not supported in an svg: dropped with its content.`;
}

// A carriage return is escaped too: written as is, the next parse reads it as a line feed.
function escapeAttribute(value: string): string {
  return escapeText(value).replaceAll('"', "&quot;");
}

function escapeText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;");
}

/** The text or the value `escapeText` or `escapeAttribute` wrote. */
function unescapeText(text: string): string {
  return text
    .replaceAll("&#13;", "\r")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
