import type { Axis, Flow, NodeId, Sides } from "@opendesign/core";
import { contains, type Point, type Rect, unionRect } from "./camera.ts";

/**
 * The geometry of the editor's gestures, pure: resize handles, the box a handle drag asks for,
 * snapping, and the gap and padding handles. Boxes are in scene coordinates unless said otherwise.
 */

// The feel: named constants, for the owner to tune by hand.
/** The side of a resize handle as drawn, in screen pixels. */
export const HANDLE_SIZE_PX = 8;
/** The side of the square around a handle that takes the pointer, in screen pixels. */
export const HANDLE_HIT_PX = 14;
/** How close an edge or a center comes to another before it snaps to it, in screen pixels. */
export const SNAP_DISTANCE_PX = 6;
/** Arrow keys move by this; with Shift, by `NUDGE_BIG_PX`. */
export const NUDGE_PX = 1;
export const NUDGE_BIG_PX = 10;
/** A padding or gap thinner than this on screen still takes the pointer over this thickness. */
export const SPACING_HIT_PX = 6;
/**
 * How far two measured boxes may overlap and still touch, in scene pixels: a box read back from the
 * screen carries the rounding of the zoom it was drawn at.
 */
const TOUCHING_PX = 0.05;
/** Of a frame's box, the share along each edge that drops beside it rather than into it. */
export const DROP_EDGE_SHARE = 0.25;

/** A resize handle: which edges it moves, `-1` (left, top), `1` (right, bottom) or `0` (neither). */
export type Handle = { x: -1 | 0 | 1; y: -1 | 0 | 1 };

/** The eight handles, corners first: where a corner and a side overlap, the corner wins. */
export const HANDLES: readonly Handle[] = [
  { x: -1, y: -1 },
  { x: 1, y: -1 },
  { x: 1, y: 1 },
  { x: -1, y: 1 },
  { x: 0, y: -1 },
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
];

/** The CSS cursor of a handle. */
export function handleCursor(handle: Handle): string {
  if (handle.x === 0) return "ns-resize";
  if (handle.y === 0) return "ew-resize";
  return handle.x === handle.y ? "nwse-resize" : "nesw-resize";
}

/** Where handle `handle` of `box` (in screen coordinates) is centered. */
export function handleCenter(box: Rect, handle: Handle): Point {
  return {
    x: box.x + ((handle.x + 1) / 2) * box.width,
    y: box.y + ((handle.y + 1) / 2) * box.height,
  };
}

/** The squares the handles of `box` (screen coordinates) are drawn as. */
export function handleRects(box: Rect): Rect[] {
  return HANDLES.map((handle) => square(handleCenter(box, handle), HANDLE_SIZE_PX));
}

/** The handle of `box` (screen coordinates) under screen point `at`, or `null`. */
export function handleAt(box: Rect, at: Point): Handle | null {
  return (
    HANDLES.find((handle) => contains(square(handleCenter(box, handle), HANDLE_HIT_PX), at)) ?? null
  );
}

function square(center: Point, side: number): Rect {
  return { x: center.x - side / 2, y: center.y - side / 2, width: side, height: side };
}

export type ResizeOptions = {
  /** Shift: the box keeps the start box's ratio of width to height. */
  keepRatio: boolean;
  /** Alt: the box grows from its center, the opposite edge moving too. */
  fromCenter: boolean;
};

/**
 * The box a drag of `handle` by `delta` asks for, from `start`. Sizes never go below zero: a
 * handle dragged past the opposite edge stops there.
 */
export function resizeBox(start: Rect, handle: Handle, delta: Point, options: ResizeOptions): Rect {
  const factor = options.fromCenter ? 2 : 1;
  let width = Math.max(0, start.width + handle.x * delta.x * factor);
  let height = Math.max(0, start.height + handle.y * delta.y * factor);
  if (options.keepRatio && start.width > 0 && start.height > 0) {
    const ratio = start.width / start.height;
    if (handle.x !== 0 && handle.y !== 0) {
      // A corner follows the axis that moved the most, relative to its size.
      if (width / start.width > height / start.height) height = width / ratio;
      else width = height * ratio;
    } else if (handle.x !== 0) {
      height = width / ratio;
    } else {
      width = height * ratio;
    }
  }
  return placeResized(start, handle, width, height, options.fromCenter);
}

/**
 * `start` resized to `width` × `height` as `handle` resizes it: the opposite edge stays (the center
 * with `fromCenter`); on an axis the handle does not move, the box stays centered on that axis
 * when its size changes (Shift on a side handle).
 */
export function placeResized(
  start: Rect,
  handle: Handle,
  width: number,
  height: number,
  fromCenter: boolean,
): Rect {
  const place = (from: number, length: number, size: number, side: -1 | 0 | 1) => {
    if (fromCenter || side === 0) return from + (length - size) / 2;
    return side === 1 ? from : from + length - size;
  };
  return {
    x: place(start.x, start.width, width, handle.x),
    y: place(start.y, start.height, height, handle.y),
    width,
    height,
  };
}

/** A guide the HUD draws where a box snapped: a line in scene coordinates. */
export type Guide = { from: Point; to: Point };

/** What a box may snap to: rectangles whose edges and centers attract. */
export type SnapTargets = readonly Rect[];

type Line = { at: number; target: Rect };

function lines(targets: SnapTargets, axis: Axis): Line[] {
  const out: Line[] = [];
  for (const target of targets) {
    const start = axis === "x" ? target.x : target.y;
    const length = axis === "x" ? target.width : target.height;
    out.push(
      { at: start, target },
      { at: start + length / 2, target },
      { at: start + length, target },
    );
  }
  return out;
}

/**
 * The nearest line within `distance` of any of `values`: the shift that lands that value on it,
 * with the line. `null` when none is near enough.
 */
function nearest(values: readonly number[], candidates: readonly Line[], distance: number) {
  let best: { shift: number; line: Line } | null = null;
  for (const value of values) {
    for (const line of candidates) {
      const shift = line.at - value;
      if (
        Math.abs(shift) <= distance &&
        (best === null || Math.abs(shift) < Math.abs(best.shift))
      ) {
        best = { shift, line };
      }
    }
  }
  return best;
}

/** A guide along `axis` at `at`, spanning `box` and the target it snapped to. */
function guide(axis: Axis, at: number, box: Rect, target: Rect): Guide {
  if (axis === "x") {
    const top = Math.min(box.y, target.y);
    const bottom = Math.max(box.y + box.height, target.y + target.height);
    return { from: { x: at, y: top }, to: { x: at, y: bottom } };
  }
  const left = Math.min(box.x, target.x);
  const right = Math.max(box.x + box.width, target.x + target.width);
  return { from: { x: left, y: at }, to: { x: right, y: at } };
}

/**
 * Snaps a moved box: on each axis, its start, center or end edge that comes within `distance` of a
 * target's edge or center lands on it. Returns the snapped box and the guides to draw.
 */
export function snapMove(
  box: Rect,
  targets: SnapTargets,
  distance: number,
): { box: Rect; guides: Guide[] } {
  const guides: Guide[] = [];
  let { x, y } = box;
  const onX = nearest(
    [box.x, box.x + box.width / 2, box.x + box.width],
    lines(targets, "x"),
    distance,
  );
  if (onX !== null) x += onX.shift;
  const onY = nearest(
    [box.y, box.y + box.height / 2, box.y + box.height],
    lines(targets, "y"),
    distance,
  );
  if (onY !== null) y += onY.shift;
  const snapped = { ...box, x, y };
  if (onX !== null) guides.push(guide("x", onX.line.at, snapped, onX.line.target));
  if (onY !== null) guides.push(guide("y", onY.line.at, snapped, onY.line.target));
  return { box: snapped, guides };
}

/**
 * Snaps the edges a resize moves: on each axis `handle` moves, that edge lands on a target's edge
 * or center within `distance`. The other edges stay.
 */
export function snapResize(
  box: Rect,
  handle: Handle,
  targets: SnapTargets,
  distance: number,
): { box: Rect; guides: Guide[] } {
  let { x, y, width, height } = box;
  const guides: Guide[] = [];
  const found: [Axis, number, Rect][] = [];
  if (handle.x !== 0) {
    const edge = handle.x === 1 ? x + width : x;
    const hit = nearest([edge], lines(targets, "x"), distance);
    if (hit !== null) {
      if (handle.x === 1) width = Math.max(0, width + hit.shift);
      else {
        const right = x + width;
        x = Math.min(right, x + hit.shift);
        width = right - x;
      }
      found.push(["x", hit.line.at, hit.line.target]);
    }
  }
  if (handle.y !== 0) {
    const edge = handle.y === 1 ? y + height : y;
    const hit = nearest([edge], lines(targets, "y"), distance);
    if (hit !== null) {
      if (handle.y === 1) height = Math.max(0, height + hit.shift);
      else {
        const bottom = y + height;
        y = Math.min(bottom, y + hit.shift);
        height = bottom - y;
      }
      found.push(["y", hit.line.at, hit.line.target]);
    }
  }
  const snapped = { x, y, width, height };
  for (const [axis, at, target] of found) guides.push(guide(axis, at, snapped, target));
  return { box: snapped, guides };
}

/** A box rounded to whole pixels: its edges, so its size stays what they enclose. */
export function roundBox(box: Rect): Rect {
  const x = Math.round(box.x);
  const y = Math.round(box.y);
  return {
    x,
    y,
    width: Math.round(box.x + box.width) - x,
    height: Math.round(box.y + box.height) - y,
  };
}

/** A spacing handle: a gap between two items, or a padding of a frame. */
export type SpacingZone =
  | {
      kind: "gap";
      /** The property it changes. */
      property: "column-gap" | "row-gap";
      /** The item it comes before, by its place among the items; the one it follows is just before. */
      item: number;
      /** The axis a drag changes it along, and in which direction it grows. */
      axis: Axis;
      sign: 1 | -1;
      rect: Rect;
    }
  | {
      kind: "padding";
      side: keyof Sides;
      property: "padding-top" | "padding-right" | "padding-bottom" | "padding-left";
      axis: Axis;
      sign: 1 | -1;
      rect: Rect;
    };

type GapZone = Extract<SpacingZone, { kind: "gap" }>;

/** How a container lays out its items, and whether it is a grid: its cells may be empty. */
export type ItemFlow = Flow & { grid: boolean };

/**
 * The gaps between consecutive items of a container that flows as `flow`, in document order:
 * between two items of one line, a handle of the gap along the flow (`column-gap` in a row,
 * `row-gap` in a column), grown the other way where the items are packed from the end
 * (`row-reverse`, `column-reverse`); where the items wrap, a handle of the other gap, between the
 * whole lines, across all the items. Items that overlap have none. A gap thinner than
 * `minThickness` (scene units) takes the pointer over that thickness, centered.
 *
 * `leastSpace` says how much space one line of a flex container would leave at least between an
 * item and the one before: its gap and their margins. It is asked only where the boxes do not tell.
 */
export function gapZones(
  items: readonly Rect[],
  flow: ItemFlow,
  minThickness = 0,
  leastSpace: (item: number) => number = () => 0,
): GapZone[] {
  const main = flow.axis;
  const cross: Axis = main === "x" ? "y" : "x";
  const all = unionRect(items);
  if (all === null) return [];
  /** The bounds of each item and all those after it. */
  const rest = [...items];
  for (let i = items.length - 2; i >= 0; i--) {
    rest[i] = unionRect([items[i] as Rect, rest[i + 1] as Rect]) as Rect;
  }
  const zones: GapZone[] = [];
  const add = (item: number, axis: Axis, sign: 1 | -1, rect: Rect) => {
    const property = axis === "x" ? "column-gap" : "row-gap";
    zones.push({
      kind: "gap",
      property,
      item,
      axis,
      sign,
      rect: thicken(rect, axis, minThickness),
    });
  };
  /** The bounds of the items before the one at hand. */
  let before = items[0] as Rect;
  for (let i = 1; i < items.length; i++) {
    const previous = items[i - 1] as Rect;
    const item = items[i] as Rect;
    const pair = unionRect([previous, item]) as Rect;
    const done = before;
    before = unionRect([done, item]) as Rect;
    if (!startsLine(previous, item, flow, () => leastSpace(i))) {
      const [first, second] = flow.reverse ? [item, previous] : [previous, item];
      if (precedes(first, second, main)) {
        add(i, main, flow.reverse ? -1 : 1, between(first, second, main, pair));
      }
      continue;
    }
    const after = rest[i] as Rect;
    if (precedes(done, after, cross)) add(i, cross, 1, between(done, after, cross, all));
    // `wrap-reverse`: the lines stack from the end.
    else if (!flow.grid && precedes(after, done, cross)) {
      add(i, cross, -1, between(after, done, cross, all));
    }
    // An item crosses the gap between the lines (it spans rows of a grid): the two items' own gap.
    else if (precedes(previous, item, cross) && overlap(previous, item, main)) {
      add(i, cross, 1, between(previous, item, cross, pair));
    }
  }
  return zones;
}

/**
 * True when `item` starts a new line after `previous`: it does not follow it along the flow. One
 * that does, with no line across the flow to hold both, is either on the same line, aligned apart,
 * or on another: past empty cells in a grid, pushed along by an auto margin in a flex container,
 * where one line would leave at least `leastSpace` between the two.
 */
function startsLine(previous: Rect, item: Rect, flow: ItemFlow, leastSpace: () => number): boolean {
  if (!flow.wrap) return false;
  const [first, second] = flow.reverse ? [item, previous] : [previous, item];
  if (!precedes(first, second, flow.axis)) return true;
  if (overlap(previous, item, flow.axis === "x" ? "y" : "x")) return false;
  const space = second[flow.axis] - endOf(first, flow.axis);
  return flow.grid || space < leastSpace() - TOUCHING_PX;
}

function endOf(rect: Rect, axis: Axis): number {
  return axis === "x" ? rect.x + rect.width : rect.y + rect.height;
}

/** True when `first` ends where `second` starts along `axis`, or before. */
function precedes(first: Rect, second: Rect, axis: Axis): boolean {
  return second[axis] >= endOf(first, axis) - TOUCHING_PX;
}

function overlap(a: Rect, b: Rect, axis: Axis): boolean {
  return !precedes(a, b, axis) && !precedes(b, a, axis);
}

/** The space from the end of `first` to the start of `second` along `axis`, as wide as `bounds`. */
function between(first: Rect, second: Rect, axis: Axis, bounds: Rect): Rect {
  const from = endOf(first, axis);
  const size = Math.max(0, second[axis] - from);
  return axis === "x" ? { ...bounds, x: from, width: size } : { ...bounds, y: from, height: size };
}

/** `rect` grown about its center to at least `min` along `axis`. */
function thicken(rect: Rect, axis: Axis, min: number): Rect {
  const size = axis === "x" ? rect.width : rect.height;
  if (size >= min) return rect;
  const grow = (min - size) / 2;
  return axis === "x"
    ? { ...rect, x: rect.x - grow, width: min }
    : { ...rect, y: rect.y - grow, height: min };
}

/**
 * The four padding handles of a frame: the band between its border and its content on each side,
 * at least `minThickness` thick (scene units). Dragging inward grows the padding.
 */
export function paddingZones(
  box: Rect,
  border: Sides,
  padding: Sides,
  minThickness: number,
): SpacingZone[] {
  const inner = {
    x: box.x + border.left,
    y: box.y + border.top,
    width: Math.max(0, box.width - border.left - border.right),
    height: Math.max(0, box.height - border.top - border.bottom),
  };
  const thick = (value: number) => Math.max(value, minThickness);
  return [
    {
      kind: "padding",
      side: "top",
      property: "padding-top",
      axis: "y",
      sign: 1,
      rect: { x: inner.x, y: inner.y, width: inner.width, height: thick(padding.top) },
    },
    {
      kind: "padding",
      side: "bottom",
      property: "padding-bottom",
      axis: "y",
      sign: -1,
      rect: {
        x: inner.x,
        y: inner.y + inner.height - thick(padding.bottom),
        width: inner.width,
        height: thick(padding.bottom),
      },
    },
    {
      kind: "padding",
      side: "left",
      property: "padding-left",
      axis: "x",
      sign: 1,
      rect: { x: inner.x, y: inner.y, width: thick(padding.left), height: inner.height },
    },
    {
      kind: "padding",
      side: "right",
      property: "padding-right",
      axis: "x",
      sign: -1,
      rect: {
        x: inner.x + inner.width - thick(padding.right),
        y: inner.y,
        width: thick(padding.right),
        height: inner.height,
      },
    },
  ];
}

/**
 * True when `point` is in the middle of `box`, away from its edges by `DROP_EDGE_SHARE` of its
 * size: a drop there goes into the frame; near an edge, beside it.
 */
export function inMiddle(box: Rect, point: Point): boolean {
  const insetX = box.width * DROP_EDGE_SHARE;
  const insetY = box.height * DROP_EDGE_SHARE;
  return (
    point.x >= box.x + insetX &&
    point.x <= box.x + box.width - insetX &&
    point.y >= box.y + insetY &&
    point.y <= box.y + box.height - insetY
  );
}

/** The nodes of `ids` none of whose ancestors is in `ids`, in the order given. */
export function topmost(
  ids: readonly NodeId[],
  parentOf: (id: NodeId) => string | undefined,
): NodeId[] {
  const set = new Set(ids);
  return ids.filter((id) => {
    for (let at = parentOf(id); at !== undefined; at = parentOf(at)) if (set.has(at)) return false;
    return true;
  });
}
