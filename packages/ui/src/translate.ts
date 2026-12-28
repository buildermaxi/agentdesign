import {
  absoluteDeclarations,
  type CommandName,
  type Document,
  layoutContextOf,
  type LayoutNode,
  type NodeId,
  type Position,
  resizeDeclarations,
  type StyleDeclaration,
} from "@opendesign/core";
import { type Axes, inverse, mapBounds, mapVector, stretch } from "./axes.ts";
import type { Point, Rect } from "./camera.ts";
import type { NodeMetrics, Placement } from "./metrics.ts";

/**
 * A gesture's boxes as commands: the measured inputs go to `core`'s translation, and what comes
 * back is what the session runs. A command the editor runs within a gesture.
 */
export type Step = { name: CommandName; input: unknown };

/** How a node moves: an artboard by its position, an absolute node by its offsets, the rest by order. */
export type MoveKind = "artboard" | "absolute" | "flow";

/** How node `id` of `doc` moves. */
export function moveKind(doc: Document, id: NodeId): MoveKind {
  const context = layoutContextOf(doc, id);
  if (context.kind === "artboard") return "artboard";
  if (context.kind === "absolute") return "absolute";
  return "flow";
}

/** True when node `id` has a size of its own the handles can change. */
export function resizable(doc: Document, id: NodeId): boolean {
  return layoutContextOf(doc, id).kind !== "inline";
}

function applied(styles: Readonly<Record<string, string>>, list: readonly StyleDeclaration[]) {
  const next = { ...styles };
  for (const { property, value } of list) {
    if (value === null) delete next[property];
    else next[property] = value;
  }
  return next;
}

function setStyles(id: NodeId, declarations: StyleDeclaration[]): Step[] {
  return declarations.length === 0
    ? []
    : [{ name: "setStyles", input: { nodeIds: [id], declarations } }];
}

function valueOf(styles: Readonly<Record<string, string>>, property: string): string | null {
  return Object.hasOwn(styles, property) ? (styles[property] as string) : null;
}

/**
 * The declarations that turn `current` into `wanted` for the properties a gesture owns: those
 * `wanted` changes from `start`, and those in `owned`, the ones the gesture set before. Each one
 * returned is added to `owned`. A property the gesture never set keeps its current value: an
 * agent may have changed it while the gesture was idle and committed.
 */
function difference(
  current: Readonly<Record<string, string>>,
  start: Readonly<Record<string, string>>,
  wanted: Readonly<Record<string, string>>,
  owned: Set<string>,
): StyleDeclaration[] {
  const out: StyleDeclaration[] = [];
  const changed = [...Object.keys(start), ...Object.keys(wanted)].filter(
    (property) => valueOf(start, property) !== valueOf(wanted, property),
  );
  for (const property of new Set([...owned, ...changed])) {
    const value = valueOf(wanted, property);
    if (value !== valueOf(current, property)) {
      out.push({ property, value });
      owned.add(property);
    }
  }
  return out;
}

/** Below this, a length the axes map is noise of the matrix's digits, no move. */
const NOISE = 1e-6;

/** True when `by` moves something: anything less is noise of the matrix's digits. */
function moves(by: number): boolean {
  return Math.abs(by) >= NOISE;
}

/**
 * The step a gesture's offsets and sizes are rounded to, on each of the node's own axes: a pixel
 * of its own, or of the scene where one of its own shows larger (a parent scaled up), so the box
 * lands where the pointer is.
 */
function grain(axes: Axes): { x: number; y: number } {
  const shown = stretch(axes);
  return { x: 1 / Math.max(1, shown.x), y: 1 / Math.max(1, shown.y) };
}

/** `value` rounded to a multiple of `step`. */
function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step;
}

/** Whether a gesture moved an axis of a box, and where its edges went. */
type Span = { moved: boolean; start: number; size: number };

/**
 * The span from `start`, `size` long, whose near edge moves by `near` and far edge by `far`,
 * rounded to `step`. An axis neither edge of which moved keeps its span exactly, fractions and all.
 */
function movedSpan(start: number, size: number, near: number, far: number, step: number): Span {
  if (!moves(near) && !moves(far)) return { moved: false, start, size };
  const from = moves(near) ? roundTo(start + near, step) : start;
  const to = moves(far) ? roundTo(start + size + far, step) : start + size;
  return {
    moved: true,
    start: from,
    size: moves(near) || moves(far) ? Math.max(0, to - from) : size,
  };
}

/**
 * The spans absolute node `placement` asks for when its border box, shown at `start` in the
 * scene, is asked to show at `target`: each edge of its laid out box moves as much as the edge of
 * the scene box, along its containing block's axes (`metrics.axes`). `null` when they flatten the
 * plane.
 */
function placedTarget(
  placement: Placement,
  metrics: NodeMetrics,
  start: Rect,
  target: Rect,
): { x: Span; y: Span } | null {
  const local = inverse(metrics.axes);
  if (local === null) return null;
  const from = mapBounds(local, start);
  const to = mapBounds(local, target);
  const step = grain(metrics.axes);
  const { box } = placement;
  return {
    x: movedSpan(box.x, box.width, to.x - from.x, to.x + to.width - (from.x + from.width), step.x),
    y: movedSpan(
      box.y,
      box.height,
      to.y - from.y,
      to.y + to.height - (from.y + from.height),
      step.y,
    ),
  };
}

/**
 * The steps that give node `id`, whose box was `start` and whose styles were `startStyles` when
 * the gesture began, the box `target` (scene coordinates, its border box). Only the axes whose
 * size changed from `start` become `fixed`; an artboard or an absolute node also moves where its
 * left or top edge moved. Sizes and offsets are the node's own CSS pixels: a box in a scaled
 * parent changes by what shows, not by as many of them. Computed from the start, not from the
 * gesture so far: an axis brought back to its start size gets its start styles back. `owned`
 * holds the properties the gesture set so far, and gets the ones these steps set (see
 * `difference`).
 */
export function resizeSteps(
  doc: Document,
  id: NodeId,
  start: Rect,
  target: Rect,
  metrics: NodeMetrics,
  startPosition: Position | null,
  startStyles: Readonly<Record<string, string>>,
  owned: Set<string>,
): Step[] {
  const node = doc.nodes[id];
  if (node === undefined) return [];
  const context = layoutContextOf(doc, id);
  if (context.kind === "inline") return [];
  const atStart: LayoutNode = { tag: node.tag, styles: startStyles };
  if (context.kind === "absolute") {
    const placement = metrics.placement;
    if (placement === null) return [];
    const spans = placedTarget(placement, metrics, start, target);
    if (spans === null) return [];
    const { box } = placement;
    const relative = {
      x: spans.x.start,
      y: spans.y.start,
      width: spans.x.size,
      height: spans.y.size,
    };
    // An axis whose edges are where they started keeps its offsets and size as written.
    const changed = { x: spans.x.moved, y: spans.y.moved };
    const resized = {
      x: changed.x && moves(relative.width - box.width),
      y: changed.y && moves(relative.height - box.height),
    };
    const list = absoluteDeclarations(
      atStart,
      relative,
      placement.block,
      metrics.margins,
      metrics.box,
      resized,
      doc.tokens,
      changed,
    );
    return setStyles(id, difference(node.styles, startStyles, applied(startStyles, list), owned));
  }
  // Its own axes: a quarter turn shows a width as a height.
  const local = inverse(metrics.axes);
  if (local === null) return [];
  const from = mapBounds(local, start);
  const size = mapBounds(local, target);
  const resized = { x: moves(size.width - from.width), y: moves(size.height - from.height) };
  let styles: Readonly<Record<string, string>> = startStyles;
  for (const axis of ["x", "y"] as const) {
    if (!resized[axis]) continue;
    const length = axis === "x" ? size.width : size.height;
    const current: LayoutNode = { tag: node.tag, styles };
    const list = resizeDeclarations(current, context, axis, length, metrics.box, doc.tokens);
    styles = applied(styles, list);
  }
  const steps = setStyles(id, difference(node.styles, startStyles, styles, owned));
  if (context.kind === "artboard" && startPosition !== null) {
    const position = {
      x: Math.round(startPosition.x + (target.x - start.x)),
      y: Math.round(startPosition.y + (target.y - start.y)),
    };
    const current = doc.relations[id]?.position;
    if (current === undefined || current.x !== position.x || current.y !== position.y) {
      steps.push({
        name: "setArtboardPositions",
        input: { positions: [{ nodeId: id, ...position }] },
      });
    }
  }
  return steps;
}

/** The steps that move artboards to their start positions shifted by `delta`, rounded. */
export function moveArtboardSteps(
  starts: ReadonlyMap<NodeId, Position>,
  delta: { x: number; y: number },
): Step[] {
  const positions = Array.from(starts, ([nodeId, start]) => ({
    nodeId,
    x: Math.round(start.x + delta.x),
    y: Math.round(start.y + delta.y),
  }));
  return positions.length === 0 ? [] : [{ name: "setArtboardPositions", input: { positions } }];
}

/**
 * The steps that move absolute node `id`, whose styles were `startStyles` (its current ones by
 * default), by `delta`, a move in the scene: its anchored offsets change by as much along its
 * containing block's axes, never its size, and an axis with no movement keeps its offsets as
 * written. Computed from the start, so a drag brought back gives the start styles back. A node
 * its own transform shows elsewhere than its offsets say moves from where it was laid out.
 * `owned` as for `resizeSteps`.
 */
export function moveAbsoluteSteps(
  doc: Document,
  id: NodeId,
  delta: Point,
  metrics: NodeMetrics,
  startStyles?: Readonly<Record<string, string>>,
  owned: Set<string> = new Set(),
): Step[] {
  const local = inverse(metrics.axes);
  if (local === null) return [];
  return offsetSteps(doc, id, mapVector(local, delta), metrics, startStyles, owned, false);
}

/**
 * The steps that nudge absolute node `id` by `delta` of its own CSS pixels, whatever shows: its
 * offsets change by that much, in a scaled parent too, and never by less than one pixel.
 */
export function nudgeAbsoluteSteps(
  doc: Document,
  id: NodeId,
  delta: Point,
  metrics: NodeMetrics,
): Step[] {
  return offsetSteps(doc, id, delta, metrics, undefined, new Set(), true);
}

/**
 * The steps that move absolute node `id` from where it was laid out by `delta`, in its containing
 * block's CSS pixels, rounded to the pixel that shows (see `grain`); `whole` rounds to its own
 * pixels and moves an axis that moves by one at least.
 */
function offsetSteps(
  doc: Document,
  id: NodeId,
  delta: Point,
  metrics: NodeMetrics,
  startStyles: Readonly<Record<string, string>> | undefined,
  owned: Set<string>,
  whole: boolean,
): Step[] {
  const node = doc.nodes[id];
  const placement = metrics.placement;
  if (node === undefined || placement === null) return [];
  const styles = startStyles ?? node.styles;
  const { box } = placement;
  const moved = { x: moves(delta.x), y: moves(delta.y) };
  const step = whole ? { x: 1, y: 1 } : grain(metrics.axes);
  const edge = (from: number, by: number, unit: number) => {
    const to = roundTo(from + by, unit);
    return whole && to === Math.round(from) ? to + Math.sign(by) : to;
  };
  const target = {
    x: moved.x ? edge(box.x, delta.x, step.x) : box.x,
    y: moved.y ? edge(box.y, delta.y, step.y) : box.y,
    width: box.width,
    height: box.height,
  };
  const list = absoluteDeclarations(
    { tag: node.tag, styles },
    target,
    placement.block,
    metrics.margins,
    metrics.box,
    { x: false, y: false },
    doc.tokens,
    moved,
  );
  return setStyles(id, difference(node.styles, styles, applied(styles, list), owned));
}
