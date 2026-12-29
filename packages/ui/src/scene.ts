import {
  CANVAS_ROOT_STYLE,
  canvasSlotStyle,
  childrenIndex,
  type Document,
  documentInMode,
  firstMode,
  getPages,
  type Node,
  type NodeId,
  type PageId,
  type ParentId,
  serializeInlineStyle,
  type TextNode,
  textSegments,
  NODE_ID_ATTRIBUTE,
  type Patch,
  parseColor,
  parseSvg,
  renderedStyle,
  resolveStyles,
  scopeSvgIds,
  SVG_NAMESPACE,
  type SvgElement,
  XML_NAMESPACE,
  XML_SPACE,
  svgIdPrefix,
  tokenDeclarations,
} from "@opendesign/core";
import type { Rect } from "./camera.ts";
import { CULLING_MIN_NODES, sizeBucket } from "./culling.ts";
import { imageUrl, type ResourceUrls, SERVER_RESOURCES, stylesWithUrls } from "./resources.ts";

export { svgIdPrefix };

/**
 * The document as real DOM: one element per node, with the node's tag, its styles as the `style`
 * attribute, its text or an Image's `src` (and an empty `alt`), under an inert root that no editor
 * CSS reaches, but for the placeholder of a missing image (`MISSING_IMAGE_ATTRIBUTE`). What lies
 * under an artboard's see-through parts does not follow the editor either (`placePlates`): a
 * design looks the same in the light and the dark appearance. An Svg node
 * is an `svg` element in the SVG namespace, built from its stored markup with its IDs scoped
 * (`svgIdPrefix`). The scene reads the live document it was given; the session changes it, then
 * hands each change's patches to the scene.
 */
export type Scene = {
  /**
   * Brings the DOM in line with the document after one change (a command, an undo, a redo), whose
   * patches the document already contains. Only the elements the batch concerns are touched.
   * Returns what the change may have moved: the nodes it touched, or `all` (tokens, pages).
   */
  applyPatches(patches: readonly Patch[]): SceneChange;
  /** Shows page `pageId`. Ignored if the document has no such page. */
  showPage(pageId: PageId): void;
  /** The page shown, or `null` when the document has none. */
  shownPage(): PageId | null;
  /**
   * Shows the tokens' values of mode `mode` (view state, never saved). Ignored if the document has
   * no such mode.
   */
  showMode(mode: string): void;
  /** The token mode shown: the first mode until another is chosen. */
  shownMode(): string;
  /** The element of each mounted node of the shown page, by ID. */
  elements(): ReadonlyMap<NodeId, Element>;
  /** Node `id`'s element, `undefined` while it is not mounted. */
  element(id: NodeId): Element | undefined;
  /**
   * True while the shown page is culled: it had `cullingFrom` nodes or more when shown, or reached
   * that many since. Then only the artboards `mount` asked for are in the DOM; otherwise all are.
   */
  culling(): boolean;
  /** The artboards of the shown page, in order. */
  artboards(): readonly NodeId[];
  /** True when artboard `id`'s nodes are in the DOM. */
  isMounted(id: NodeId): boolean;
  /** The nodes of artboard `id`, itself included. */
  nodeCount(id: NodeId): number;
  /** The artboard of the shown page that holds node `id` (itself for an artboard), or `null`. */
  artboardOf(id: NodeId): NodeId | null;
  /** The elements of artboard `id`'s nodes, by ID: none while it is not mounted. */
  elementsOf(id: NodeId): ReadonlyMap<NodeId, Element>;
  /** Puts artboard `id`'s nodes in the DOM, built from the document as it is now. */
  mount(id: NodeId): void;
  /**
   * Takes artboard `id`'s nodes out of the DOM. Its slot keeps a placeholder of `box`'s size (none
   * for `null`), so the page still shows where it is.
   */
  unmount(id: NodeId, box: Rect | null): void;
  /**
   * Asks again for the images that did not load. A browser never does by itself, and does not tell
   * of a background: those are all asked again, which costs nothing for one it has.
   */
  reloadImages(): void;
  /** Turns culling on from `nodes` nodes on the page (0: always), and builds the page again. */
  setCullingFrom(nodes: number): void;
  /**
   * Marks each element of artboard `id` with the size bucket of its box (`SIZE_ATTRIBUTE`), for
   * the level of detail, no smaller than what it holds; a node of `exempt` (the selection) and its
   * ancestors get no mark: it never hides.
   */
  markSizes(id: NodeId, boxes: ReadonlyMap<NodeId, Rect>, exempt: ReadonlySet<NodeId>): void;
  /**
   * True when turning off the shown page's filters moves nothing: no node with a `filter` or a
   * `backdrop-filter`, not positioned itself, holds an absolutely positioned node, whose containing
   * block it would stop being.
   */
  filtersRemovable(): boolean;
  /**
   * Puts a plate (`PLATE_CLASS`) under each artboard the canvas may show through, where its box of
   * `boxes` is: the box drawn, transforms included.
   */
  placePlates(boxes: ReadonlyMap<NodeId, Rect>): void;
  /** The area the scene is seen through: it clips the scene and takes the pointer. */
  readonly viewport: HTMLElement;
  /** The camera container: the scene root's parent, the one element the camera transforms. */
  readonly layer: HTMLElement;
  /** Removes everything the scene added to its container. */
  destroy(): void;
};

export type SceneOptions = {
  /** Called after the shown page changes, once the scene was created. */
  onPageShown?: (pageId: PageId | null) => void;
  /**
   * Called after the shown mode changes because the document changed (the mode renamed, or gone
   * and the first mode shown instead), not after `showMode`.
   */
  onModeShown?: (mode: string) => void;
  /** Nodes on the shown page from which culling is on: `CULLING_MIN_NODES` by default. */
  cullingFrom?: number;
  /** Where the images load from: the app's own scheme by default. */
  resources?: ResourceUrls;
};

/** What a change may have moved: the nodes it touched, or everything. */
export type SceneChange = { all: boolean; touched: ReadonlySet<NodeId> };

/** On a culled artboard's slot, the placeholder that shows where it is while unmounted. */
export const PLACEHOLDER_ATTRIBUTE = "data-od-placeholder";
/**
 * The size bucket of a mounted node's box (`sizeBucket`), while the page is culled: the editor's
 * stylesheet hides the nodes whose bucket is at most the camera's LOD level.
 */
export const SIZE_ATTRIBUTE = "data-od-size";

/**
 * The class of a plate: the light canvas, painted under an artboard the canvas may show through,
 * whatever the appearance (#185). The others have none: it could show at their edges.
 */
export const PLATE_CLASS = "od-plate";

/** Of the filters `core` accepts, those that may let through what an opaque box hides. */
const SEE_THROUGH_FILTERS = /\b(?:opacity|blur|url)\(/i;

/** True for resolved styles with which an artboard surely hides all that is behind its box. */
function hidesCanvas(styles: Readonly<Record<string, string>>): boolean {
  const value = (property: string, initial: string) => styles[property] ?? initial;
  const opacity = value("opacity", "1");
  return (
    parseColor(value("background-color", "transparent"))?.a === 1 &&
    value("background-clip", "border-box")
      .split(",")
      .every((clip) => clip.trim() === "border-box") &&
    Number.parseFloat(opacity) / (opacity.endsWith("%") ? 100 : 1) >= 1 &&
    value("clip-path", "none") === "none" &&
    !SEE_THROUGH_FILTERS.test(value("filter", "none")) &&
    value("mix-blend-mode", "normal") === "normal" &&
    value("visibility", "visible") === "visible"
  );
}

/**
 * Set on an Image's element while its source fails to load (an image missing from the library),
 * cleared by a later successful load. The editor's stylesheet draws a placeholder on it. Its value
 * is `unsized` while the node lacks a `width` or a `height` style (or one is `auto`): Chrome lays
 * out such a broken image at 0×0, so the placeholder gives it a size. Otherwise it is empty, and the
 * placeholder only paints, so the box stays the exported HTML's.
 */
export const MISSING_IMAGE_ATTRIBUTE = "data-od-missing";

/** The value of `MISSING_IMAGE_ATTRIBUTE` for an image with these styles. */
function missingValue(styles: Readonly<Record<string, string>>): string {
  return isSet(styles.width) && isSet(styles.height) ? "" : "unsized";
}

/** A length style that Chrome counts as specified for a broken image: present and not `auto`. */
function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "auto";
}

/** True for styles with a `filter` or a `backdrop-filter` other than `none`. */
function filtered(styles: Readonly<Record<string, string>>): boolean {
  return [styles.filter, styles["backdrop-filter"]].some(
    (value) => value !== undefined && value !== "none",
  );
}

/** The element of a node: an HTML element, or an `svg` in the SVG namespace for an Svg node. */
type NodeElement = HTMLElement | SVGSVGElement;

type Mounted = {
  element: NodeElement;
  /** What the element shows, as the document says it, to skip unchanged writes. */
  tag: string;
  style: string;
  /** A Text's content (`textKey`), `null` for other nodes. */
  text: string | null;
  /** An Image's source, `null` for other nodes. */
  src: string | null;
  /** An Svg's markup, `null` for other nodes. */
  markup: string | null;
  /** The root attributes the markup set on an Svg's element, removed when the markup changes. */
  markupAttributes: string[];
  /** The size bucket of its last box (`markSizes`), and the one its element carries. */
  bucket: number | null;
  marked: number | null;
};

export function createScene(
  container: HTMLElement,
  doc: Document,
  options: SceneOptions = {},
): Scene {
  const dom = container.ownerDocument;
  const resources = options.resources ?? SERVER_RESOURCES;

  const viewport = dom.createElement("div");
  viewport.className = "od-viewport";
  const layer = dom.createElement("div");
  layer.className = "od-camera";
  const root = dom.createElement("div");
  root.setAttribute("style", CANVAS_ROOT_STYLE);
  root.setAttribute("inert", "");
  const empty = dom.createElement("p");
  empty.className = "od-scene-empty";
  empty.textContent = "This document has no page.";
  layer.append(root);
  viewport.append(layer, empty);
  container.append(viewport);

  const mounted = new Map<NodeId, Mounted>();
  /** The slot of each artboard of the shown page. */
  const slots = new Map<NodeId, HTMLElement>();
  /** The artboards of the shown page the canvas may show through, some gone since. */
  const seeThrough = new Set<NodeId>();
  /** The plate under each of them, where it was last placed. */
  const plates = new Map<NodeId, HTMLElement>();
  /** Token values currently set on the root. */
  const tokenValues = new Map<string, string>();
  let shown: PageId | null = null;
  /** The token mode shown, and the document's modes when it was last checked. */
  let mode = firstMode(doc.tokens);
  let modes = [...doc.tokens.modes];

  let cullingFrom = options.cullingFrom ?? CULLING_MIN_NODES;
  /** True while the shown page is culled. */
  let culling = false;
  /** The artboards of the shown page taken out of the DOM (or never put in) while it is culled. */
  const unmounted = new Set<NodeId>();
  /** The document's children of each parent, until the next change. */
  let childrenCache: Map<ParentId, NodeId[]> | null = null;
  const getIndex = () => (childrenCache ??= childrenIndex(doc));
  /** The nodes of each artboard of the shown page, until the next change of structure. */
  let counts: Map<NodeId, number> | null = null;
  /** `filtersRemovable`, until the next change. */
  let filtersSafe: boolean | null = null;

  /** False while the scene is built: the first page shown is not reported. */
  let ready = false;
  syncTokens();
  mountPage(getPages(doc)[0] ?? null);
  ready = true;

  function showPage(pageId: PageId): void {
    if (!Object.hasOwn(doc.pages, pageId) || pageId === shown) return;
    mountPage(pageId);
  }

  /**
   * Builds the whole page from scratch: on open and when the shown page changes. A culled page
   * starts with every artboard unmounted, in an empty slot: they are mounted as the editor asks.
   */
  function mountPage(pageId: PageId | null): void {
    shown = pageId;
    mounted.clear();
    slots.clear();
    seeThrough.clear();
    unmounted.clear();
    counts = null;
    filtersSafe = null;
    root.replaceChildren();
    empty.hidden = pageId !== null;
    culling = pageId !== null && pageNodes() >= cullingFrom;
    if (pageId !== null) {
      const index = getIndex();
      for (const id of index.get(pageId) ?? []) {
        if (culling) {
          unmounted.add(id);
          root.append(slotOf(id, null));
        } else {
          root.append(slotOf(id, buildSubtree(id, index)));
        }
      }
    }
    if (ready) options.onPageShown?.(pageId);
  }

  function applyPatches(patches: readonly Patch[]): SceneChange {
    const touched = new Set<NodeId>();
    const moved = new Set<NodeId>();
    const createdPages: PageId[] = [];
    let pagesChanged = false;
    let tokensChanged = false;
    const modeBefore = mode;
    for (const patch of patches) {
      const { op, path } = patch;
      const [area, key] = path;
      if (area === "nodes" || area === "relations") {
        if (typeof key !== "string") continue;
        touched.add(key);
        if (area === "relations") moved.add(key);
      } else if (area === "pages") {
        pagesChanged = true;
        if (op === "add" && path.length === 2 && typeof key === "string") createdPages.push(key);
      } else if (area === "tokens") {
        tokensChanged = true;
        // One patch per change to the list of modes, in order (an undo may hold several): each
        // is followed in turn, so a rename is seen as one.
        if (key === "modes" && path.length === 2 && op !== "remove" && Array.isArray(patch.value)) {
          followModes(patch.value.filter((each): each is string => typeof each === "string"));
        }
      }
    }
    if (touched.size > 0 || pagesChanged) {
      childrenCache = null;
      filtersSafe = null;
    }
    if (moved.size > 0 || pagesChanged) counts = null;

    if (tokensChanged) {
      followModes(doc.tokens.modes);
      syncTokens();
      if (mode !== modeBefore) options.onModeShown?.(mode);
    }
    if (pagesChanged) {
      const next = nextShownPage(createdPages);
      if (next !== shown) {
        mountPage(next);
        return { all: true, touched };
      }
    }
    if (shown !== null && touched.size > 0) syncNodes(touched, moved);
    // A page that grew large enough is culled from now on: all of it is mounted, so nothing
    // changes until the editor unmounts what it does not show. It stays culled if it shrinks.
    // Every artboard is then reported changed: each is measured again, and marked for the level of
    // detail.
    const culled = !culling && shown !== null && moved.size > 0 && pageNodes() >= cullingFrom;
    if (culled) culling = true;
    return { all: tokensChanged || pagesChanged || culled, touched };
  }

  /**
   * The page to show after a change to the pages: the shown one while it exists; else, when none
   * was shown, the first page this change created; else, when it disappeared, the first page left.
   */
  function nextShownPage(createdPages: readonly PageId[]): PageId | null {
    if (shown !== null && Object.hasOwn(doc.pages, shown)) return shown;
    const order = getPages(doc);
    if (shown === null) {
      const created = new Set(createdPages);
      return order.find((id) => created.has(id)) ?? null;
    }
    return order[0] ?? null;
  }

  function syncNodes(touched: ReadonlySet<NodeId>, moved: ReadonlySet<NodeId>): void {
    const where = locator();
    // An artboard unmounted that is no longer one of the shown page (moved into another, onto
    // another page, or gone) is forgotten: its nodes belong to the artboard that holds them now,
    // and it comes back mounted. Its slot goes with the artboards' order.
    let forgotten = false;
    for (const id of unmounted) {
      const at = where(id);
      if (at.page === shown && at.artboard === id) continue;
      unmounted.delete(id);
      forgotten = true;
    }
    /** On the shown page, in an artboard that is mounted. */
    const belongs = (id: NodeId) => {
      if (!Object.hasOwn(doc.nodes, id)) return false;
      const { page, artboard } = where(id);
      return page === shown && artboard !== null && !unmounted.has(artboard);
    };

    // 1. Nodes that left the shown page, or the document, or went into an unmounted artboard: out
    // of the DOM. Their descendants that stay mounted were moved by this change, so step 4 puts
    // them back where they belong.
    for (const id of touched) {
      if (!belongs(id) && mounted.has(id)) unmount(id, belongs);
    }

    // 2. Nodes on the shown page that changed parent: out of the DOM until step 4 puts them under
    // their new parent. Moves merged in one change can swap a parent and its child, and the DOM cannot put an
    // element inside its own child.
    const parents = new Set<ParentId>(forgotten ? [shown!] : []);
    // A node that stays under the same parent is left to `reorder`, which moves the fewest.
    for (const id of moved) {
      const current = mounted.get(id);
      if (current === undefined || !belongs(id)) continue;
      const previous = domParentOf(current.element);
      if (previous !== null) parents.add(previous);
      if (previous !== doc.relations[id]!.parent) current.element.remove();
    }

    // 3. Nodes on the shown page: created, or updated in place. An unmounted artboard keeps its
    // slot, which follows its position, and its placeholder, which follows its color.
    for (const id of touched) {
      if (slots.has(id)) noteSeeThrough(id);
      if (!belongs(id)) {
        if (unmounted.has(id)) {
          paintPlaceholder(id);
          parents.add(shown!);
        }
        continue;
      }
      const current = mounted.get(id);
      if (current === undefined) {
        buildSubtree(id, getIndex());
      } else {
        update(id, current);
        if (!moved.has(id)) continue;
      }
      parents.add(doc.relations[id]!.parent);
    }

    // 4. Children put in order, for every parent whose children changed.
    for (const parent of parents) {
      if (parent === shown) orderArtboards(getIndex());
      else if (mounted.has(parent)) orderChildren(parent, getIndex());
    }
  }

  /**
   * The page a node is on and the artboard that holds it (`null` when it does not lead up to a
   * page). Memoized for one change.
   */
  function locator(): (id: NodeId) => { page: PageId | null; artboard: NodeId | null } {
    const memo = new Map<NodeId, { page: PageId | null; artboard: NodeId | null }>();
    return (start) => {
      const path: NodeId[] = [];
      let id: string = start;
      let found: { page: PageId | null; artboard: NodeId | null } = { page: null, artboard: null };
      for (;;) {
        const known = memo.get(id);
        if (known !== undefined) {
          found = known;
          break;
        }
        if (Object.hasOwn(doc.pages, id)) {
          found = { page: id, artboard: path.at(-1) ?? null };
          break;
        }
        const relation = Object.hasOwn(doc.relations, id) ? doc.relations[id] : undefined;
        if (relation === undefined || path.includes(id)) break;
        path.push(id);
        id = relation.parent;
      }
      // Below the artboard, every node of the path has the same; the artboard is its own.
      for (const visited of path) memo.set(visited, found);
      return found;
    };
  }

  /** The node or page an element sits under in the DOM, or `null` if it is detached. */
  function domParentOf(element: NodeElement): ParentId | null {
    const parent = element.parentElement;
    if (parent === null) return null;
    if (parent.parentElement === root) return shown;
    return parent.dataset.odId ?? null;
  }

  /** Removes a node's element, and forgets every element under it that leaves the page. */
  function unmount(id: NodeId, belongs: (id: NodeId) => boolean): void {
    const { element } = mounted.get(id)!;
    const slot = slots.get(id);
    if (slot !== undefined) {
      slot.remove();
      slots.delete(id);
    }
    element.remove();
    mounted.delete(id);
    for (const descendant of element.querySelectorAll<HTMLElement>("[data-od-id]")) {
      const descendantId = descendant.dataset.odId!;
      if (!belongs(descendantId)) {
        // Out of the DOM too: it may sit under a descendant that stays, and moves elsewhere.
        descendant.remove();
        mounted.delete(descendantId);
        slots.delete(descendantId);
      }
    }
  }

  /**
   * Creates the elements of a node and of its subtree, in order. A descendant that already has an
   * element (moved here by the same change) is reused, with its own subtree.
   */
  function buildSubtree(rootId: NodeId, index: Map<ParentId, NodeId[]>): NodeElement {
    const top = create(rootId);
    const stack: NodeId[] = [rootId];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      const parent = mounted.get(id)!.element;
      if (doc.nodes[id]!.type !== "Frame") continue;
      for (const child of index.get(id) ?? []) {
        const existing = mounted.get(child);
        if (existing !== undefined) {
          parent.append(existing.element);
          continue;
        }
        parent.append(create(child));
        stack.push(child);
      }
    }
    return top;
  }

  function create(id: NodeId): NodeElement {
    const node = doc.nodes[id]!;
    const entry: Mounted = {
      element: createElement(id, node),
      tag: node.tag,
      style: "",
      text: null,
      src: null,
      markup: null,
      markupAttributes: [],
      bucket: null,
      marked: null,
    };
    mounted.set(id, entry);
    writeContent(id, entry, node);
    return entry.element;
  }

  /** An empty element for node `id`: in the SVG namespace for an Svg, watched for an Image. */
  function createElement(id: NodeId, node: Node): NodeElement {
    const element =
      node.type === "Svg" ? dom.createElementNS(SVG_NAMESPACE, "svg") : dom.createElement(node.tag);
    element.setAttribute(NODE_ID_ATTRIBUTE, id);
    if (node.type === "Image") watchImage(element, () => missingValue(doc.nodes[id]?.styles ?? {}));
    return element;
  }

  function update(id: NodeId, entry: Mounted): void {
    const node = doc.nodes[id]!;
    if (entry.tag !== node.tag) {
      // No command changes a tag today; kept so the scene never shows a stale one.
      const element = createElement(id, node);
      // An image or an svg is a leaf, and an svg's content is its markup: only an HTML element
      // keeps the children of the element it replaces.
      if (node.type !== "Image" && node.type !== "Svg" && entry.markup === null) {
        // One by one: spreading a huge list of arguments overflows the call stack.
        while (entry.element.firstChild !== null) element.append(entry.element.firstChild);
      }
      entry.element.replaceWith(element);
      entry.element = element;
      entry.tag = node.tag;
      entry.style = "";
      entry.text = null;
      entry.src = null;
      entry.markup = null;
      entry.markupAttributes = [];
      entry.marked = null;
    }
    writeContent(id, entry, node);
  }

  /** The style of `node`'s element: the images it names have an address of the page. */
  function styleShown(node: Node): string {
    return renderedStyle(stylesWithUrls(resources, node.styles), node.hidden);
  }

  function writeContent(id: NodeId, entry: Mounted, node: Node): void {
    const style = renderedStyle(node.styles, node.hidden);
    if (style !== entry.style) {
      if (style === "") entry.element.removeAttribute("style");
      else entry.element.setAttribute("style", styleShown(node));
      entry.style = style;
    }
    const text = node.type === "Text" ? textKey(node) : null;
    if (text !== entry.text) {
      if (node.type === "Text") writeText(entry.element, node);
      else entry.element.textContent = "";
      entry.text = text;
    }
    // In place: the element stays the same object when an Image's source changes.
    const src = node.type === "Image" ? node.src : null;
    if (src !== entry.src) {
      if (src === null) entry.element.removeAttribute("src");
      else entry.element.setAttribute("src", imageUrl(resources, src));
      entry.src = src;
    }
    const missing = entry.element.getAttribute(MISSING_IMAGE_ATTRIBUTE);
    if (node.type === "Image" && missing !== null && missing !== missingValue(node.styles)) {
      entry.element.setAttribute(MISSING_IMAGE_ATTRIBUTE, missingValue(node.styles));
    }
    // Only a change of markup rebuilds an Svg's content: a style change leaves it in place.
    const markup = node.type === "Svg" ? node.markup : null;
    if (markup !== entry.markup) {
      writeMarkup(id, entry, markup);
      entry.markup = markup;
    }
  }

  /**
   * Gives an Svg's element the root attributes and the content of `markup`, its IDs scoped, built
   * with `createElementNS` and `setAttribute` from the parsed markup: never parsed as HTML.
   */
  function writeMarkup(id: NodeId, entry: Mounted, markup: string | null): void {
    for (const name of entry.markupAttributes) entry.element.removeAttribute(name);
    entry.markupAttributes = [];
    // The stored markup is canonical (`validateDocument` checks it): it always parses.
    const tree = markup === null ? undefined : parseSvg(markup);
    if (tree === undefined) {
      if (entry.markup !== null) entry.element.replaceChildren();
      return;
    }
    const scoped = scopeSvgIds(tree, svgIdPrefix(id));
    for (const [name, value] of scoped.attributes) {
      entry.element.setAttribute(name, value);
      entry.markupAttributes.push(name);
    }
    // Built in a fragment and placed at once; spreading the children as arguments would overflow
    // the call stack on a wide svg.
    const content = dom.createDocumentFragment();
    for (const child of scoped.children) {
      content.append(typeof child === "string" ? child : buildSvg(dom, child));
    }
    entry.element.replaceChildren(content);
  }

  function orderChildren(parentId: NodeId, index: Map<ParentId, NodeId[]>): void {
    const parent = mounted.get(parentId)!;
    if (doc.nodes[parentId]?.type !== "Frame") return;
    const children = (index.get(parentId) ?? []).map(
      (id) => mounted.get(id)?.element ?? buildSubtree(id, index),
    );
    reorder(parent.element, children);
  }

  function orderArtboards(index: Map<ParentId, NodeId[]>): void {
    const ids = index.get(shown!) ?? [];
    const wanted = new Set(ids);
    for (const [id, slot] of slots) {
      if (!wanted.has(id)) {
        slot.remove();
        slots.delete(id);
      }
    }
    const desired = ids.map((id) =>
      slotOf(id, unmounted.has(id) ? null : (mounted.get(id)?.element ?? buildSubtree(id, index))),
    );
    reorder(root, desired);
  }

  /**
   * The slot of artboard `id`, at the artboard's position, holding `element`; `null` leaves what
   * it holds (an unmounted artboard's placeholder, or nothing).
   */
  function slotOf(id: NodeId, element: NodeElement | null): HTMLElement {
    let slot = slots.get(id);
    if (slot === undefined) {
      slot = dom.createElement("div");
      slots.set(id, slot);
    }
    const style = canvasSlotStyle(doc.relations[id]?.position ?? { x: 0, y: 0 });
    if (slot.getAttribute("style") !== style) slot.setAttribute("style", style);
    noteSeeThrough(id);
    if (element !== null && element.parentElement !== slot) slot.replaceChildren(element);
    return slot;
  }

  /** Notes whether the canvas may show through artboard `id`. */
  function noteSeeThrough(id: NodeId, inMode = documentInMode(doc, mode) ?? doc): void {
    const node = doc.nodes[id];
    if (node === undefined) return;
    if (hidesCanvas(resolveStyles(inMode, node.styles))) seeThrough.delete(id);
    else seeThrough.add(id);
  }

  function placePlates(boxes: ReadonlyMap<NodeId, Rect>): void {
    for (const [id, plate] of plates) {
      if (seeThrough.has(id) && slots.has(id) && boxes.has(id)) continue;
      plate.remove();
      plates.delete(id);
    }
    for (const id of seeThrough) {
      const box = slots.has(id) ? boxes.get(id) : undefined;
      if (box === undefined) continue;
      let plate = plates.get(id);
      if (plate === undefined) {
        plate = dom.createElement("div");
        plate.className = PLATE_CLASS;
        plates.set(id, plate);
        layer.append(plate);
      }
      const { x, y, width, height } = box;
      const style = `left: ${x}px; top: ${y}px; width: ${width}px; height: ${height}px`;
      if (plate.getAttribute("style") !== style) plate.setAttribute("style", style);
    }
  }

  /** The nodes on the shown page. */
  function pageNodes(): number {
    let total = 0;
    for (const count of artboardCounts().values()) total += count;
    return total;
  }

  function artboardCounts(): Map<NodeId, number> {
    if (counts !== null) return counts;
    counts = new Map();
    const index = getIndex();
    for (const artboard of shown === null ? [] : (index.get(shown) ?? [])) {
      let count = 0;
      const stack = [artboard];
      for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
        count++;
        for (const child of index.get(id) ?? []) stack.push(child);
      }
      counts.set(artboard, count);
    }
    return counts;
  }

  function mountArtboard(id: NodeId): void {
    if (!unmounted.has(id) || shown === null || doc.relations[id]?.parent !== shown) return;
    unmounted.delete(id);
    slots.get(id)?.replaceChildren();
    slotOf(id, buildSubtree(id, getIndex()));
  }

  function unmountArtboard(id: NodeId, box: Rect | null): void {
    const entry = mounted.get(id);
    const slot = slots.get(id);
    if (entry === undefined || slot === undefined || !culling) return;
    unmounted.add(id);
    mounted.delete(id);
    for (const element of entry.element.querySelectorAll("[data-od-id]")) {
      mounted.delete(element.getAttribute(NODE_ID_ATTRIBUTE)!);
    }
    if (box === null) {
      slot.replaceChildren();
      return;
    }
    const placeholder = dom.createElement("div");
    placeholder.setAttribute(PLACEHOLDER_ATTRIBUTE, "");
    placeholder.style.width = `${box.width}px`;
    placeholder.style.height = `${box.height}px`;
    slot.replaceChildren(placeholder);
    paintPlaceholder(id);
  }

  /** Gives an unmounted artboard's placeholder the artboard's background color. */
  function paintPlaceholder(id: NodeId): void {
    const placeholder = slots.get(id)?.firstElementChild as HTMLElement | null | undefined;
    if (placeholder?.hasAttribute(PLACEHOLDER_ATTRIBUTE) !== true) return;
    // A stored value, so a valid one; `setProperty` ignores anything else.
    const color = doc.nodes[id]?.styles["background-color"] ?? "";
    if (placeholder.style.getPropertyValue("background-color") !== color) {
      placeholder.style.setProperty("background-color", color);
    }
  }

  function elementsOf(id: NodeId): Map<NodeId, Element> {
    const elements = new Map<NodeId, Element>();
    const entry = unmounted.has(id) ? undefined : mounted.get(id);
    if (entry === undefined) return elements;
    elements.set(id, entry.element);
    for (const element of entry.element.querySelectorAll("[data-od-id]")) {
      const nodeId = element.getAttribute(NODE_ID_ATTRIBUTE)!;
      if (mounted.has(nodeId)) elements.set(nodeId, element);
    }
    return elements;
  }

  function markSizes(
    id: NodeId,
    boxes: ReadonlyMap<NodeId, Rect>,
    exempt: ReadonlySet<NodeId>,
  ): void {
    // `visibility` is inherited: a node hidden hides all it holds, so it is marked no smaller than
    // the largest of them (overflowing, or positioned out of it), and an exempt node, which never
    // hides, keeps its ancestors from hiding. Tree order, backwards: what a node holds comes first.
    const order = [...elementsOf(id).keys()];
    /** The largest mark of what each node holds; `Infinity` when one never hides. */
    const held = new Map<NodeId, number>();
    for (let i = order.length - 1; i >= 0; i--) {
      const nodeId = order[i]!;
      const entry = mounted.get(nodeId)!;
      const box = boxes.get(nodeId);
      entry.bucket = box === undefined ? null : sizeBucket(box);
      // Not rendered: nothing of it shows, and nothing it holds either.
      let marked: number | null = null;
      if (box !== undefined) {
        const own = exempt.has(nodeId) || entry.bucket === null ? Infinity : entry.bucket;
        const largest = Math.max(own, held.get(nodeId) ?? -Infinity);
        const parent = doc.relations[nodeId]?.parent;
        if (parent !== undefined)
          held.set(parent, Math.max(held.get(parent) ?? -Infinity, largest));
        marked = largest === Infinity ? null : largest;
      }
      if (marked === entry.marked) continue;
      if (marked === null) entry.element.removeAttribute(SIZE_ATTRIBUTE);
      else entry.element.setAttribute(SIZE_ATTRIBUTE, String(marked));
      entry.marked = marked;
    }
  }

  function filtersRemovable(): boolean {
    if (filtersSafe !== null) return filtersSafe;
    filtersSafe = true;
    const index = getIndex();
    // Each node with whether a node above it is filtered and not positioned.
    const stack: [NodeId, boolean][] = (shown === null ? [] : (index.get(shown) ?? [])).map(
      (id) => [id, false],
    );
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      const [id, under] = item;
      const styles = doc.nodes[id]?.styles ?? {};
      const position = styles.position;
      if (under && position === "absolute") {
        filtersSafe = false;
        break;
      }
      const positioned = position === "relative" || position === "absolute";
      const below = under || (filtered(styles) && !positioned);
      for (const child of index.get(id) ?? []) stack.push([child, below]);
    }
    return filtersSafe;
  }

  /**
   * Keeps the shown mode in line with the modes `now`, after the modes last followed: a renamed
   * mode (another name at its place, as many modes as before) is followed; a mode gone gives way to
   * the first mode.
   */
  function followModes(now: readonly string[]): void {
    const before = modes;
    modes = [...now];
    if (now.includes(mode)) return;
    const at = before.indexOf(mode);
    const renamed =
      now.length === before.length && at !== -1 && !before.includes(now[at] as string);
    mode = renamed ? (now[at] as string) : (now[0] ?? firstMode(doc.tokens));
  }

  function showMode(next: string): void {
    if (next === mode || !doc.tokens.modes.includes(next)) return;
    mode = next;
    syncTokens();
  }

  function syncTokens(): void {
    const wanted = new Map(tokenDeclarations(doc, mode));
    for (const name of tokenValues.keys()) {
      if (!wanted.has(name)) {
        root.style.removeProperty(name);
        tokenValues.delete(name);
      }
    }
    for (const [name, value] of wanted) {
      if (tokenValues.get(name) === value) continue;
      root.style.setProperty(name, value);
      tokenValues.set(name, value);
    }
    // A background may be a token.
    const inMode = documentInMode(doc, mode) ?? doc;
    for (const id of slots.keys()) noteSeeThrough(id, inMode);
  }

  return {
    applyPatches,
    showPage,
    shownPage: () => shown,
    showMode,
    shownMode: () => mode,
    elements: () => new Map(Array.from(mounted, ([id, entry]) => [id, entry.element])),
    element: (id) => mounted.get(id)?.element,
    culling: () => culling,
    artboards: () => (shown === null ? [] : (getIndex().get(shown) ?? [])),
    isMounted: (id) => mounted.has(id) && slots.has(id),
    nodeCount: (id) => artboardCounts().get(id) ?? 0,
    artboardOf(id) {
      const { page, artboard } = locator()(id);
      return page === shown ? artboard : null;
    },
    elementsOf,
    mount: mountArtboard,
    unmount: unmountArtboard,
    setCullingFrom(nodes) {
      cullingFrom = nodes;
      const page = shown;
      // Built again without telling: the page shown is the same.
      ready = false;
      mountPage(page);
      ready = true;
    },
    markSizes,
    filtersRemovable,
    placePlates,
    viewport,
    layer,
    reloadImages() {
      for (const [id, { element }] of mounted) {
        const node = doc.nodes[id];
        if (node === undefined) continue;
        if (node.type === "Image" && element.hasAttribute(MISSING_IMAGE_ATTRIBUTE)) {
          element.setAttribute("src", imageUrl(resources, node.src));
        }
        if (stylesWithUrls(resources, node.styles) === node.styles) continue;
        // Set to what it is already, a style asks for nothing.
        element.removeAttribute("style");
        element.setAttribute("style", styleShown(node));
      }
    },
    destroy() {
      viewport.remove();
      mounted.clear();
      slots.clear();
    },
  };
}

/**
 * Gives an Image's element its empty `alt`, marks it when its source fails to load (with the value
 * `missing` gives then), so the placeholder shows, and unmarks it once a source loads.
 */
function watchImage(element: NodeElement, missing: () => string): void {
  element.setAttribute("alt", "");
  element.addEventListener("error", () => element.setAttribute(MISSING_IMAGE_ATTRIBUTE, missing()));
  element.addEventListener("load", () => element.removeAttribute(MISSING_IMAGE_ATTRIBUTE));
}

/** The SVG elements of a sanitized tree, built in the SVG namespace without recursion. */
function buildSvg(dom: globalThis.Document, tree: SvgElement): SVGElement {
  const top = svgElement(dom, tree);
  const stack: [SvgElement, SVGElement][] = [[tree, top]];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [source, built] = item;
    for (const child of source.children) {
      if (typeof child === "string") {
        built.append(child);
        continue;
      }
      const childBuilt = svgElement(dom, child);
      built.append(childBuilt);
      stack.push([child, childBuilt]);
    }
  }
  return top;
}

/** What a Text shows, as one string: equal for two that render the same content. */
function textKey(node: TextNode): string {
  return node.ranges === undefined ? node.text : `${node.text}\u0000${JSON.stringify(node.ranges)}`;
}

/**
 * A Text's content as the export writes it (`textContent` of core): its text, each line break a
 * `<br>`, each range a `span` with its styles, built as DOM, never parsed as HTML.
 */
function writeText(element: NodeElement, node: TextNode): void {
  const dom = element.ownerDocument;
  const out: globalThis.Node[] = [];
  const lines = (into: globalThis.Node[], text: string) => {
    for (const [i, line] of text.split("\n").entries()) {
      if (i > 0) into.push(dom.createElement("br"));
      if (line !== "") into.push(dom.createTextNode(line));
    }
  };
  if (node.ranges === undefined) lines(out, node.text);
  else {
    for (const { start, end, styles } of textSegments({ text: node.text, ranges: node.ranges })) {
      const part = node.text.slice(start, end);
      if (Object.keys(styles).length === 0) {
        lines(out, part);
        continue;
      }
      const span = dom.createElement("span");
      span.setAttribute("style", serializeInlineStyle(styles));
      const inside: globalThis.Node[] = [];
      lines(inside, part);
      span.append(...inside);
      out.push(span);
    }
  }
  element.replaceChildren(...out);
}

/** One SVG element with its attributes and nothing in it. */
function svgElement(dom: globalThis.Document, element: SvgElement): SVGElement {
  const built = dom.createElementNS(SVG_NAMESPACE, element.name);
  for (const [name, value] of element.attributes) {
    // As the parser of the export's HTML reads it; the root never has one.
    if (name === XML_SPACE) built.setAttributeNS(XML_NAMESPACE, name, value);
    else built.setAttribute(name, value);
  }
  return built;
}

/**
 * Makes `parent`'s element children exactly `desired`, in order, with the fewest moves: elements
 * not wanted are removed, and the longest run already in order stays where it is.
 */
export function reorder(parent: Element, desired: readonly Element[]): void {
  const wanted = new Set(desired);
  for (const child of Array.from(parent.children)) if (!wanted.has(child)) child.remove();
  const position = new Map<Element, number>();
  Array.from(parent.children).forEach((child, i) => position.set(child, i));
  const stay = longestIncreasing(desired.map((element) => position.get(element) ?? -1));
  let anchor: Element | null = null;
  for (let i = desired.length - 1; i >= 0; i--) {
    const element = desired[i]!;
    if (!stay.has(i)) parent.insertBefore(element, anchor);
    anchor = element;
  }
}

/** Indices of a longest strictly increasing subsequence of `values`, ignoring negative values. */
function longestIncreasing(values: readonly number[]): Set<number> {
  const tails: number[] = []; // index in `values` of the smallest tail of each length
  const previous: number[] = Array.from({ length: values.length }, () => -1);
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value < 0) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]!]! < value) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[i] = tails[low - 1]!;
    tails[low] = i;
  }
  const result = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) result.add(i);
  return result;
}
