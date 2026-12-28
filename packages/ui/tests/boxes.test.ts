import { expect, test } from "bun:test";
import { measureElements } from "../src/boxes.ts";
import { page } from "./helpers.ts";

/** A client rectangle at (`x`, `y`). */
function at(x: number, y: number, width: number, height: number): DOMRect {
  return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height } as DOMRect;
}

/** An element of `container` that reports `rect` as its box, and whether it renders boxes. */
function placed(container: HTMLElement, rect: DOMRect, rendered: boolean): HTMLElement {
  const element = container.ownerDocument.createElement("div");
  container.append(element);
  Object.assign(element, {
    getBoundingClientRect: () => rect,
    getClientRects: () => (rendered ? [rect] : []),
  });
  return element;
}

test("a node not rendered (display: none) gets no box, not one at the window's corner", () => {
  const { container } = page();
  const layer = container.ownerDocument.createElement("div");
  container.append(layer);
  Object.assign(layer, { getBoundingClientRect: () => at(100, 40, 0, 0) });
  const shown = placed(layer, at(110, 50, 20, 10), true);
  // An empty node still renders a box: it is measured.
  const empty = placed(layer, at(130, 60, 0, 0), true);
  const hidden = placed(layer, at(0, 0, 0, 0), false);
  const boxes = measureElements(
    layer,
    new Map<string, Element>([
      ["shown", shown],
      ["empty", empty],
      ["hidden", hidden],
    ]),
  );
  expect(Object.fromEntries(boxes)).toEqual({
    shown: { x: 10, y: 10, width: 20, height: 10 },
    empty: { x: 30, y: 20, width: 0, height: 0 },
  });
});
