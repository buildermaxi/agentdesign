import {
  childrenIndex,
  type Document,
  type NodeId,
  type PageId,
  resolveStyleValue,
} from "@opendesign/core";
import {
  contains,
  containsRect,
  intersection,
  intersects,
  type Point,
  type Rect,
} from "./camera.ts";
import { clipPathRect, numberIn } from "./hit-values.ts";

/**
 * Hit-testing on measured boxes, pure: the scene stays `inert` and no DOM event says what is under
 * the pointer. Boxes are in scene coordinates.
 */

/** A node the pointer can reach, with its box and what decides its paint order and its clip. */
export type HitNode = {
  id: NodeId;
  box: Rect;
  /** `position: relative` or `absolute`: painted above the normal flow of its stacking context. */
  positioned: boolean;
  /**
   * It makes a stacking context (a `z-index` that applies, an `opacity` under 1, a transform, a
   * filter, a blend mode, a `clip-path`): it paints, whole, at its level in its parent's.
   */
  context: boolean;
  /** Its `z-index` where one applies (positioned, or a flex or grid item), `null` for `auto`. */
  zIndex: number | null;
  /** Its computed `visibility` is `visible`: it can be hit. What it holds may differ. */
  visible: boolean;
  /**
   * The rectangle around what its `clip-path` leaves (`clipPathRect`), which clips it and its
   * descendants; `null` when it has no `clip-path`, or one that cannot be read.
   */
  shape: Rect | null;
  /** Its overflow clips its descendants on that axis. */
  clipX: boolean;
  clipY: boolean;
  children: HitNode[];
};

/** One node in paint order: its box, the clip its ancestors put on it, and its ancestry. */
export type PaintEntry = {
  id: NodeId;
  box: Rect;
  /** Where it can be hit: the overlap of its ancestors' clips, or `null` when none clips it. */
  clip: Rect | null;
  /** From its artboard down to the node itself. */
  path: NodeId[];
};

const NO_CLIP: ReadonlySet<string> = new Set(["visible"]);

/** Properties whose value, other than this one, makes a stacking context. */
const CONTEXT_UNLESS: readonly (readonly [property: string, none: string])[] = Object.entries({
  transform: "none",
  translate: "none",
  rotate: "none",
  scale: "none",
  filter: "none",
  "backdrop-filter": "none",
  "mix-blend-mode": "normal",
  "clip-path": "none",
});

/** The properties `hitTrees` reads. */
const READ: ReadonlySet<string> = new Set([
  "position",
  "overflow-x",
  "overflow-y",
  "z-index",
  "visibility",
  "opacity",
  "display",
  "order",
  ...CONTEXT_UNLESS.map(([property]) => property),
]);

const LAYOUTS_ITEMS: ReadonlySet<string> = new Set(["flex", "inline-flex", "grid", "inline-grid"]);

/**
 * The artboards of page `pageId` as hit trees, in document order, read with `doc`'s tokens in
 * their first mode (pass the document in the mode shown). A hidden or locked node is left out with
 * everything inside it: neither it nor its descendants can be hit. A node with no box (not
 * mounted, or not measured) is left out the same way. The children of a flex or grid container are
 * in the order `order` gives them, the order they paint in.
 */
export function hitTrees(
  doc: Document,
  pageId: PageId,
  boxes: ReadonlyMap<NodeId, Rect>,
): HitNode[] {
  const index = childrenIndex(doc);
  type Parent = { visible: boolean; laysOutItems: boolean };
  const build = (id: NodeId, parent: Parent): [HitNode, Parent] | null => {
    const node = doc.nodes[id];
    const box = boxes.get(id);
    if (node === undefined || box === undefined || node.hidden || node.locked) return null;
    // One pass over the styles it has, few: the tree is built again after every change.
    const style: Record<string, string | undefined> = {};
    for (const property of Object.keys(node.styles)) {
      if (READ.has(property)) style[property] = styleOf(doc, node.styles, property);
    }
    const position = style.position;
    const x = style["overflow-x"];
    const y = style["overflow-y"];
    const positioned = position === "relative" || position === "absolute";
    const zIndex = positioned || parent.laysOutItems ? zIndexOf(style["z-index"]) : null;
    const { visibility } = style;
    const visible =
      visibility === "visible" ||
      (visibility !== "hidden" && visibility !== "collapse" && parent.visible);
    let context = zIndex !== null || opacityOf(style.opacity) < 1;
    for (const [property, none] of CONTEXT_UNLESS) {
      const value = style[property];
      if (value !== undefined && value !== none) context = true;
    }
    const clipPath = style["clip-path"];
    const { display } = style;
    const built: HitNode = {
      id,
      box,
      positioned,
      context,
      zIndex,
      visible,
      shape: clipPath === undefined ? null : clipPathRect(clipPath, box),
      clipX: (x !== undefined && !NO_CLIP.has(x)) || scrolls(y),
      clipY: (y !== undefined && !NO_CLIP.has(y)) || scrolls(x),
      children: [],
    };
    if (parent.laysOutItems && style.order !== undefined) orders.set(built, orderOf(style));
    return [built, { visible, laysOutItems: display !== undefined && LAYOUTS_ITEMS.has(display) }];
  };
  /** The `order` of each flex or grid item that sets one, and the lists of siblings holding one. */
  const orders = new Map<HitNode, number>();
  const toSort = new Set<HitNode[]>();
  const trees: HitNode[] = [];
  const page: Parent = { visible: true, laysOutItems: false };
  // Iterative: a deep tree cannot overflow the call stack.
  const stack: [NodeId, HitNode[], Parent][] = (index.get(pageId) ?? [])
    .map((id): [NodeId, HitNode[], Parent] => [id, trees, page])
    .toReversed();
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [id, siblings, parent] = item;
    const result = build(id, parent);
    if (result === null) continue;
    const [built, inner] = result;
    siblings.push(built);
    if (orders.has(built)) toSort.add(siblings);
    const children = index.get(id) ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push([children[i]!, built.children, inner]);
    }
  }
  // Flex and grid items paint in the order `order` gives them, stable.
  for (const siblings of toSort) {
    siblings.sort((a, b) => (orders.get(a) ?? 0) - (orders.get(b) ?? 0));
  }
  return trees;
}

/**
 * The `order` of a node with these styles, 0 when not read. An absolutely positioned child is no
 * flex or grid item: it paints as `order: 0`.
 */
function orderOf(style: Readonly<Record<string, string | undefined>>): number {
  const { order } = style;
  if (order === undefined || style.position === "absolute") return 0;
  const number = numberIn(order);
  return number === undefined ? 0 : Math.round(number);
}

/** CSS: when one axis is not `visible` or `clip`, a `visible` other axis computes to `auto`. */
function scrolls(value: string | undefined): boolean {
  return value !== undefined && !NO_CLIP.has(value) && value !== "clip";
}

/** The value of `property` in `styles`, its tokens read in the first mode of `doc`'s. */
function styleOf(
  doc: Document,
  styles: Readonly<Record<string, string>>,
  property: string,
): string | undefined {
  const value = styles[property];
  if (value === undefined || !value.includes("var(")) return value;
  return resolveStyleValue(property, value, doc.tokens);
}

/**
 * A `z-index`: `null` for `auto` or none; an integer, CSS math rounded as Chromium does, or 0 for a
 * value it cannot read.
 */
function zIndexOf(value: string | undefined): number | null {
  if (value === undefined || value === "auto") return null;
  const number = numberIn(value);
  return number === undefined ? 0 : Math.round(number);
}

/** An `opacity` as a number, 1 when not set; 0 for a value it cannot read (it may be under 1). */
function opacityOf(value: string | undefined): number {
  if (value === undefined) return 1;
  const percent = /^(-?\d*\.?\d+)%$/.exec(value.trim());
  if (percent !== null) return Number(percent[1]) / 100;
  return numberIn(value) ?? 0;
}

/**
 * Every node of `trees` that can be hit (its `visibility` visible), from the bottom of the paint
 * to its top. Within an artboard, CSS painting order without the inline layers: a stacking context
 * paints itself, then its child stacking contexts of negative `z-index`, then its normal flow in
 * tree order, then in tree order its positioned descendants (`z-index: auto`, each with the normal
 * flow it holds) and its child stacking contexts of `z-index` 0 or none, then those of positive
 * `z-index`; by `z-index`, tree order between equals. A stacking context paints whole at its level;
 * what a positioned `z-index: auto` node holds that is positioned or a stacking context stacks in
 * its parent's context. An artboard makes none of its own unless its styles do (the scene's is the
 * camera container's): a negative `z-index` in it paints under its background. Later artboards
 * paint above earlier ones.
 */
export function paintOrder(trees: readonly HitNode[]): PaintEntry[] {
  const entries: PaintEntry[] = [];
  /**
   * A node to paint: where it can be hit (the clips of its ancestors and its own shape), and its
   * path from its artboard down to it.
   */
  type Item = { node: HitNode; clip: Rect | null; path: NodeId[] };
  /**
   * A stacking context to paint (`root`: one around an artboard, which paints nothing itself), or
   * entries ready in paint order.
   */
  type Task = { context: Item; root?: true } | { entries: PaintEntry[] };
  const itemOf = (node: HitNode, outer: Rect | null, above: readonly NodeId[]): Item => ({
    node,
    clip:
      node.shape === null ? outer : outer === null ? node.shape : intersection(outer, node.shape),
    path: [...above, node.id],
  });
  const entry = ({ node, clip, path }: Item): PaintEntry => ({
    id: node.id,
    box: node.box,
    clip,
    path,
  });
  /** Its children, in tree order, under the clip it puts on them. */
  const inside = (item: Item): Item[] => {
    const clip = clipFor(item.node, item.clip);
    return item.node.children.map((node) => itemOf(node, clip, item.path));
  };
  // Iterative: deeply nested stacking contexts cannot overflow the call stack.
  const tasks: Task[] = trees
    .map((node): Task => ({ context: itemOf(node, null, []), root: true }))
    .toReversed();
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if ("entries" in task) {
      // One by one: a spread of a large bucket would overflow the call stack.
      for (const each of task.entries) entries.push(each);
      continue;
    }
    const { context, root } = task;
    const negative: { z: number; task: Task }[] = [];
    const positive: { z: number; task: Task }[] = [];
    const flow: PaintEntry[] = [];
    const layer: Task[] = [];
    // Depth first, in tree order, down to the stacking contexts it holds: each node lands at its
    // level, a node in the normal flow with the nearest positioned `z-index: auto` node holding
    // it, or with the context's own flow.
    const stack: [Item, PaintEntry[]][] = (root ? [context] : inside(context))
      .map((item): [Item, PaintEntry[]] => [item, flow])
      .toReversed();
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const [item, owner] = next;
      const { node } = item;
      if (node.context) {
        const z = node.zIndex ?? 0;
        const inner: Task = { context: item };
        if (z < 0) negative.push({ z, task: inner });
        else if (z > 0) positive.push({ z, task: inner });
        else layer.push(inner);
        continue;
      }
      let bucket = owner;
      if (node.positioned) {
        bucket = [];
        layer.push({ entries: bucket });
      }
      if (node.visible) bucket.push(entry(item));
      const children = inside(item);
      for (let i = children.length - 1; i >= 0; i--) stack.push([children[i]!, bucket]);
    }
    const byZ = (levels: { z: number; task: Task }[]) =>
      levels.toSorted((a, b) => a.z - b.z).map((level) => level.task);
    const own: PaintEntry[] = !root && context.node.visible ? [entry(context)] : [];
    const order: Task[] = [
      { entries: own },
      ...byZ(negative),
      { entries: flow },
      ...layer,
      ...byZ(positive),
    ];
    for (let i = order.length - 1; i >= 0; i--) tasks.push(order[i]!);
  }
  return entries;
}

/** The clip a node puts on its descendants, on top of the one it is under. */
function clipFor(node: HitNode, outer: Rect | null): Rect | null {
  if (!node.clipX && !node.clipY) return outer;
  const huge = 1e9;
  const own: Rect = {
    x: node.clipX ? node.box.x : -huge,
    y: node.clipY ? node.box.y : -huge,
    width: node.clipX ? node.box.width : 2 * huge,
    height: node.clipY ? node.box.height : 2 * huge,
  };
  return outer === null ? own : intersection(outer, own);
}

/**
 * The node painted on top at `point`, as its path from its artboard down to it, or `null` when
 * the point is on no artboard and no node.
 */
export function hitTest(entries: readonly PaintEntry[], point: Point): NodeId[] | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (!contains(entry.box, point)) continue;
    if (entry.clip !== null && !contains(entry.clip, point)) continue;
    return entry.path;
  }
  return null;
}

/**
 * What a marquee (scene rectangle) selects: each artboard it holds whole; for any other artboard,
 * the artboard's children it touches where they show, inside the artboard's clip.
 */
export function marqueeHits(trees: readonly HitNode[], marquee: Rect): NodeId[] {
  const hits: NodeId[] = [];
  for (const artboard of trees) {
    if (containsRect(marquee, artboard.box)) {
      hits.push(artboard.id);
      continue;
    }
    const clip = clipFor(artboard, null);
    if (clip !== null && !intersects(marquee, clip)) continue;
    const area = clip === null ? marquee : intersection(marquee, clip);
    for (const child of artboard.children) {
      if (intersects(area, child.box)) hits.push(child.id);
    }
  }
  return hits;
}
