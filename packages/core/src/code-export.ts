import { assetHash } from "./asset-reference.ts";
import { stylesCompactor } from "./css-compact.ts";
import type { Styles } from "./css-styles.ts";
import type { Document, Node, NodeId, NodeTag, TextNode } from "./document.ts";
import {
  documentInMode,
  type ExportHtmlOptions,
  type ExportHtmlResult,
  resolveStyles,
  unknownMode,
} from "./html-export.ts";
import { nodeNameIn } from "./node-name.ts";
import { unreadNodes } from "./read-tree.ts";
import { svgIdPrefix } from "./render-page.ts";
import { textSegments } from "./rich-text.ts";
import { parseSvg, scopeSvgIds, type SvgElement, svgIds } from "./svg.ts";
import { type PreflightPlace, preflightStyles, tailwindClasses } from "./tailwind.ts";
import { firstMode, tokenReferences } from "./tokens.ts";
import { childrenIndex } from "./tree.ts";

/**
 * A design as the code of a codebase (#6): a React component, styled inline (`exportJsx`) or with
 * Tailwind classes (`exportTailwind`). It renders the elements of the HTML export, without the
 * hidden nodes and the `data-od-*` attributes, which are the design's own. What the code leaves out
 * or counts on is in the result, never dropped in silence.
 */

/** An image the code shows: `file` is the name it has in the code, `src` the design's reference. */
export type CodeAsset = { file: string; src: string };
/** A style no Tailwind class can hold: the code keeps it in the element's `style`. */
export type UnsupportedStyle = { nodeId: NodeId; property: string; value: string };

export type ExportCodeResult =
  | {
      ok: true;
      /** A module that exports one component, named after the node. */
      code: string;
      /**
       * With `tokens: "var"`, when the code uses some: the rule that defines them on `:root`, with
       * their values in the mode asked for. For a stylesheet, next to the code.
       */
      css?: string;
      /** Each image once, in the order the code first shows it. */
      assets: CodeAsset[];
      /** The hidden nodes left out, with all they hold. */
      hidden?: NodeId[];
      /** The text styles the node takes from what is around it in the design, which are not in the code. */
      inherited?: Styles;
      unsupported?: UnsupportedStyle[];
    }
  | Extract<ExportHtmlResult, { ok: false }>;

/** The supported properties an element takes from its parent when it does not set them. */
const INHERITED_PROPERTIES = [
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant-numeric",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-align",
  "text-indent",
  "text-transform",
  "text-shadow",
  "text-wrap-style",
  "white-space",
  "overflow-wrap",
  "word-break",
  "visibility",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
];

/** Those of them a `button` takes too: Chrome gives it the others. */
const INHERITED_BY_BUTTON: ReadonlySet<string> = new Set([
  "text-wrap-style",
  "white-space",
  "overflow-wrap",
  "word-break",
  "visibility",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
]);

/** How a kind of code writes the styles of an element. */
type StyleWriter = {
  /** The attributes of a node, with their leading space, and where its children are. */
  node(id: NodeId, node: Node, styles: Styles, place: Place): { attributes: string; inside: Place };
  /** The attributes of a styled part of Text node `id`. */
  range(id: NodeId, styles: Styles): string;
};
type Place = PreflightPlace;

/**
 * The React component of node `nodeId` and its subtree, styled with inline `style` objects: it renders
 * the DOM of `exportHtml`, less the design's own parts, but for one thing. Two icons that
 * give an element one ID would paint each other on a page: those get IDs of their own, as on the
 * canvas. Never throws on an unknown node.
 */
export function exportJsx(
  doc: Document,
  nodeId: NodeId,
  options: ExportHtmlOptions = {},
): ExportCodeResult {
  return exportCode(doc, nodeId, options, (shown) => {
    const compact = stylesCompactor(shown.tokens);
    const write = (styles: Styles) => styleAttribute(compact(styles));
    return {
      node: (_, _node, styles, place) => ({ attributes: write(styles), inside: place }),
      range: (_, styles) => write(styles),
    };
  });
}

/**
 * `exportJsx` with Tailwind CSS 4 classes in place of the styles. The classes give what the canvas
 * shows on a page with Tailwind's reset (`preflightStyles`) and its default theme, or without the reset.
 * What no class can hold stays in `style`, and is in `unsupported`.
 */
export function exportTailwind(
  doc: Document,
  nodeId: NodeId,
  options: ExportHtmlOptions = {},
): ExportCodeResult {
  const unsupported: UnsupportedStyle[] = [];
  const exported = exportCode(doc, nodeId, options, (shown) => {
    const isToken = (name: string) => Object.hasOwn(shown.tokens.items, name);
    const write = (id: NodeId, styles: Styles) => {
      const { classes, rest } = tailwindClasses(styles, isToken);
      for (const [property, value] of Object.entries(rest)) {
        unsupported.push({ nodeId: id, property, value });
      }
      const names = classes.length === 0 ? "" : ` className="${classes.join(" ")}"`;
      return names + styleAttribute(rest);
    };
    return {
      node(id, node, styles, place) {
        const all = preflightStyles(node.tag, styles, place);
        // A tab is 8 spaces wide on the canvas, 4 after the reset.
        if (node.type === "Text" && node.text.includes("\t")) all["tab-size"] = "8";
        return { attributes: write(id, all), inside: placeInside(node.tag, all, place) };
      },
      range: write,
    };
  });
  if (exported.ok && unsupported.length > 0) exported.unsupported = unsupported;
  return exported;
}

/** Where the children of an element are: `styles` are all it has, `place` where it is. */
function placeInside(tag: NodeTag, styles: Styles, place: Place): Place {
  const set = INHERITED_PROPERTIES.filter((property) => Object.hasOwn(styles, property));
  return {
    root: false,
    parent: styles,
    inherits: set.length === 0 ? place.inherits : new Set([...place.inherits, ...set]),
    lists: place.lists + (tag === "ul" || tag === "ol" ? 1 : 0),
  };
}

function exportCode(
  doc: Document,
  nodeId: NodeId,
  options: ExportHtmlOptions,
  createWriter: (doc: Document) => StyleWriter,
): ExportCodeResult {
  const missing = unreadNodes(doc, [{ id: nodeId }]);
  if (missing !== undefined) return missing;
  if (options.mode !== undefined) {
    const shown = documentInMode(doc, options.mode);
    if (shown === undefined) return unknownMode(doc, options.mode);
    doc = shown;
  }
  const resolve = options.tokens === "resolved";
  const files = new Map<string, string>();
  const tokens = new Set<string>();
  /** Styles as the code says them: tokens resolved or noted, images under their file name. */
  const read = (styles: Styles): Styles => {
    const written: Styles = {};
    for (const [property, value] of Object.entries(resolve ? resolveStyles(doc, styles) : styles)) {
      for (const name of tokenReferences(value)) tokens.add(name);
      written[property] =
        property === "background-image"
          ? value.replaceAll(/asset:\/\/[0-9a-f]{64}/g, (src) => fileOf(files, src))
          : value;
    }
    return written;
  };

  const writer = createWriter(doc);
  const children = childrenIndex(doc);
  const hidden: NodeId[] = [];
  const icons = iconTrees(doc, nodeId, children);
  const { place, inherited } = placeOf(doc, nodeId);
  const lines: string[] = [];
  // Iterative, so a deep tree cannot overflow the call stack. An object with `close` is an end tag.
  type Entry = { id: NodeId; depth: number; place: Place } | { close: string; depth: number };
  const stack: Entry[] = [{ id: nodeId, depth: 0, place }];
  const push = (depth: number, line: string) => lines.push(indent(depth) + line);
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { depth } = entry;
    if ("close" in entry) {
      push(depth, entry.close);
      continue;
    }
    const { id } = entry;
    const node = doc.nodes[id] as Node;
    if (node.hidden) {
      hidden.push(id);
      continue;
    }
    const { attributes, inside } = writer.node(id, node, read(node.styles), entry.place);
    if (node.type === "Image") {
      push(depth, `<img src=${attributeValue(fileOf(files, node.src))} alt=""${attributes} />`);
    } else if (node.type === "Svg") {
      writeSvg(icons.get(id), attributes, depth, push);
    } else if (node.type === "Text") {
      const content = textChildren(node, (styles) => writer.range(id, read(styles)));
      push(depth, element(node.tag, attributes, content));
    } else {
      const own = children.get(id) ?? [];
      if (own.length === 0) {
        push(depth, element(node.tag, attributes, ""));
        continue;
      }
      push(depth, `<${node.tag}${attributes}>`);
      stack.push({ close: `</${node.tag}>`, depth });
      for (let i = own.length - 1; i >= 0; i--) {
        stack.push({ id: own[i] as NodeId, depth: depth + 1, place: inside });
      }
    }
  }

  const { tag, styles: own } = doc.nodes[nodeId] as Node;
  const taken = INHERITED_PROPERTIES.filter(
    (property) =>
      Object.hasOwn(inherited, property) &&
      !Object.hasOwn(own, property) &&
      (tag !== "button" || INHERITED_BY_BUTTON.has(property)),
  );
  const around = read(Object.fromEntries(taken.map((name) => [name, inherited[name] as string])));
  const body = lines.length === 0 ? "  return null;" : `  return (\n${lines.join("\n")}\n  );`;
  const css = resolve ? "" : tokenRule(doc, tokens);
  return {
    ok: true,
    code: `export function ${componentName(nodeNameIn(doc, nodeId))}() {\n${body}\n}\n`,
    ...(css === "" ? {} : { css }),
    assets: [...files].map(([src, file]) => ({ file, src })),
    ...(hidden.length === 0 ? {} : { hidden }),
    ...(taken.length === 0 ? {} : { inherited: around }),
  };
}

/** Where node `id` is in the design, and what it inherits there, the nearest ancestor's first. */
function placeOf(doc: Document, id: NodeId): { place: Place; inherited: Styles } {
  const inherited: Styles = {};
  let lists = 0;
  let parent: Styles | undefined;
  let above = doc.relations[id]?.parent;
  while (above !== undefined && Object.hasOwn(doc.nodes, above)) {
    const { tag, styles } = doc.nodes[above] as Node;
    parent ??= styles;
    if (tag === "ul" || tag === "ol") lists++;
    for (const property of INHERITED_PROPERTIES) {
      const value = styles[property];
      if (value !== undefined && !Object.hasOwn(inherited, property)) inherited[property] = value;
    }
    above = doc.relations[above]?.parent;
  }
  const inherits = new Set(Object.keys(inherited));
  return { place: { root: true, parent, inherits, lists }, inherited };
}

/**
 * The name an image has in the code: letters and digits, the same for the same image in any export.
 * The start of its hash, or all of it should two images of the code start alike.
 */
function fileOf(files: Map<string, string>, src: string): string {
  const known = files.get(src);
  if (known !== undefined) return known;
  const hash = assetHash(src) ?? src;
  const short = `image-${hash.slice(0, 12)}`;
  const file = [...files.values()].includes(short) ? `image-${hash}` : short;
  files.set(src, file);
  return file;
}

/** `:root { … }` with the tokens of `used` and those they point to, by name. */
function tokenRule(doc: Document, used: ReadonlySet<string>): string {
  const mode = firstMode(doc.tokens);
  const all = new Set(used);
  // A set also visits what is added while it is read.
  for (const name of all) {
    for (const other of tokenReferences(doc.tokens.items[name]?.values[mode] ?? "")) all.add(other);
  }
  const declarations = [...all]
    .toSorted()
    .map((name) => `  ${name}: ${doc.tokens.items[name]?.values[mode]};\n`);
  return declarations.length === 0 ? "" : `:root {\n${declarations.join("")}}\n`;
}

/** The markup of each Svg node shown under `root`, its IDs scoped when another one has them too. */
function iconTrees(
  doc: Document,
  root: NodeId,
  children: ReadonlyMap<string, readonly NodeId[]>,
): Map<NodeId, SvgElement> {
  const trees = new Map<NodeId, SvgElement>();
  const stack = [root];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    const node = doc.nodes[id] as Node;
    if (node.hidden) continue;
    // Stored markup is canonical (`validateDocument` checks it): it always parses.
    const tree = node.type === "Svg" ? parseSvg(node.markup) : undefined;
    if (tree !== undefined) trees.set(id, tree);
    for (const child of children.get(id) ?? []) stack.push(child);
  }
  const ids = new Map([...trees].map(([id, tree]) => [id, svgIds(tree)]));
  const owners = new Map<string, number>();
  for (const { defined } of ids.values()) {
    for (const name of defined) owners.set(name, (owners.get(name) ?? 0) + 1);
  }
  for (const [id, { defined, used }] of ids) {
    const shared =
      [...defined].some((name) => (owners.get(name) as number) > 1) ||
      // It reaches nothing in its own icon, so it must reach nothing in another.
      [...used].some((name) => !defined.has(name) && owners.has(name));
    if (shared) trees.set(id, scopeSvgIds(trees.get(id) as SvgElement, svgIdPrefix(id)));
  }
  return trees;
}

/** An `<svg>` and what it holds; `styles` are the attributes of the node's own styles. */
function writeSvg(
  tree: SvgElement | undefined,
  styles: string,
  from: number,
  push: (depth: number, line: string) => void,
): void {
  const root = tree ?? { name: "svg", attributes: [], children: [], text: "" };
  // Iterative, as every reader of a stored markup.
  const stack: ({ of: SvgElement; depth: number } | { close: string; depth: number })[] = [
    { of: root, depth: from },
  ];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    if ("close" in entry) {
      push(entry.depth, entry.close);
      continue;
    }
    const { of, depth } = entry;
    let attributes = "";
    for (const [name, value] of of.attributes) {
      attributes += ` ${camelCase(name)}=${attributeValue(value)}`;
    }
    if (of === root) attributes += styles;
    if (of.children.length === 0) {
      push(depth, element(of.name, attributes, of.text === "" ? "" : jsxText(of.text)));
      continue;
    }
    push(depth, `<${of.name}${attributes}>`);
    stack.push({ close: `</${of.name}>`, depth });
    for (let i = of.children.length - 1; i >= 0; i--) {
      stack.push({ of: of.children[i] as SvgElement, depth: depth + 1 });
    }
  }
}

function element(tag: string, attributes: string, content: string): string {
  return content === "" ? `<${tag}${attributes} />` : `<${tag}${attributes}>${content}</${tag}>`;
}

/** The deepest indentation: past it, a deep tree would take room that grows with its square. */
const MAX_INDENT = 40;
/** The component's own markup starts two levels in, inside `return (`. */
const indent = (depth: number) => "  ".repeat(Math.min(depth, MAX_INDENT) + 2);

/** The content of a Text node, each range a `<span>`. */
function textChildren(node: TextNode, rangeAttributes: (styles: Styles) => string): string {
  if (node.ranges === undefined) return jsxLines(node.text);
  return textSegments({ text: node.text, ranges: node.ranges })
    .map(({ start, end, styles }) => {
      const text = jsxLines(node.text.slice(start, end));
      if (Object.keys(styles).length === 0) return text;
      return `<span${rangeAttributes(styles)}>${text}</span>`;
    })
    .join("");
}

/** A text as JSX, each line break a `<br />`. */
function jsxLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? "" : jsxText(line)))
    .join("<br />");
}

/**
 * What JSX reads as something else, or trims, or a reader does not see: braces, tags, entities,
 * spaces at an edge or in a row, and any space or control character but a plain space.
 */
const NOT_PLAIN_TEXT = /[{}<>&]|^ | $| {2}|(?! )[\p{Z}\p{C}]/u;

/** A text as JSX: as is, or in a string (`{"  "}`) when JSX would not give it back. */
function jsxText(text: string): string {
  return NOT_PLAIN_TEXT.test(text) ? `{${JSON.stringify(text)}}` : text;
}

/** An attribute's value: a JSX string has entities and no escape. */
function attributeValue(value: string): string {
  return /["&\\\p{C}]/u.test(value) ? `{${JSON.stringify(value)}}` : `"${value}"`;
}

/** ` style={{ … }}`, each value a string: React adds `px` to a number. Sorted, as in the HTML. */
function styleAttribute(styles: Styles): string {
  const names = Object.keys(styles).toSorted();
  if (names.length === 0) return "";
  const pairs = names.map((name) => `${camelCase(name)}: ${JSON.stringify(styles[name])}`);
  return ` style={{ ${pairs.join(", ")} }}`;
}

/** `font-size` as `fontSize`, `-webkit-line-clamp` as `WebkitLineClamp`: React's names. */
function camelCase(name: string): string {
  return name.replaceAll(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/** A node's name as a component's: `Été / Card 2` gives `EteCard2`. */
function componentName(name: string): string {
  const words =
    name
      .normalize("NFD")
      .replaceAll(/\p{M}/gu, "")
      .match(/[A-Za-z0-9]+/g) ?? [];
  const pascal = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
  if (pascal === "") return "Component";
  return /^[0-9]/.test(pascal) ? `Component${pascal}` : pascal;
}
