import type { RendererActionId } from "@opendesign/core";
import { type Point, type Rect, unionRect } from "./camera.ts";

/** The registry's actions that align or distribute the selection (#171). */
export type ArrangeActionId = Extract<RendererActionId, `align-${string}` | `distribute-${string}`>;

/** How many boxes `action` needs: two to align, three to distribute (the ends stay). */
export function leastBoxes(action: ArrangeActionId): number {
  return action === "distribute-horizontally" || action === "distribute-vertically" ? 3 : 2;
}

/**
 * How far each of `boxes` moves for `action`, in their order. Aligning goes by the bounds of them
 * all; distributing keeps those bounds and leaves the same space between two neighbours, negative
 * when the boxes are longer than the bounds together. When that overlap would be longer than one of
 * them, their middles are spaced evenly instead, the outermost two in place. Either way, the same
 * action again moves nothing.
 */
export function arrangeDeltas(action: ArrangeActionId, boxes: readonly Rect[]): Point[] {
  const bounds = unionRect(boxes);
  if (bounds === null) return [];
  const { x, y, width, height } = bounds;
  switch (action) {
    case "align-left":
      return boxes.map((box) => ({ x: x - box.x, y: 0 }));
    case "align-center":
      return boxes.map((box) => ({ x: x + (width - box.width) / 2 - box.x, y: 0 }));
    case "align-right":
      return boxes.map((box) => ({ x: x + width - box.width - box.x, y: 0 }));
    case "align-top":
      return boxes.map((box) => ({ x: 0, y: y - box.y }));
    case "align-middle":
      return boxes.map((box) => ({ x: 0, y: y + (height - box.height) / 2 - box.y }));
    case "align-bottom":
      return boxes.map((box) => ({ x: 0, y: y + height - box.height - box.y }));
    case "distribute-horizontally":
      return distribute(
        boxes.map((box) => ({ start: box.x, size: box.width })),
        x,
        width,
      ).map((shift) => ({ x: shift, y: 0 }));
    case "distribute-vertically":
      return distribute(
        boxes.map((box) => ({ start: box.y, size: box.height })),
        y,
        height,
      ).map((shift) => ({ x: 0, y: shift }));
  }
}

/** The shift of each of `spans` that spaces them evenly over `length` from `start`. */
function distribute(
  spans: readonly { start: number; size: number }[],
  start: number,
  length: number,
): number[] {
  const used = spans.reduce((sum, span) => sum + span.size, 0);
  const gap = (length - used) / Math.max(1, spans.length - 1);
  // Each one starts and ends after the one before it: the order holds when it is done again.
  if (gap < 0 && spans.some(({ size }) => size + gap < 0)) return distributeMiddles(spans);
  const shifts = spans.map(() => 0);
  const order = [...spans.entries()].toSorted(
    ([, a], [, b]) => a.start - b.start || a.start + a.size - (b.start + b.size),
  );
  let at = start;
  for (const [i, span] of order) {
    shifts[i] = at - span.start;
    at += span.size + gap;
  }
  return shifts;
}

/** The shift of each of `spans` that spaces their middles evenly between the outermost two. */
function distributeMiddles(spans: readonly { start: number; size: number }[]): number[] {
  const middles = spans.map((span) => span.start + span.size / 2);
  const first = Math.min(...middles);
  const step = (Math.max(...middles) - first) / Math.max(1, spans.length - 1);
  const shifts = spans.map(() => 0);
  const order = [...middles.entries()].toSorted(([, a], [, b]) => a - b);
  for (const [place, [i, middle]] of order.entries()) shifts[i] = first + place * step - middle;
  return shifts;
}
