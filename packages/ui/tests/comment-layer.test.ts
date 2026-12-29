import { describe, expect, test } from "bun:test";
import { createDocument } from "@opendesign/core";
import { IDENTITY, type Rect } from "../src/camera.ts";
import { createCommentLayer, PIN_PX } from "../src/comments.ts";
import { editor, page } from "./helpers.ts";

/** A layer over a page with artboard A, its header H at its top, and a card C lower down. */
function layerOn() {
  const { container } = page();
  const { doc, execute } = editor(createDocument());
  const pageId = execute("createPage", { name: "P" }).output.pageId!;
  const a = execute("createArtboard", { pageId, name: "A", width: 400, height: 300 }).output
    .nodeId!;
  const h = execute("createNode", { parent: a, type: "Frame", tag: "div", name: "H" }).output
    .nodeId!;
  const c = execute("createNode", { parent: a, type: "Frame", tag: "div", name: "C" }).output
    .nodeId!;
  const comment = (nodeId: string) =>
    execute("addComment", { nodeId, text: "x" }).output.commentId!;
  const boxes = new Map<string, Rect>([
    [a, { x: 0, y: 0, width: 400, height: 300 }],
    [h, { x: 0, y: 0, width: 400, height: 40 }],
    [c, { x: 20, y: 150, width: 100, height: 50 }],
  ]);
  const layer = createCommentLayer(container, doc, {
    runCommand: () => ({ ok: false, reason: "test", message: "No writes here." }),
  });
  const pinOf = (id: string) => container.querySelector<HTMLElement>(`[data-od-comment="${id}"]`)!;
  const panel = container.querySelector<HTMLElement>(".od-comment-panel")!;
  return { container, execute, layer, pageId, a, h, c, comment, boxes, pinOf, at, panel };
}

/** Where an element was put, in CSS pixels of the viewport. */
function at(element: HTMLElement): [number, number] {
  return [Number.parseFloat(element.style.left), Number.parseFloat(element.style.top)];
}

describe("comment pins", () => {
  test("pins of nodes sharing a top right corner sit side by side, never on each other", () => {
    const l = layerOn();
    const onA = l.comment(l.a);
    const onH = l.comment(l.h);
    const second = l.comment(l.h);
    l.layer.refresh(l.pageId);
    l.layer.place(IDENTITY, l.boxes);
    const spots = [onA, onH, second].map((id) => l.at(l.pinOf(id)));
    expect(new Set(spots.map((spot) => spot.join())).size).toBe(3);
    for (const [, y] of spots) expect(y).toBe(-PIN_PX / 2);
    const xs = spots.map(([x]) => x!).toSorted((p, q) => p - q);
    expect(xs[1]! - xs[0]!).toBeGreaterThanOrEqual(PIN_PX);
    expect(xs[2]! - xs[1]!).toBeGreaterThanOrEqual(PIN_PX);
  });

  test("a thread stays open when its node no longer shows: its pin alone goes", () => {
    const l = layerOn();
    const onC = l.comment(l.c);
    l.layer.refresh(l.pageId);
    l.layer.place(IDENTITY, l.boxes);
    l.layer.open(onC);
    const withoutC = new Map(l.boxes);
    withoutC.delete(l.c);
    l.layer.place(IDENTITY, withoutC);
    expect([l.pinOf(onC).hidden, l.panel.hidden]).toEqual([true, false]);
  });

  test("the detached ones stand beside the panel over the canvas, which may change", () => {
    const l = layerOn();
    const gone = l.comment(l.c);
    const second = l.comment(l.c);
    l.execute("deleteNodes", { nodeIds: [l.c] });
    l.layer.refresh(l.pageId);
    l.layer.place(IDENTITY, l.boxes);
    const lefts = [gone, second].map((id) => l.pinOf(id).style.left);
    expect(new Set(lefts).size).toBe(2);
    for (const left of lefts) expect(left).toContain("var(--od-canvas-left");
  });

  test("writing a new comment leaves no pin marked as open", () => {
    const l = layerOn();
    const onA = l.comment(l.a);
    l.layer.refresh(l.pageId);
    l.layer.open(onA);
    expect(l.pinOf(onA).getAttribute("aria-expanded")).toBe("true");
    l.layer.compose(l.c);
    expect(l.pinOf(onA).getAttribute("aria-expanded")).toBe("false");
  });
});
