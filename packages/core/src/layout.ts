import type { StyleDeclaration } from "./commands/style-source.ts";
import { resolveStyleValue } from "./css-styles.ts";
import {
  type Document,
  IMAGE_TAG,
  type Node,
  type NodeId,
  type NodeTag,
  SVG_TAG,
} from "./document.ts";
import type { Tokens } from "./tokens.ts";

/**
 * The translation of a gesture into CSS (#58): given a node, how its
 * parent lays it out and a target box, the declarations a careful developer would write. Pure: the
 * measured boxes and the computed paddings, borders and limits are inputs, never read from a DOM.
 * Every length is in CSS pixels.
 */

export type Axis = "x" | "y";

/**
 * How a node is sized on one axis. `fixed`: a length (`px`, or a percentage other than `100%`).
 * `fill`: as large as its parent lets it be, which depends on the parent (`flex-grow`, a stretch,
 * `100%`, or both offsets of an absolute node). `hug`: the size of its content (`auto`).
 */
export type SizingMode = "fixed" | "fill" | "hug";

/** How a node's parent lays it out: what its sizes and a move translate to. */
export type LayoutContext =
  /** A child of a page: its own box, at a position on the canvas. */
  | { kind: "artboard" }
  /** `position: absolute`: out of the flow, placed by its offsets in its containing block. */
  | { kind: "absolute" }
  /** An item of a flex container. */
  | {
      kind: "flex";
      /** The axis the items follow. */
      main: Axis;
      reverse: boolean;
      wrap: boolean;
      /** The container's `align-items`, `normal` when unset. */
      alignItems: string;
    }
  /** An item of a grid container. */
  | {
      kind: "grid";
      /** `grid-auto-flow`: the axis the cells fill first. */
      main: Axis;
      justifyItems: string;
      alignItems: string;
      /** An `img` or an `svg`: `normal` alignment does not stretch it. */
      replaced: boolean;
    }
  /** In a block's flow: a block-level box, or an inline-level one that has a size (`inline-block`, an image). */
  | { kind: "block"; inline: boolean }
  /** An inline box (`span`, `a`, `label`): it has no size of its own, so it cannot be resized. */
  | { kind: "inline" };

/** What the translation reads of a node. */
export type LayoutNode = { tag: NodeTag; styles: Readonly<Record<string, string>> };

const SIZE: Readonly<Record<Axis, "width" | "height">> = { x: "width", y: "height" };
const NEAR: Readonly<Record<Axis, "left" | "top">> = { x: "left", y: "top" };
const FAR: Readonly<Record<Axis, "right" | "bottom">> = { x: "right", y: "bottom" };
/** The property of a grid item's own alignment on each axis, and its container's default. */
const SELF: Readonly<Record<Axis, "justify-self" | "align-self">> = {
  x: "justify-self",
  y: "align-self",
};

/** Tags Chrome lays out inline by default, besides the replaced `img` and `svg`. */
const INLINE_TAGS: ReadonlySet<string> = new Set(["span", "a", "label"]);
const CONTENT_SIZES: ReadonlySet<string> = new Set(["fit-content", "max-content", "min-content"]);

/** The value of `property` in `styles`, through the tokens it names. */
function read(
  styles: Readonly<Record<string, string>>,
  property: string,
  tokens: Tokens,
): string | undefined {
  const value = Object.hasOwn(styles, property) ? styles[property] : undefined;
  if (value === undefined) return undefined;
  return resolveStyleValue(property, value, tokens)?.trim().toLowerCase();
}

function isReplaced(tag: NodeTag): boolean {
  return tag === IMAGE_TAG || tag === SVG_TAG;
}

/** A node's `display`, or the one Chrome gives its tag by default. */
function displayOf(node: LayoutNode, tokens: Tokens): string {
  const display = read(node.styles, "display", tokens);
  if (display !== undefined) return display;
  if (isReplaced(node.tag) || INLINE_TAGS.has(node.tag)) return "inline";
  if (node.tag === "button") return "inline-block";
  return "block";
}

/**
 * How `parent` lays out `node`: `parent` is the parent node's styles, `null` for a page. An
 * absolutely positioned node is `absolute` whatever its parent.
 */
export function layoutContext(
  node: LayoutNode,
  parent: Readonly<Record<string, string>> | null,
  tokens: Tokens,
): LayoutContext {
  if (parent === null) return { kind: "artboard" };
  if (read(node.styles, "position", tokens) === "absolute") return { kind: "absolute" };
  const parentDisplay = read(parent, "display", tokens) ?? "block";
  if (parentDisplay === "flex" || parentDisplay === "inline-flex") {
    const direction = read(parent, "flex-direction", tokens) ?? "row";
    const wrap = read(parent, "flex-wrap", tokens) ?? "nowrap";
    return {
      kind: "flex",
      main: direction.startsWith("column") ? "y" : "x",
      reverse: direction.endsWith("-reverse"),
      wrap: wrap !== "nowrap",
      alignItems: read(parent, "align-items", tokens) ?? "normal",
    };
  }
  if (parentDisplay === "grid" || parentDisplay === "inline-grid") {
    const flow = read(parent, "grid-auto-flow", tokens) ?? "row";
    return {
      kind: "grid",
      main: flow.startsWith("column") ? "y" : "x",
      justifyItems: read(parent, "justify-items", tokens) ?? "normal",
      alignItems: read(parent, "align-items", tokens) ?? "normal",
      replaced: isReplaced(node.tag),
    };
  }
  const display = displayOf(node, tokens);
  if (display === "inline" && !isReplaced(node.tag)) return { kind: "inline" };
  return { kind: "block", inline: display.startsWith("inline") };
}

/** The layout context of node `id` of `doc`, from its parent. */
export function layoutContextOf(doc: Document, id: NodeId): LayoutContext {
  const node = doc.nodes[id] as Node;
  const parent = doc.relations[id]?.parent;
  const parentNode =
    parent !== undefined && Object.hasOwn(doc.nodes, parent) ? doc.nodes[parent] : undefined;
  return layoutContext(node, parentNode === undefined ? null : parentNode.styles, doc.tokens);
}

/** The modes a node may take on `axis` in `context`. */
export function sizingModes(context: LayoutContext, _axis: Axis): readonly SizingMode[] {
  if (context.kind === "inline") return [];
  if (context.kind === "artboard") return ["fixed", "hug"];
  return ["fixed", "fill", "hug"];
}

/** True for a length that sizes the node by itself: anything but `auto`, a content size and `100%`. */
function isLength(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value !== "auto" &&
    value !== "none" &&
    value !== "100%" &&
    !CONTENT_SIZES.has(value)
  );
}

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "auto";
}

/** Whether an alignment stretches: `stretch`, or `normal` for what `normal` stretches. */
function stretches(value: string, replaced: boolean): boolean {
  return value === "stretch" || (value === "normal" && !replaced);
}

/** A flex or grid item's effective alignment on `axis`: its own, else its container's. */
function selfAlignment(
  node: LayoutNode,
  context: Extract<LayoutContext, { kind: "flex" | "grid" }>,
  axis: Axis,
  tokens: Tokens,
): { own: string | undefined; effective: string } {
  const property = context.kind === "flex" ? "align-self" : SELF[axis];
  const own = read(node.styles, property, tokens);
  const inherited =
    context.kind === "flex"
      ? context.alignItems
      : axis === "x"
        ? context.justifyItems
        : context.alignItems;
  const effective = own === undefined || own === "auto" ? inherited : own;
  return { own, effective };
}

/** How a grid item, or a flex item across its line, is sized on `axis`. */
function itemMode(
  node: LayoutNode,
  context: Extract<LayoutContext, { kind: "flex" | "grid" }>,
  axis: Axis,
  size: string | undefined,
  tokens: Tokens,
): SizingMode {
  if (isLength(size)) return "fixed";
  if (size === "100%") return "fill";
  if (size !== undefined && CONTENT_SIZES.has(size)) return "hug";
  const replaced = context.kind === "grid" && context.replaced;
  return stretches(selfAlignment(node, context, axis, tokens).effective, replaced) ? "fill" : "hug";
}

/** How `node` is sized on `axis` in `context`. An inline box always hugs its content. */
export function sizingMode(
  node: LayoutNode,
  context: LayoutContext,
  axis: Axis,
  tokens: Tokens,
): SizingMode {
  const size = read(node.styles, SIZE[axis], tokens);
  switch (context.kind) {
    case "inline":
      return "hug";
    case "artboard":
      return isLength(size) ? "fixed" : "hug";
    case "absolute": {
      if (isLength(size)) return "fixed";
      if (size === "100%") return "fill";
      const bothSides =
        isSet(read(node.styles, NEAR[axis], tokens)) && isSet(read(node.styles, FAR[axis], tokens));
      return bothSides && (size === undefined || size === "auto") ? "fill" : "hug";
    }
    case "flex":
      if (axis === context.main) {
        const grow = Number(read(node.styles, "flex-grow", tokens) ?? "0");
        if (grow > 0) return "fill";
        const basis = read(node.styles, "flex-basis", tokens);
        if (basis !== undefined && basis !== "auto" && basis !== "content") {
          return basis === "100%" ? "fill" : "fixed";
        }
        if (isLength(size)) return "fixed";
        return size === "100%" ? "fill" : "hug";
      }
      // The cross axis: sized as a grid item on that axis.
      return itemMode(node, context, axis, size, tokens);
    case "grid":
      return itemMode(node, context, axis, size, tokens);
    case "block":
      if (isLength(size)) return "fixed";
      if (size === "100%") return "fill";
      if (axis === "x" && !context.inline && (size === undefined || size === "auto")) return "fill";
      return "hug";
  }
}

/** Collects the declarations that take `styles` somewhere, skipping what is already there. */
function declarations(styles: Readonly<Record<string, string>>) {
  const out: StyleDeclaration[] = [];
  const pending = new Map<string, string | null>();
  return {
    set(property: string, value: string): void {
      pending.set(property, value);
    },
    remove(property: string): void {
      pending.set(property, null);
    },
    /** What `property` will hold. */
    get(property: string): string | undefined {
      if (pending.has(property)) return pending.get(property) ?? undefined;
      return Object.hasOwn(styles, property) ? styles[property] : undefined;
    },
    done(): StyleDeclaration[] {
      for (const [property, value] of pending) {
        const current = Object.hasOwn(styles, property) ? styles[property] : undefined;
        if (value === null ? current !== undefined : current !== value) {
          out.push({ property, value });
        }
      }
      return out;
    },
  };
}

/** A length in pixels as a declaration value: at most two decimals, no `-0`. */
export function formatPx(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return `${rounded === 0 ? 0 : rounded}px`;
}

/**
 * The declarations that size `node` in `mode` on `axis`, and nothing else: the other axis keeps
 * its mode. `size` is the value `width` or `height` takes for `fixed` (its CSS value, so in the
 * node's `box-sizing`), ignored for the other modes. `null` when `context` does not offer `mode`
 * (`sizingModes`).
 */
export function sizingDeclarations(
  node: LayoutNode,
  context: LayoutContext,
  axis: Axis,
  mode: SizingMode,
  tokens: Tokens,
  size = 0,
): StyleDeclaration[] | null {
  if (!sizingModes(context, axis).includes(mode)) return null;
  const out = declarations(node.styles);
  const sizeProperty = SIZE[axis];
  if (mode === "fixed") out.set(sizeProperty, formatPx(Math.max(0, size)));
  else out.remove(sizeProperty);

  switch (context.kind) {
    case "inline":
    case "artboard":
      break;
    case "absolute": {
      const near = isSet(read(node.styles, NEAR[axis], tokens));
      const far = isSet(read(node.styles, FAR[axis], tokens));
      if (mode === "fill") {
        if (!near) out.set(NEAR[axis], "0px");
        if (!far) out.set(FAR[axis], "0px");
      } else if (near && far) {
        // Two offsets and a size over-constrain the box, and two offsets alone fill it.
        out.remove(FAR[axis]);
      }
      break;
    }
    case "flex":
      if (axis === context.main) {
        out.remove("flex-basis");
        if (mode === "fill") {
          out.set("flex-grow", "1");
          out.set("flex-basis", "0");
          out.remove("flex-shrink");
        } else {
          out.remove("flex-grow");
          // A fixed item keeps its size when its line runs out of room.
          if (mode === "fixed") out.set("flex-shrink", "0");
          else out.remove("flex-shrink");
        }
        break;
      }
      alignSelf(node, context, axis, mode, tokens, out);
      break;
    case "grid":
      alignSelf(node, context, axis, mode, tokens, out);
      break;
    case "block":
      if (mode === "fill" && (axis === "y" || context.inline)) out.set(sizeProperty, "100%");
      if (mode === "hug" && axis === "x" && !context.inline) out.set(sizeProperty, "fit-content");
      break;
  }
  return out.done();
}

/** The self alignment of a flex or grid item for `mode` on `axis`: stretch to fill, not to hug. */
function alignSelf(
  node: LayoutNode,
  context: Extract<LayoutContext, { kind: "flex" | "grid" }>,
  axis: Axis,
  mode: SizingMode,
  tokens: Tokens,
  out: ReturnType<typeof declarations>,
): void {
  if (mode === "fixed") return;
  const property = context.kind === "flex" ? "align-self" : SELF[axis];
  const replaced = context.kind === "grid" && context.replaced;
  const { own, effective } = selfAlignment(node, context, axis, tokens);
  const inherited =
    context.kind === "flex"
      ? context.alignItems
      : axis === "x"
        ? context.justifyItems
        : context.alignItems;
  if (mode === "fill") {
    if (stretches(effective, replaced)) return;
    // The container's default stretches: the item's own alignment is what stops it.
    if (stretches(inherited, replaced) && own !== undefined) out.remove(property);
    else out.set(property, "stretch");
    return;
  }
  // Hug: an alignment that stretches would fill.
  if (!stretches(effective, replaced)) return;
  if (own !== undefined && own !== "auto" && !stretches(inherited, replaced)) out.remove(property);
  else out.set(property, context.kind === "flex" ? "flex-start" : "start");
}

/** Lengths on the four sides of a box. */
export type Sides = { top: number; right: number; bottom: number; left: number };

/**
 * What a resize needs of a node besides its styles, as Chrome computed it: its padding and border
 * widths, its `box-sizing`, and its `min-*` and `max-*` limits turned into border-box sizes (`0`
 * and `Infinity` when there is none).
 */
export type BoxMetrics = {
  padding: Sides;
  border: Sides;
  boxSizing: "content-box" | "border-box";
  min: { width: number; height: number };
  max: { width: number; height: number };
};

/** The extent of padding and border on `axis`: what a content-box `width` leaves out. */
function frame(metrics: BoxMetrics, axis: Axis): number {
  const { padding, border } = metrics;
  return axis === "x"
    ? padding.left + padding.right + border.left + border.right
    : padding.top + padding.bottom + border.top + border.bottom;
}

/**
 * A border-box size on `axis` within the node's limits: where a handle stops. Never below the
 * padding and border, which no `width` can shrink.
 */
export function clampSize(axis: Axis, size: number, metrics: BoxMetrics): number {
  const dimension = SIZE[axis];
  const low = Math.max(metrics.min[dimension], frame(metrics, axis));
  const high = Math.max(low, metrics.max[dimension]);
  return Math.min(high, Math.max(low, size));
}

/**
 * The declarations that give `node` a border-box size of `size` on `axis`: it becomes `fixed` there
 * (a filling or hugging node too), within its limits.
 */
export function resizeDeclarations(
  node: LayoutNode,
  context: LayoutContext,
  axis: Axis,
  size: number,
  metrics: BoxMetrics,
  tokens: Tokens,
): StyleDeclaration[] {
  const clamped = clampSize(axis, size, metrics);
  const css = metrics.boxSizing === "border-box" ? clamped : clamped - frame(metrics, axis);
  return sizingDeclarations(node, context, axis, "fixed", tokens, css) ?? [];
}

/** A box: its top-left corner and its size. */
export type Box = { x: number; y: number; width: number; height: number };

/**
 * The offsets of an absolutely positioned node whose margin box goes to `target` (its border box,
 * relative to its containing block's padding box, of size `container`), and its size where it
 * changed. On each axis, the sides the node was anchored to stay its anchors: `right` alone stays
 * `right`, both stay both, none becomes `left` (`top`). An offset in `%` stays in `%` of the
 * containing block; any other in `px`. `resized` says on which axes the size changes: there the
 * node becomes `fixed` (`resizeDeclarations`), which leaves it one anchor. An axis `changed` leaves
 * out (the gesture neither moved nor resized the node along it) keeps its offsets as written: a
 * token or a `rem` there is never turned into rounded pixels.
 */
export function absoluteDeclarations(
  node: LayoutNode,
  target: Box,
  container: { width: number; height: number },
  margins: Sides,
  metrics: BoxMetrics,
  resized: { x: boolean; y: boolean },
  tokens: Tokens,
  changed: { x: boolean; y: boolean } = { x: true, y: true },
): StyleDeclaration[] {
  const context: LayoutContext = { kind: "absolute" };
  const result: StyleDeclaration[] = [];
  const styles = { ...node.styles };
  const apply = (list: readonly StyleDeclaration[]) => {
    for (const declaration of list) {
      result.push(declaration);
      if (declaration.value === null) delete styles[declaration.property];
      else styles[declaration.property] = declaration.value;
    }
  };
  for (const axis of ["x", "y"] as const) {
    if (!changed[axis] && !resized[axis]) continue;
    const size = axis === "x" ? target.width : target.height;
    if (resized[axis])
      apply(resizeDeclarations({ ...node, styles }, context, axis, size, metrics, tokens));
    const near = read(styles, NEAR[axis], tokens);
    const far = read(styles, FAR[axis], tokens);
    const start = axis === "x" ? target.x : target.y;
    const extent = axis === "x" ? container.width : container.height;
    const nearMargin = axis === "x" ? margins.left : margins.top;
    const farMargin = axis === "x" ? margins.right : margins.bottom;
    const out = declarations(styles);
    const offset = (property: string, px: number, current: string | undefined) =>
      out.set(
        property,
        current?.endsWith("%") && extent > 0 ? formatPercent((px / extent) * 100) : formatPx(px),
      );
    const nearAnchored = isSet(near);
    const farAnchored = isSet(far);
    if (nearAnchored || !farAnchored) offset(NEAR[axis], start - nearMargin, near);
    if (farAnchored) {
      // The box ends where the target ends, whatever its size became.
      offset(
        FAR[axis],
        extent - (start + clampedSize(axis, size, metrics, resized[axis])) - farMargin,
        far,
      );
    }
    apply(out.done());
  }
  return result;
}

function clampedSize(axis: Axis, size: number, metrics: BoxMetrics, resized: boolean): number {
  return resized ? clampSize(axis, size, metrics) : size;
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return `${rounded === 0 ? 0 : rounded}%`;
}

/** How the items of a container follow each other: what a dragged item is reordered along. */
export type Flow = {
  /** The axis the items follow. */
  axis: Axis;
  /** Items follow from the end of the axis (`row-reverse`, `column-reverse`). */
  reverse: boolean;
  /** Items wrap onto several lines (`flex-wrap`, a grid, inline boxes). */
  wrap: boolean;
};

/**
 * The flow of `container`'s items, for an item like `item`: a flex container's direction, a
 * grid's auto flow, a block's lines of inline boxes or its column of blocks.
 */
export function flowOf(
  container: Readonly<Record<string, string>>,
  item: LayoutNode,
  tokens: Tokens,
): Flow {
  const context = layoutContext(item, container, tokens);
  switch (context.kind) {
    case "flex":
      return { axis: context.main, reverse: context.reverse, wrap: context.wrap };
    case "grid":
      return { axis: context.main, reverse: false, wrap: true };
    case "inline":
      return { axis: "x", reverse: false, wrap: true };
    case "block":
      return context.inline
        ? { axis: "x", reverse: false, wrap: true }
        : { axis: "y", reverse: false, wrap: false };
    default:
      return { axis: "y", reverse: false, wrap: false };
  }
}

/** A drop between items: the index to move to, and the line that shows it. */
export type DropSlot = {
  /** Among the items, counted without the moved ones: `moveNodes`'s `index`. */
  index: number;
  /** The indicator, from one end to the other, or `null` for an empty container. */
  line: { from: { x: number; y: number }; to: { x: number; y: number } } | null;
};

/**
 * Where an item dropped at `point` lands among `items` (their boxes, in document order, without the
 * moved ones): the slot whose indicator is nearest. Between two items on one line, the indicator
 * is halfway between them; at the end of a line, it touches the item it follows or precedes.
 */
export function dropSlot(
  items: readonly Box[],
  flow: Flow,
  point: { x: number; y: number },
): DropSlot {
  if (items.length === 0) return { index: 0, line: null };
  const main = flow.axis;
  const cross: Axis = main === "x" ? "y" : "x";
  const start = (box: Box, axis: Axis) => (axis === "x" ? box.x : box.y);
  const length = (box: Box, axis: Axis) => (axis === "x" ? box.width : box.height);
  const end = (box: Box, axis: Axis) => start(box, axis) + length(box, axis);
  // The edge an item is entered by, and left by, in the order of the flow.
  const leading = (box: Box) => (flow.reverse ? end(box, main) : start(box, main));
  const trailing = (box: Box) => (flow.reverse ? start(box, main) : end(box, main));
  const sameLine = (a: Box, b: Box) =>
    start(a, cross) < end(b, cross) && start(b, cross) < end(a, cross);

  let best: DropSlot | null = null;
  let bestDistance = Infinity;
  const consider = (index: number, at: number, from: number, to: number) => {
    const line =
      main === "x"
        ? { from: { x: at, y: from }, to: { x: at, y: to } }
        : { from: { x: from, y: at }, to: { x: to, y: at } };
    const distance = segmentDistance(point, line.from, line.to);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = { index, line };
    }
  };
  for (let index = 0; index <= items.length; index++) {
    const before = items[index - 1];
    const after = items[index];
    if (before !== undefined && after !== undefined && sameLine(before, after)) {
      consider(
        index,
        (trailing(before) + leading(after)) / 2,
        Math.min(start(before, cross), start(after, cross)),
        Math.max(end(before, cross), end(after, cross)),
      );
      continue;
    }
    if (before !== undefined)
      consider(index, trailing(before), start(before, cross), end(before, cross));
    if (after !== undefined)
      consider(index, leading(after), start(after, cross), end(after, cross));
  }
  return best ?? { index: items.length, line: null };
}

function segmentDistance(
  point: { x: number; y: number },
  from: { x: number; y: number },
  to: { x: number; y: number },
): number {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const squared = dx * dx + dy * dy;
  const t =
    squared === 0
      ? 0
      : Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / squared));
  return Math.hypot(point.x - (from.x + t * dx), point.y - (from.y + t * dy));
}

/** The property a gap on `axis` sets: space along a row is `column-gap`, along a column `row-gap`. */
export function gapProperty(axis: Axis): "column-gap" | "row-gap" {
  return axis === "x" ? "column-gap" : "row-gap";
}

/** True for a context whose items keep their place in the flow: a move reorders them. */
export function inFlow(context: LayoutContext): boolean {
  return context.kind !== "absolute" && context.kind !== "artboard";
}
