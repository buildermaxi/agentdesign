import { assetHash } from "./asset-reference.ts";
import { formatHex, parseColor } from "./color.ts";
import { stylesCompactor } from "./css-compact.ts";
import { resolveStyleValue, type Styles } from "./css-styles.ts";
import type { Document, Node, NodeId, NodeTag, TextNode } from "./document.ts";
import { fontSizePixels, PAGE_FONT_SIZE, replaceEms } from "./font-size.ts";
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
import {
  parseSvg,
  scopeSvgIds,
  splitSvg,
  type SvgContent,
  type SvgElement,
  svgIds,
} from "./svg.ts";
import { type PreflightPlace, preflightStyles, TAG_STYLES, tailwindClasses } from "./tailwind.ts";
import { firstMode, renameTokenReferences, tokenReferences } from "./tokens.ts";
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
      /** The new names of the tokens that had one of Tailwind's own variables, by their name. */
      renamed?: Record<string, string>;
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
  "text-underline-offset",
];
/** What draws a line under a text: it is not inherited, and shows under all an element holds. */
const LINE_PROPERTIES = [
  "text-decoration-line",
  "text-decoration-style",
  "text-decoration-color",
  "text-decoration-thickness",
];

/** The inherited properties a `button` takes too: Chrome gives it the others. */
const INHERITED_BY_BUTTON: ReadonlySet<string> = new Set([
  "text-wrap-style",
  "white-space",
  "overflow-wrap",
  "word-break",
  "visibility",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
  "text-underline-offset",
]);
/** Chrome's own text styles of a `button`, where they are not those of a page. */
const BUTTON_TEXT: Readonly<Styles> = {
  "font-family": "Arial",
  "text-align": "center",
};
const BUTTON_SIZE: FontSize = { css: "13.3333px", pixels: 13.3333 };

/** How a kind of code writes the styles of an element. */
type StyleWriter = {
  /** The styles in fewer declarations, before their images have a file name: a shorthand reads none. */
  shorten?(styles: Styles): Styles;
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
    return {
      shorten: stylesCompactor(shown.tokens),
      node: (_, _node, styles, place) => ({ attributes: styleAttribute(styles), inside: place }),
      range: (_, styles) => styleAttribute(styles),
    };
  });
}

/**
 * `exportJsx` with Tailwind CSS 4 classes in place of the styles. The classes give what the canvas
 * shows on a page with Tailwind's reset (`preflightStyles`) and its default theme, or without the reset.
 * What no class can hold stays in `style`, and is in `unsupported`. A token named as one of the variables
 * Tailwind's utilities write (`--tw-leading`) would lose its value to them: it gets another name.
 */
export function exportTailwind(
  doc: Document,
  nodeId: NodeId,
  options: ExportHtmlOptions = {},
): ExportCodeResult {
  const unsupported: UnsupportedStyle[] = [];
  const names = ownNames(doc);
  const exported = exportCode(doc, nodeId, { ...options, names }, (shown) => {
    const isToken = (name: string) => Object.hasOwn(shown.tokens.items, name);
    const write = (id: NodeId, styles: Styles) => {
      const { classes, rest } = tailwindClasses(styles, isToken);
      for (const [property, value] of Object.entries(rest)) {
        unsupported.push({ nodeId: id, property, value });
      }
      const className = classes.length === 0 ? "" : ` className="${classes.join(" ")}"`;
      return className + styleAttribute(rest);
    };
    return {
      node(id, node, styles, place) {
        // A family on an icon's root is an attribute, which the class of a reset would win over.
        const named =
          node.type === "Svg" && splitSvg(node.markup).attributes.includes(' font-family="');
        const inherits = named ? new Set([...place.inherits, "font-family"]) : place.inherits;
        const all = preflightStyles(node.tag, styles, { ...place, inherits });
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

/** A name of its own for each token named as a variable of Tailwind's utilities. */
function ownNames(doc: Document): Map<string, string> {
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const name of Object.keys(doc.tokens.items).toSorted()) {
    if (!name.startsWith("--tw-")) continue;
    let own = `--token-${name.slice(2)}`;
    while (Object.hasOwn(doc.tokens.items, own) || taken.has(own)) own += "-";
    taken.add(own);
    names.set(name, own);
  }
  return names;
}

function exportCode(
  doc: Document,
  nodeId: NodeId,
  options: ExportHtmlOptions & { names?: ReadonlyMap<string, string> },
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
  const names = options.names ?? new Map<string, string>();
  const files = new Map<string, string>();
  const tokens = new Set<string>();
  /** Styles as the code says them: tokens resolved or noted, images under their file name. */
  const read = (styles: Styles, shorten = (each: Styles) => each): Styles => {
    const written: Styles = {};
    const said = shorten(resolve ? resolveStyles(doc, styles) : styles);
    for (const [property, value] of Object.entries(said)) {
      for (const name of tokenReferences(value)) tokens.add(name);
      const named = withNames(value, names);
      written[property] =
        property === "background-image" || property === "background"
          ? named.replaceAll(/asset:\/\/[0-9a-f]{64}/g, (src) => fileOf(files, src))
          : named;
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
    const { attributes, inside } = writer.node(
      id,
      node,
      read(node.styles, writer.shorten),
      entry.place,
    );
    if (node.type === "Image") {
      push(depth, `<img src=${attributeValue(fileOf(files, node.src))} alt=""${attributes} />`);
    } else if (node.type === "Svg") {
      writeSvg(icons.get(id), attributes, depth, push);
    } else if (node.type === "Text") {
      const content = textChildren(node, (styles) =>
        writer.range(id, read(styles, writer.shorten)),
      );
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
  const relative = (property: string) => fromAround(doc, property, own[property]);
  // A line is drawn in the color and for the size of what is around the node.
  const lined = Object.hasOwn(inherited, "text-decoration-line");
  const taken = [...INHERITED_PROPERTIES, ...LINE_PROPERTIES].filter((property) => {
    if (!Object.hasOwn(inherited, property)) return false;
    if (LINE_PROPERTIES.includes(property)) return true;
    if (lined && (property === "color" || property === "font-size")) return true;
    if (relative(property)) return true;
    return !Object.hasOwn(own, property) && (tag !== "button" || INHERITED_BY_BUTTON.has(property));
  });
  const around = read(Object.fromEntries(taken.map((name) => [name, inherited[name] as string])));
  const body = lines.length === 0 ? "  return null;" : `  return (\n${lines.join("\n")}\n  );`;
  const css = resolve ? "" : tokenRule(doc, tokens, names);
  const renamed = resolve ? [] : [...names].filter(([name]) => tokens.has(name));
  return {
    ok: true,
    code: `export function ${componentName(nodeNameIn(doc, nodeId))}() {\n${body}\n}\n`,
    ...(css === "" ? {} : { css }),
    assets: [...files].map(([src, file]) => ({ file, src })),
    ...(hidden.length === 0 ? {} : { hidden }),
    ...(taken.length === 0 ? {} : { inherited: around }),
    ...(renamed.length === 0 ? {} : { renamed: Object.fromEntries(renamed) }),
  };
}

/** Where node `id` is in the design, and the text styles it takes from there. */
function placeOf(doc: Document, id: NodeId): { place: Place; inherited: Styles } {
  const above: Node[] = [];
  let parent = doc.relations[id]?.parent;
  while (parent !== undefined && Object.hasOwn(doc.nodes, parent)) {
    above.push(doc.nodes[parent] as Node);
    parent = doc.relations[parent]?.parent;
  }
  const inherited = inheritedStyles(doc, above.toReversed(), doc.nodes[id] as Node);
  const place = {
    root: true,
    parent: above[0]?.styles,
    inherits: new Set(Object.keys(inherited)),
    lists: above.filter(({ tag }) => tag === "ul" || tag === "ol").length,
  };
  return { place, inherited };
}

/**
 * The text styles `node` takes from `above`, the nodes that hold it from the artboard down, as they come
 * to it in Chrome: a heading's and a button's own count, a length in `em` is of the node that sets it,
 * and a line drawn under a node is drawn under what it holds.
 */
function inheritedStyles(doc: Document, above: readonly Node[], node: Node): Styles {
  let inherited: Styles = {};
  /** The font size of the node that sets each property, for its lengths in `em`. */
  const sizes = new Map<string, FontSize | undefined>();
  let size: FontSize | undefined;
  let line: Styles = {};
  let around: Styles | undefined;
  for (const { tag, styles } of above) {
    const own = { ...TAG_STYLES[tag], ...styles };
    // What the element's own size, color and weight may count from, a button's too.
    const { color: colorAround, "font-weight": weightAround } = inherited;
    const sizeAround = size;
    if (stopsLine(tag, styles, around)) line = {};
    if (tag === "button") {
      const kept = Object.entries(inherited).filter(([name]) => INHERITED_BY_BUTTON.has(name));
      inherited = { ...Object.fromEntries(kept), ...BUTTON_TEXT };
      size = BUTTON_SIZE;
    }
    const ownSize = own["font-size"];
    if (ownSize !== undefined) size = fontSizeIn(doc, ownSize, sizeAround);
    if (size !== undefined) inherited["font-size"] = size.css;
    for (const property of INHERITED_PROPERTIES) {
      const value = own[property];
      if (value === undefined || property === "font-size") continue;
      const counts = fromAround(doc, property, value);
      inherited[property] = !counts
        ? value
        : property === "font-weight"
          ? weightIn(doc, value, weightAround)
          : colorIn(doc, value, colorAround);
      sizes.set(property, size);
    }
    const drawn = own["text-decoration-line"];
    if (drawn !== undefined && drawn !== "none") {
      const lines = new Set([
        ...(line["text-decoration-line"]?.split(" ") ?? []),
        ...drawn.split(" "),
      ]);
      const color = own["text-decoration-color"] ?? "currentcolor";
      line = {
        "text-decoration-line": [...lines].join(" "),
        "text-decoration-style": own["text-decoration-style"] ?? "solid",
        "text-decoration-color": color === "currentcolor" ? (inherited["color"] ?? "black") : color,
        "text-decoration-thickness": emsIn(
          doc,
          "text-decoration-thickness",
          own["text-decoration-thickness"] ?? "auto",
          size,
        ),
      };
    }
    around = styles;
  }

  for (const [property, of] of sizes) {
    const value = inherited[property];
    if (value !== undefined && of?.css !== size?.css)
      inherited[property] = emsIn(doc, property, value, of);
  }
  if (node.type === "Image" || node.type === "Svg") return inherited;
  if (stopsLine(node.tag, node.styles, around)) return inherited;
  // What a line is when nothing says it is left out.
  const plain: Styles = {
    "text-decoration-style": "solid",
    "text-decoration-color": inherited["color"] ?? "black",
    "text-decoration-thickness": "auto",
  };
  for (const [property, value] of Object.entries(line)) {
    if (value !== plain[property]) inherited[property] = value;
  }
  return inherited;
}

/** Whether a line drawn by what holds an element, whose styles are `around`, stops at it. */
function stopsLine(tag: NodeTag, styles: Styles, around: Styles | undefined): boolean {
  if (styles["position"] === "absolute") return true;
  // The items of these are blocks, whatever their `display`.
  if (/flex|grid|-box/.test(around?.["display"] ?? "")) return false;
  const display = styles["display"] ?? (tag === "button" ? "inline-block" : "");
  return display.startsWith("inline-");
}

/** The values that count from what the parent has, of the properties where one may. */
const FROM_AROUND: Readonly<Record<string, RegExp>> = {
  "font-size": /\d(?:em\b|%)|^(?:larger|smaller)$/,
  "font-weight": /^(?:bolder|lighter)$/,
  color: /currentcolor/,
};
/** A length in `em`, and for a line height a percentage too, counts from the font size. */
const EMS = /\dem\b/;
const EMS_OR_PERCENTS = /\d(?:em\b|%)/;

/** Whether `value` counts from what the parent has for `property`, by itself or by a token of its own. */
function fromAround(doc: Document, property: string, value: string | undefined): boolean {
  const counts = FROM_AROUND[property];
  return counts !== undefined && value !== undefined && counts.test(readTokens(doc, value, counts));
}

/** `value` with the tokens whose own value is one of `counts` written out, and the others kept. */
function readTokens(doc: Document, value: string, counts: RegExp): string {
  let read = value;
  for (const name of tokenReferences(value)) {
    const literal = resolveStyleValue("", `var(${name})`, doc.tokens);
    if (literal !== undefined && counts.test(literal)) {
      read = read.replaceAll(`var(${name})`, literal);
    }
  }
  return read;
}

/** A font size as CSS and in pixels, in the mode shown. */
type FontSize = { css: string; pixels: number };

/** Past this, a value is worked out: those that count from one another would not end growing. */
const MAX_WORKED = 200;
const rounded = (value: number) => String(Number(value.toFixed(4)));

/** The font size `value` gives in a parent of size `around`, which is the page's when `undefined`. */
function fontSizeIn(doc: Document, value: string, around: FontSize | undefined): FontSize {
  const outer = around?.pixels ?? PAGE_FONT_SIZE;
  const literal = resolveStyleValue("font-size", value, doc.tokens) ?? value;
  const pixels = fontSizePixels(literal, outer) ?? outer;
  // On a page as around the artboard, a token says the same.
  const kept = around === undefined && value.includes("var(");
  if (kept || !fromAround(doc, "font-size", value)) return { css: value, pixels };
  // One count of a size that has a token keeps it: more than one, and nested ones would double each time.
  const [, count, unit] = /^([\d.]+)(em|%)$/.exec(value) ?? [];
  if (around?.css.includes("var(") === true && count !== undefined) {
    const css = `calc(${around.css} * ${rounded(Number(count) / (unit === "%" ? 100 : 1))})`;
    if (css.length <= MAX_WORKED) return { css, pixels };
  }
  return { css: `${rounded(pixels)}px`, pixels };
}

/** `value` of `property` with its lengths in `em` worked out of `size`, for a node of another size. */
function emsIn(doc: Document, property: string, value: string, size: FontSize | undefined): string {
  const percents = property === "line-height";
  const { css, pixels } = size ?? { css: "medium", pixels: PAGE_FONT_SIZE };
  // A percentage or an `em` is of something else in another property.
  const token = css.includes("var(") && !fromAround(doc, "font-size", css);
  return replaceEms(readTokens(doc, value, percents ? EMS_OR_PERCENTS : EMS), percents, (count) =>
    token ? `calc(${css} * ${rounded(count)})` : `${rounded(count * pixels)}px`,
  );
}

/** Color `value`, which has `currentcolor` in it, where the text around is of color `around`. */
function colorIn(doc: Document, value: string, around = "black"): string {
  const read = readTokens(doc, value, FROM_AROUND["color"] as RegExp);
  const [before = "", ...after] = read.split("currentcolor");
  if (after.length === 1) {
    const text = before + around + after[0];
    if (text.length <= MAX_WORKED) return text;
  }
  const [mixed, outer] = [read, around].map(
    (each) => resolveStyleValue("color", each, doc.tokens) ?? each,
  ) as [string, string];
  const color = parseColor(mixed.replaceAll("currentcolor", outer));
  return color === null ? around : formatHex(color);
}

/** What `bolder` and `lighter` come to in a parent of weight `around`. */
function weightIn(doc: Document, value: string, around = "400"): string {
  const outer = resolveStyleValue("font-weight", around, doc.tokens) ?? around;
  const weight = outer === "bold" ? 700 : outer === "normal" ? 400 : Number(outer);
  if (value === "bolder") {
    return weight < 350 ? "400" : weight < 550 ? "700" : String(Math.max(weight, 900));
  }
  return weight < 100 ? String(weight) : weight < 550 ? "100" : weight < 750 ? "400" : "700";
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

/** `value` with the tokens of `names` under their other name. */
function withNames(value: string, names: ReadonlyMap<string, string>): string {
  let named = value;
  for (const [name, other] of names) named = renameTokenReferences(named, name, other);
  return named;
}

/** `:root { … }` with the tokens of `used`, to which it adds those they point to, by name. */
function tokenRule(doc: Document, used: Set<string>, names: ReadonlyMap<string, string>): string {
  const mode = firstMode(doc.tokens);
  const valueOf = (name: string) => doc.tokens.items[name]?.values[mode] ?? "";
  // A set also visits what is added while it is read.
  for (const name of used) for (const other of tokenReferences(valueOf(name))) used.add(other);
  const declarations = [...used]
    .map((name) => [names.get(name) ?? name, valueOf(name)] as const)
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `  ${name}: ${withNames(value, names)};\n`);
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
  const root: SvgElement = tree ?? { name: "svg", attributes: [], children: [] };
  // Iterative, as every reader of a stored markup.
  const stack: ({ of: SvgContent; depth: number } | { close: string; depth: number })[] = [
    { of: root, depth: from },
  ];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    if ("close" in entry) {
      push(entry.depth, entry.close);
      continue;
    }
    const { of, depth } = entry;
    if (typeof of === "string") {
      // On a line of its own: JSX drops the line breaks around it, and `jsxText` keeps its spaces.
      push(depth, jsxText(of));
      continue;
    }
    let attributes = "";
    for (const [name, value] of of.attributes) {
      attributes += ` ${camelCase(name)}=${attributeValue(value)}`;
    }
    if (of === root) attributes += styles;
    const [only = ""] = of.children;
    if (of.children.length <= 1 && typeof only === "string") {
      push(depth, element(of.name, attributes, only === "" ? "" : jsxText(only)));
      continue;
    }
    push(depth, `<${of.name}${attributes}>`);
    stack.push({ close: `</${of.name}>`, depth });
    for (let i = of.children.length - 1; i >= 0; i--) {
      stack.push({ of: of.children[i] as SvgContent, depth: depth + 1 });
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

/** `font-size` as `fontSize`, `-webkit-line-clamp` as `WebkitLineClamp`, `xml:space` as `xmlSpace`: React's names. */
function camelCase(name: string): string {
  return name.replaceAll(/[-:]([a-z])/g, (_, letter: string) => letter.toUpperCase());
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
