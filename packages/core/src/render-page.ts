import { ARTBOARD_GAP_PX } from "./artboards.ts";
import { assetHash, backgroundAssetReferences } from "./assets.ts";
import { serializeInlineStyle, type Styles } from "./css-styles.ts";
import type { Document, Node, NodeId, ParentId, Position } from "./document.ts";
import {
  documentInMode,
  type ElementWriter,
  escapeAttribute,
  escapeText,
  type ExportHtmlOptions,
  resolveStyles,
  unknownMode,
  writeSubtree,
} from "./html-export.ts";
import { unreadNodes } from "./read-tree.ts";
import { parseSvg, scopeSvgIds, serializeSvg, splitSvg } from "./svg.ts";
import { firstMode } from "./tokens.ts";
import { childrenIndex, getDescendants } from "./tree.ts";

/**
 * What an artboard renders in: the same in the editor's scene and in the page of the hidden render
 * window, so a capture shows what the canvas shows (#53).
 */

/**
 * The root of the artboards resets every inherited property (`all: initial`), so the nodes render
 * as they do at the top of a blank page. Custom properties are not reset by `all`: the tokens live
 * there. The render page's root: one artboard, in its slot, as a flex item.
 */
export const SCENE_ROOT_STYLE =
  `all: initial; display: flex; align-items: flex-start; gap: ${ARTBOARD_GAP_PX}px;` +
  ` padding: ${ARTBOARD_GAP_PX}px; width: max-content`;

/**
 * The slot of an artboard neither shrinks nor stretches it: in the render page, a flex item that
 * neither grows nor shrinks, at its max-content width. It is the containing block of what an
 * artboard positions absolutely without a positioned ancestor, so nothing escapes it.
 */
export const ARTBOARD_SLOT_STYLE = "flex: none; position: relative";

/**
 * The root of the canvas, in the editor's scene: as `SCENE_ROOT_STYLE` resets what nodes inherit,
 * but its artboards sit at their positions (`canvasSlotStyle`) rather than in a row.
 */
export const CANVAS_ROOT_STYLE = "all: initial; display: block; position: relative";

/**
 * The slot of an artboard on the canvas: at the artboard's position, at its max-content width, as
 * `ARTBOARD_SLOT_STYLE` sizes it in the render page, so the artboard lays out the same in both.
 */
export function canvasSlotStyle(position: Position): string {
  return `position: absolute; left: ${position.x}px; top: ${position.y}px; width: max-content`;
}

/** Added to a hidden node's styles: its own `display` cannot override it. */
export const HIDDEN_STYLE = "display: none !important";

/**
 * The one stylesheet a render page links to: the `@font-face` rules of the Google Fonts cache, which
 * the app generates and serves on the render window's own origin (#70, #136). The page
 * runs no script, so faces cannot be registered any other way there. It never holds document
 * content.
 */
export const FONT_STYLESHEET_PATH = "/fonts.css";

/** The attribute that carries a node's ID on its element. */
export const NODE_ID_ATTRIBUTE = "data-od-id";

/**
 * The prefix of the IDs inside the rendered markup of Svg node `id`. IDs are global to the page:
 * scoped per instance, a reference only reaches its own icon, never another icon's or a hidden
 * copy's element of the same ID. Node IDs are letters, digits and `-`.
 */
export function svgIdPrefix(id: NodeId): string {
  return `od-${id}-`;
}

/** The `style` attribute of a node's rendered element: its styles, then `HIDDEN_STYLE` if hidden. */
export function renderedStyle(styles: Styles, hidden: boolean): string {
  const base = serializeInlineStyle(styles);
  if (!hidden) return base;
  return base === "" ? HIDDEN_STYLE : `${base}; ${HIDDEN_STYLE}`;
}

/**
 * The token declarations the root of the artboards carries, in the document's order: each token's
 * value in `mode` (the first mode by default), as `[name, value]`. An alias stays `var(--other)`:
 * the root carries the token it names too, and CSS follows it.
 */
export function tokenDeclarations(
  doc: Document,
  mode: string = firstMode(doc.tokens),
): [string, string][] {
  const declarations: [string, string][] = [];
  for (const [name, token] of Object.entries(doc.tokens.items)) {
    if (Object.hasOwn(token.values, mode)) {
      declarations.push([name, token.values[mode] as string]);
    }
  }
  return declarations;
}

/** The artboard holding node `nodeId` (itself if it is one): its ancestor whose parent is a page. */
export function artboardOf(doc: Document, nodeId: NodeId): NodeId {
  let id = nodeId;
  // Bounded: a valid document has no cycle, and the walk never runs longer than its node count.
  const limit = Object.keys(doc.relations).length;
  for (let steps = 0; steps <= limit; steps++) {
    if (!Object.hasOwn(doc.relations, id)) return id;
    const { parent } = doc.relations[id] as { parent: string };
    if (!Object.hasOwn(doc.nodes, parent)) return id;
    id = parent;
  }
  return id;
}

/**
 * The artboards holding `ids`, each once, in order: an agent's working marks are kept on them, so
 * deleting or replacing the node marked leaves its artboard marked.
 */
export function artboardsOf(doc: Document, ids: readonly NodeId[]): NodeId[] {
  const there = ids.filter((id) => Object.hasOwn(doc.nodes, id));
  return [...new Set(there.map((id) => artboardOf(doc, id)))];
}

export type RenderPageResult =
  | {
      ok: true;
      html: string;
      /** The artboard the page renders: `nodeId`'s own, or `nodeId` itself. */
      artboardId: NodeId;
      /**
       * The hashes of the library's images the artboard shows, each once, sorted: all the page may
       * load of it.
       */
      assets: string[];
    }
  | {
      ok: false;
      reason: "unknown-node" | "unknown-mode";
      message: string;
      unknownIds?: string[];
    };

/**
 * A complete HTML document that renders the artboard holding `nodeId` exactly as the scene does,
 * for the hidden render window. It is not the round-trip export (`exportHtml`): each element has
 * the scene's attributes, no more (its node ID as `data-od-id`, its style with `HIDDEN_STYLE` when
 * hidden, an Image's `src` and empty `alt`, an Svg's root attributes from its markup with its IDs
 * scoped by `svgIdPrefix`), and the artboard sits in the scene's slot under the scene's root, which
 * carries the tokens as custom properties (`tokens: "var"`, the default). With `tokens:
 * "resolved"`, each `var(--name)` value is replaced with the token's value and the root carries no
 * token. Token values are those of `mode`, the first mode by default (`unknown-mode` for a mode
 * the document does not have). `body` has no margin. No script; the one stylesheet is the app's
 * font faces (`FONT_STYLESHEET_PATH`): everything else is in `style` attributes. Never throws on an
 * unknown node. `alone`: only `nodeId` and what it holds are painted (`aloneIn`).
 */
export function exportRenderPage(
  doc: Document,
  nodeId: NodeId,
  options: ExportHtmlOptions & { alone?: boolean } = {},
): RenderPageResult {
  const missing = unreadNodes(doc, [{ id: nodeId }]);
  if (missing !== undefined) return missing;
  if (options.mode !== undefined) {
    const shown = documentInMode(doc, options.mode);
    if (shown === undefined) return unknownMode(doc, options.mode);
    doc = shown;
  }
  const artboardId = artboardOf(doc, nodeId);
  const children = childrenIndex(doc);
  const painted = options.alone === true ? aloneIn(doc, nodeId, children) : doc;
  const artboard = renderArtboard(painted, artboardId, options.tokens === "resolved", children);
  const slot = slotted(artboard);
  const html = renderPage(doc, [slot], options.tokens === "resolved");
  return { ok: true, html, artboardId, assets: artboardAssets(doc, artboardId, children) };
}

/**
 * `doc` with nothing of the artboard of `nodeId` painted but that node and what it holds, all laid
 * out as before: the background and the neighbors of a node are no part of its file.
 */
function aloneIn(doc: Document, nodeId: NodeId, children: Children): Document {
  const artboardId = artboardOf(doc, nodeId);
  if (artboardId === nodeId) return doc;
  let shown: string | undefined;
  for (let id: ParentId | undefined = nodeId; id !== undefined && shown === undefined;) {
    shown = doc.nodes[id]?.styles.visibility;
    id = doc.relations[id]?.parent;
  }
  const nodes = { ...doc.nodes };
  const show = (id: NodeId, visibility?: string) => {
    const node = nodes[id];
    if (node === undefined) return;
    const { visibility: _, ...styles } = node.styles;
    nodes[id] = { ...node, styles: visibility === undefined ? styles : { ...styles, visibility } };
  };
  const own = new Set(getDescendants(doc, nodeId, children));
  // One that says it is visible would show in what hides it.
  for (const id of getDescendants(doc, artboardId, children)) {
    if (!own.has(id) && nodes[id]?.styles.visibility !== undefined) show(id);
  }
  show(artboardId, "hidden");
  show(nodeId, shown ?? "visible");
  return { ...doc, nodes };
}

/** What the slot of artboard `id` has for `data-od-id` in `exportArtboardsPage`: no node's ID. */
export const slotId = (id: NodeId): string => `slot:${id}`;

/**
 * The page of `exportRenderPage` with several artboards, in a row, each in its own slot, which
 * `slotId` finds: they lay out as each would alone, so one render measures them all. `ids` must be
 * artboards of `doc`.
 */
export function exportArtboardsPage(
  doc: Document,
  ids: readonly NodeId[],
): { html: string; assets: string[] } {
  const children = childrenIndex(doc);
  const assets = new Set(ids.flatMap((id) => artboardAssets(doc, id, children)));
  const slots = Array.from(artboardMarkups(doc, ids), ([id, markup]) => slotted(markup, id));
  return { html: renderPage(doc, slots, false), assets: [...assets].toSorted() };
}

/** A sheet of `exportPrintPage`: what has these for `data-od-id`, which are no node's IDs. */
export type PrintSheet = {
  nodeId: NodeId;
  /** The sheet itself, to be given the size of the node. */
  sheet: string;
  /** What it holds, to be moved until the node is in its corner. */
  content: string;
};

/**
 * The page of `exportRenderPage` for each node of `nodeIds`, alone, one above the other, each in a sheet of
 * its own: what prints them has yet to cut each sheet to its node. The same node or artboard may
 * come several times. `title` is what it is told to be called: Chrome writes the page's address
 * otherwise. Fails as `exportRenderPage`, and never throws.
 */
export function exportPrintPage(
  doc: Document,
  nodeIds: readonly NodeId[],
  { mode, title }: Pick<ExportHtmlOptions, "mode"> & { title: string },
):
  | { ok: true; html: string; sheets: PrintSheet[]; assets: string[] }
  | Extract<RenderPageResult, { ok: false }> {
  const missing = unreadNodes(
    doc,
    nodeIds.map((id) => ({ id })),
  );
  if (missing !== undefined) return missing;
  if (mode !== undefined) {
    const shown = documentInMode(doc, mode);
    if (shown === undefined) return unknownMode(doc, mode);
    doc = shown;
  }
  const children = childrenIndex(doc);
  const boards = nodeIds.map((id) => artboardOf(doc, id));
  const assets = new Set(boards.flatMap((id) => artboardAssets(doc, id, children)));
  const sheets = nodeIds.map((nodeId, i): PrintSheet => ({
    nodeId,
    sheet: `sheet:${i}`,
    content: `content:${i}`,
  }));
  const root = rootOf(doc, false);
  const body = sheets.map(({ sheet, content }, i) => {
    const artboard = slotted(
      renderArtboard(
        aloneIn(doc, nodeIds[i] as NodeId, children),
        boards[i] as NodeId,
        false,
        children,
        `s${i}-`,
      ),
    );
    return (
      `<div ${NODE_ID_ATTRIBUTE}="${sheet}"><div ${NODE_ID_ATTRIBUTE}="${content}">` +
      `${root}${artboard}</div></div></div>`
    );
  });
  return { ok: true, html: pageOf(body.join(""), title), sheets, assets: [...assets].toSorted() };
}

/** What Chrome leaves out of a PDF, or paints as if it were not set, without a word. */
const NOT_IN_PDF: readonly { property: string; lost(value: string): boolean }[] = [
  {
    property: "backdrop-filter",
    lost: (value) => !["none", "initial", "unset", "revert", "revert-layer"].includes(value),
  },
  { property: "mix-blend-mode", lost: (value) => value === "plus-lighter" },
];

/**
 * The nodes that a PDF of `nodeIds` does not paint as the canvas does, by the property it lacks. All
 * these properties are about what is behind a node: of those exported themselves, nothing is.
 */
export function notInPdf(
  doc: Document,
  nodeIds: readonly NodeId[],
): { property: string; nodeIds: NodeId[] }[] {
  const children = childrenIndex(doc);
  const painted = new Set<NodeId>();
  const collect = (id: NodeId) => {
    for (const child of children.get(id) ?? []) {
      if (doc.nodes[child]?.hidden === true) continue;
      painted.add(child);
      collect(child);
    }
  };
  for (const id of new Set(nodeIds)) collect(id);
  return NOT_IN_PDF.flatMap(({ property, lost }) => {
    const having = [...painted].filter((id) => {
      const value = doc.nodes[id]?.styles[property];
      return value !== undefined && lost(value);
    });
    return having.length === 0 ? [] : [{ property, nodeIds: having }];
  });
}

/**
 * What a render page holds of each of the nodes `ids`, itself and all in it: with the tokens, all
 * its layout depends on in the document.
 */
export function artboardMarkups(doc: Document, ids: readonly NodeId[]): Map<NodeId, string> {
  const children = childrenIndex(doc);
  return new Map(ids.map((id) => [id, renderArtboard(doc, id, false, children)]));
}

function slotted(artboard: string, id?: NodeId): string {
  const named = id === undefined ? "" : ` ${NODE_ID_ATTRIBUTE}="${escapeAttribute(slotId(id))}"`;
  return `<div${named} style="${ARTBOARD_SLOT_STYLE}">${artboard}</div>`;
}

function renderPage(doc: Document, slots: readonly string[], resolve: boolean): string {
  return pageOf(`${rootOf(doc, resolve)}${slots.join("")}</div>`);
}

/** The opening tag of the root of the artboards, with the tokens. */
function rootOf(doc: Document, resolve: boolean): string {
  let rootStyle = SCENE_ROOT_STYLE;
  if (!resolve) {
    for (const [name, value] of tokenDeclarations(doc)) rootStyle += `; ${name}: ${value}`;
  }
  return `<div style="${escapeAttribute(rootStyle)}">`;
}

function pageOf(body: string, title?: string): string {
  const named = title === undefined ? "" : `<title>${escapeText(title)}</title>`;
  return (
    `<!doctype html><html><head><meta charset="utf-8">${named}` +
    `<link rel="stylesheet" href="${FONT_STYLESHEET_PATH}"></head><body style="margin: 0">` +
    `${body}</body></html>`
  );
}

/** The children of every node of a document (`childrenIndex`), read once for several artboards. */
type Children = ReadonlyMap<ParentId, readonly NodeId[]>;

/** `sheetPrefix`: before the IDs of an Svg, for a page that shows the artboard more than once. */
function renderArtboard(
  doc: Document,
  artboardId: NodeId,
  resolve: boolean,
  children: Children,
  sheetPrefix = "",
): string {
  const writer: ElementWriter = {
    openTag: (id, node, markupAttributes) => renderTag(doc, id, node, resolve, markupAttributes),
    rangeStyles: (styles) => (resolve ? resolveStyles(doc, styles) : styles),
    svg: (id, node) => {
      // The stored markup is canonical (`validateDocument` checks it): it always parses. Should it
      // not, the element is left empty, as the scene leaves it.
      const tree = parseSvg(node.markup);
      if (tree === undefined) return { attributes: "", content: "" };
      return splitSvg(serializeSvg(scopeSvgIds(tree, sheetPrefix + svgIdPrefix(id))));
    },
  };
  return writeSubtree(doc, artboardId, writer, children);
}

/** The hashes of the images of the library that artboard `id` and what it holds show. */
function artboardAssets(doc: Document, id: NodeId, children: Children): string[] {
  const hashes = new Set<string>();
  for (const each of [id, ...getDescendants(doc, id, children)]) {
    const node = doc.nodes[each];
    if (node === undefined) continue;
    const references = backgroundAssetReferences(node);
    if (node.type === "Image") references.push(node.src);
    for (const reference of references) {
      const hash = assetHash(reference);
      if (hash !== undefined) hashes.add(hash);
    }
  }
  return [...hashes].toSorted();
}

function renderTag(
  doc: Document,
  id: NodeId,
  node: Node,
  resolve: boolean,
  markupAttributes: string,
): string {
  // Node IDs are letters, digits and `-`: escaped anyway.
  let tag = `<${node.tag} ${NODE_ID_ATTRIBUTE}="${escapeAttribute(id)}"`;
  if (node.type === "Image") tag += ` src="${escapeAttribute(node.src)}" alt=""`;
  tag += markupAttributes;
  const style = renderedStyle(resolve ? resolveStyles(doc, node.styles) : node.styles, node.hidden);
  if (style !== "") tag += ` style="${escapeAttribute(style)}"`;
  return `${tag}>`;
}
