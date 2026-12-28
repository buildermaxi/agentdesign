import { describe, expect, test } from "bun:test";
import { type Author } from "@opendesign/core";
import { GESTURE_IDLE_MS } from "../src/app.ts";
import { EMPTY_METRICS } from "../src/metrics.ts";
import { AGENT, editorOn } from "./renderer.ts";

describe("selection from the canvas", () => {
  test("a click selects the outermost node under it, below the artboard; empty canvas clears", () => {
    const e = editorOn();
    e.click(25, 25);
    expect(e.selected()).toEqual(["Card"]);
    e.click(50, 90);
    expect(e.selected()).toEqual(["A"]);
    e.click(150, 50);
    expect(e.selected()).toEqual([]);
  });

  test("a double-click goes one level deeper; the platform modifier selects the deepest", () => {
    const e = editorOn();
    e.click(25, 25);
    e.doubleClick(25, 25);
    expect(e.selected()).toEqual(["Inner"]);
    e.click(150, 50);
    e.click(25, 25, { ctrlKey: true });
    expect(e.selected()).toEqual(["Inner"]);
  });

  test("each double-click goes one level deeper than the last", () => {
    const e = editorOn({ Deep: { x: 22, y: 22, width: 4, height: 4 } });
    e.frame(e.ids.Inner, "Deep");
    e.doubleClick(23, 23);
    expect(e.selected()).toEqual(["Inner"]);
    e.doubleClick(23, 23);
    expect(e.selected()).toEqual(["Deep"]);
  });

  test("a click on a selected nested node keeps it; one elsewhere selects the outermost", () => {
    const e = editorOn();
    e.click(25, 25, { ctrlKey: true });
    e.click(25, 25);
    expect(e.selected()).toEqual(["Inner"]);
    e.click(50, 50);
    expect(e.selected()).toEqual(["Card"]);
    // With the artboard selected, a double-click goes one level in, not two.
    e.click(50, 90);
    e.doubleClick(25, 25);
    expect(e.selected()).toEqual(["Card"]);
  });

  test("a cancelled press changes nothing", () => {
    const e = editorOn();
    e.click(25, 25);
    e.click(250, 50, { shiftKey: true });
    e.pointer("pointerdown", 25, 25);
    e.pointer("pointercancel", 25, 25);
    expect(e.selected()).toEqual(["Card", "D"]);
    e.pointer("pointerdown", 150, 50);
    e.pointer("pointercancel", 150, 50);
    expect(e.selected()).toEqual(["Card", "D"]);
  });

  test("a cancelled press restores the selection before it, without a node deleted meanwhile", () => {
    const e = editorOn();
    e.click(25, 25);
    e.pointer("pointerdown", 250, 50);
    e.pointer("pointercancel", 250, 50);
    expect(e.selected()).toEqual(["Card"]);
    e.pointer("pointerdown", 250, 50, { shiftKey: true });
    e.pointer("pointercancel", 250, 50, { shiftKey: true });
    expect(e.selected()).toEqual(["Card"]);
    // Deleted and brought back by Undo while a marquee runs: an undo does not select.
    e.pointer("pointerdown", 150, -10, { shiftKey: true });
    e.run("deleteNodes", { nodeIds: [e.ids.Card] });
    expect(e.ask({ kind: "undo" }).ok).toBe(true);
    e.pointer("pointercancel", 150, -10, { shiftKey: true });
    expect(e.selected()).toEqual([]);
  });

  test("Shift toggles a node in the selection; a marquee selects what it touches", () => {
    const e = editorOn();
    e.click(25, 25);
    e.click(250, 50, { shiftKey: true });
    expect(e.selected()).toEqual(["Card", "D"]);
    e.click(25, 25, { shiftKey: true });
    expect(e.selected()).toEqual(["D"]);
    // From empty canvas: an artboard wholly inside is selected whole; otherwise its children are.
    e.drag([150, -10], [320, 20]);
    expect(e.selected()).toEqual([]);
    e.drag([150, -10], [320, 120]);
    expect(e.selected()).toEqual(["D"]);
    e.drag([-10, -10], [320, 120]);
    expect(e.selected().toSorted()).toEqual(["A", "D"]);
    e.drag([-10, 5], [15, 15]);
    expect(e.selected()).toEqual(["Card"]);
    // A drag from a node is no marquee: the selection stays.
    e.drag([50, 90], [320, 120]);
    expect(e.selected()).toEqual(["A"]);
  });

  test("a hidden node is never hit; a locked one is not selected from the canvas", () => {
    const e = editorOn();
    e.run("setNodeProps", { nodeIds: [e.ids.Card], locked: true });
    e.click(25, 25);
    expect(e.selected()).toEqual(["A"]);
    e.run("setNodeProps", { nodeIds: [e.ids.Card], locked: false, hidden: true });
    e.click(25, 25, { ctrlKey: true });
    expect(e.selected()).toEqual(["A"]);
  });

  test("Escape selects the parent, then clears; Select All takes the selection's siblings", () => {
    const e = editorOn();
    e.click(25, 25, { ctrlKey: true });
    e.key("Escape");
    expect(e.selected()).toEqual(["Card"]);
    e.key("Escape");
    expect(e.selected()).toEqual(["A"]);
    e.key("Escape");
    expect(e.selected()).toEqual([]);
    e.menu("select-all");
    expect(e.selected()).toEqual(["A", "D"]);
  });
});

describe("the camera", () => {
  test("a new zoom anchors on the scene point shown under the cursor, at any zoom", async () => {
    const e = editorOn({}, { animations: false });
    // Down to the least zoom, at a point that leaves the camera between physical pixels.
    for (let i = 0; i < 20; i++) e.wheel(37.3, 29.1, { deltaY: 25, ctrlKey: true });
    const shown = e.shownCamera();
    expect(shown.zoom).toBeCloseTo(0.02);
    // Then up, with the cursor on where Inner's center shows.
    const at = { x: shown.x + 25 * shown.zoom, y: shown.y + 25 * shown.zoom };
    for (let i = 0; i < 16; i++) e.wheel(at.x, at.y, { deltaY: -25, ctrlKey: true });
    await Bun.sleep(150);
    expect(e.shownCamera().zoom).toBeGreaterThan(1);
    e.click(at.x, at.y, { ctrlKey: true });
    expect(e.selected()).toEqual(["Inner"]);
  });

  test("many small wheel zooms at a point keep that point on the same scene point", async () => {
    const e = editorOn({ Inner: { x: 33, y: 41, width: 1, height: 1 } });
    // Inner, 1 × 1 at (33, 41) in the scene, is under (33.5, 41.5) on screen at 100%.
    for (let i = 0; i < 100; i++) e.wheel(33.5, 41.5, { deltaY: -1, ctrlKey: true });
    await Bun.sleep(150);
    e.click(33.5, 41.5, { ctrlKey: true });
    expect(e.selected()).toEqual(["Inner"]);
  });
});

describe("changes from the canvas", () => {
  test("Delete removes the selection as the human: Undo brings back only that", () => {
    const e = editorOn();
    e.click(25, 25);
    e.key("Delete");
    expect(e.selected()).toEqual([]);
    const read = () => e.ask({ kind: "read" }).document as { nodes: Record<string, unknown> };
    expect(Object.hasOwn(read().nodes, e.ids.Card)).toBe(false);
    expect(Object.hasOwn(read().nodes, e.ids.Inner)).toBe(false);
    expect(e.ask({ kind: "undo" }).ok).toBe(true);
    expect(Object.keys(read().nodes).toSorted()).toEqual(
      [e.ids.A, e.ids.D, e.ids.Card, e.ids.Inner].toSorted(),
    );
  });

  test("a selected node whose parent an agent locks leaves the selection: Delete removes nothing", () => {
    const e = editorOn();
    e.click(25, 25, { ctrlKey: true });
    expect(e.selected()).toEqual(["Inner"]);
    e.run("setNodeProps", { nodeIds: [e.ids.Card], locked: true });
    expect(e.selected()).toEqual([]);
    e.key("Delete");
    const read = e.ask({ kind: "read" }).document as { nodes: Record<string, unknown> };
    expect(Object.hasOwn(read.nodes, e.ids.Inner)).toBe(true);
  });

  test("a marquee in progress does not bring back a node locked meanwhile", () => {
    const e = editorOn();
    e.click(250, 50);
    e.pointer("pointerdown", 150, -10, { shiftKey: true });
    e.pointer("pointermove", 155, -5, { shiftKey: true });
    e.run("setNodeProps", { nodeIds: [e.ids.D], locked: true });
    e.pointer("pointermove", 160, 0, { shiftKey: true });
    e.pointer("pointerup", 160, 0, { shiftKey: true });
    expect(e.selected()).toEqual([]);
  });

  test("a drag under way ends, kept, when another tab shows; an agent's write goes on (#167)", () => {
    const e = editorOn();
    e.pointer("pointerdown", 210, 10);
    e.pointer("pointermove", 260, 10);
    const write = e.request({
      kind: "execute",
      name: "createPage",
      input: { name: "Agent" },
      author: { kind: "agent", id: "claude" },
    });
    expect(e.replyTo(write)).toBe(null);
    const before = e.saves();
    e.deliver({ type: "background" });
    expect(e.replyTo(write)).toMatchObject({ ok: true });
    expect(e.saves()).toBeGreaterThan(before);
    // The pointer's next moves, if any reach the page, drag nothing.
    const moved = JSON.stringify(e.node("D"));
    e.pointer("pointermove", 400, 10);
    e.pointer("pointerup", 400, 10);
    expect(JSON.stringify(e.node("D"))).toBe(moved);
    expect(e.selected()).toEqual(["D"]);
  });

  test("Duplicate selects the copies; a node deleted by an agent leaves the selection", () => {
    const e = editorOn();
    e.click(25, 25);
    e.menu("duplicate");
    const [copy] = e.ask({ kind: "selection" }).nodeIds as string[];
    expect(copy).not.toBe(e.ids.Card);
    expect(e.ask({ kind: "read" }).document).toMatchObject({
      nodes: { [copy!]: { name: "Card" } },
    });
    e.run("deleteNodes", { nodeIds: [copy] });
    expect(e.selected()).toEqual([]);
  });
});

describe("while the document is about to close", () => {
  test("a held document refuses the human's edits until it is released", () => {
    const e = editorOn();
    e.click(25, 25);
    const before = e.saves();
    expect(e.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    e.key("Delete");
    e.menu("duplicate");
    expect(e.saves()).toBe(before);
    expect(e.selected()).toEqual(["Card"]);
    e.release();
    e.key("Delete");
    expect(e.saves()).toBe(before + 1);
    expect(e.selected()).toEqual([]);
  });
});

/** Node `name`'s artboard position, as the document has it now. */
/** Widens artboard D until its right edge reaches the coordinate limit: no automatic place is left. */
function fillPage(e: ReturnType<typeof editorOn>) {
  const width = [{ property: "width", value: "1000000px" }];
  e.run("setStyles", { nodeIds: [e.ids.D], declarations: width });
}

function positionOf(e: ReturnType<typeof editorOn>, name: string) {
  return e.node(name).relation.position;
}

describe("gestures: one history entry, one save", () => {
  test("dragging an artboard moves its position live and saves once, at the end", () => {
    const e = editorOn();
    const before = e.saves();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 90, 100);
    e.pointer("pointermove", 110, 120);
    expect(e.saves()).toBe(before);
    e.pointer("pointerup", 110, 120);
    expect(positionOf(e, "A")).toEqual({ x: 30, y: 30 });
    expect(e.saves()).toBe(before + 1);
    expect(e.selected()).toEqual(["A"]);
    // One undo takes the whole drag back.
    expect(e.ask({ kind: "undo" }).ok).toBe(true);
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
  });

  test("a drag snaps to the other artboards' edges, unless the platform modifier is held", () => {
    const e = editorOn();
    // A's right edge comes within 3 px of D's left edge (200 on screen).
    e.drag([80, 90], [177, 90]);
    expect(positionOf(e, "A")).toEqual({ x: 100, y: 0 });
    // The test's boxes stay where they are: this drag starts from the same box, at x 100.
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 177, 90, { ctrlKey: true });
    e.pointer("pointerup", 177, 90, { ctrlKey: true });
    expect(positionOf(e, "A")).toEqual({ x: 197, y: 0 });
  });

  test("a gesture idle for GESTURE_IDLE_MS is committed and saved; the drag goes on as a new one", () => {
    const e = editorOn();
    const before = e.saves();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 90, 100);
    e.advance(GESTURE_IDLE_MS - 1);
    expect(e.saves()).toBe(before);
    e.advance(1);
    expect(e.saves()).toBe(before + 1);
    e.pointer("pointermove", 100, 110);
    e.pointer("pointerup", 100, 110);
    expect(e.saves()).toBe(before + 2);
    expect(positionOf(e, "A")).toEqual({ x: 20, y: 20 });
    e.ask({ kind: "undo" });
    expect(positionOf(e, "A")).toEqual({ x: 10, y: 10 });
  });

  test("Escape cancels a drag while a modifier is held: the modifiers are the pointer's", () => {
    const e = editorOn();
    const before = e.saves();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    e.keyEvent("keydown", "Escape", { shiftKey: true });
    e.pointer("pointerup", 110, 120);
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    expect(e.saves()).toBe(before);
  });

  test("Escape cancels a drag: the document is back, nothing is saved and the drag is over", () => {
    const e = editorOn();
    const before = e.saves();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    e.keyEvent("keydown", "Escape");
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    e.pointer("pointermove", 140, 150);
    e.pointer("pointerup", 140, 150);
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    expect(e.saves()).toBe(before);
    // A pointer the browser takes back cancels the same way.
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    e.pointer("pointercancel", 110, 120);
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    expect(e.saves()).toBe(before);
  });

  test("an agent's change waits for the gesture, then runs in order", () => {
    const e = editorOn();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    const color = (value: string) => ({
      kind: "execute" as const,
      name: "setStyles",
      input: { nodeIds: [e.ids.D], declarations: [{ property: "background-color", value }] },
      author: AGENT,
    });
    const first = e.request(color("#ff0000"));
    const second = e.request(color("#00ff00"));
    expect(e.replyTo(first)).toBeNull();
    // A read meanwhile sees the document without the gesture.
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    e.pointer("pointerup", 110, 120);
    expect(e.replyTo(first)).toMatchObject({ ok: true });
    expect(e.replyTo(second)).toMatchObject({ ok: true });
    expect(e.node("D").styles["background-color"]).toBe("#00ff00");
  });

  test("an agent's undo of its own work waits for the gesture like its writes", () => {
    const e = editorOn();
    // Not the agent that built the document: the human's drag moves one of those nodes.
    const other: Author = { kind: "agent", id: "other" };
    const id = e.request({
      kind: "execute",
      name: "setNodeProps",
      input: { nodeIds: [e.ids.D], hidden: true },
      author: other,
    });
    expect(e.replyTo(id)).toMatchObject({ ok: true });
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    const undo = e.request({ kind: "undo-author", author: other });
    expect(e.replyTo(undo)).toBeNull();
    expect(e.node("D").hidden).toBe(true);
    e.pointer("pointerup", 110, 120);
    expect(e.replyTo(undo)).toMatchObject({ ok: true, entries: 1 });
    expect(e.node("D").hidden).toBe(false);
    // The human's drag stays.
    expect(positionOf(e, "A")).toEqual({ x: 30, y: 30 });
  });

  test("a hold ends the gesture, kept; the drag stops there", () => {
    const e = editorOn();
    const before = e.saves();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    e.ask({ kind: "hold" });
    expect(e.saves()).toBe(before + 1);
    e.pointer("pointermove", 150, 150);
    e.pointer("pointerup", 150, 150);
    expect(positionOf(e, "A")).toEqual({ x: 30, y: 30 });
    expect(e.saves()).toBe(before + 1);
  });

  test("a document closed during a gesture keeps it", () => {
    const e = editorOn();
    const before = e.saves();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    e.unload();
    expect(e.saves()).toBe(before + 1);
    expect(positionOf(e, "A")).toEqual({ x: 30, y: 30 });
  });

  test("Undo during a gesture cancels it, and only it", () => {
    const e = editorOn();
    const before = e.saves();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 110, 120);
    expect(e.ask({ kind: "undo" }).ok).toBe(true);
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    expect(e.saves()).toBe(before);
    e.pointer("pointermove", 150, 150);
    e.pointer("pointerup", 150, 150);
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    expect(e.childNames("A")).toEqual(["Card"]);
  });
});

describe("resizing", () => {
  test("a corner handle sets both sizes in px; the opposite corner stays", () => {
    const e = editorOn();
    e.click(35, 40);
    expect(e.selected()).toEqual(["Card"]);
    const before = e.saves();
    e.drag([60, 60], [80, 90]);
    expect(e.node("Card").styles).toMatchObject({ width: "70px", height: "80px" });
    expect(e.saves()).toBe(before + 1);
    expect(e.selected()).toEqual(["Card"]);
  });

  test("a side handle changes one size; edges snap to the parent's; Shift keeps the ratio", () => {
    const e = editorOn();
    e.click(35, 40);
    e.drag([60, 35], [75, 50]);
    expect(e.node("Card").styles.width).toBe("65px");
    expect(e.node("Card").styles.height).toBeUndefined();
    e.ask({ kind: "undo" });
    // The bottom edge comes within 4 px of A's bottom (100): it lands on it.
    e.drag([35, 60], [35, 96]);
    expect(e.node("Card").styles.height).toBe("90px");
    e.ask({ kind: "undo" });
    e.drag([60, 60], [80, 65], { shiftKey: true });
    expect(e.node("Card").styles).toMatchObject({ width: "70px", height: "70px" });
  });

  test("a resize stops at the node's limits", () => {
    const e = editorOn(
      {},
      {
        metrics: {
          Card: { box: { ...EMPTY_METRICS.box, max: { width: 60, height: Infinity } } },
        },
      },
    );
    e.click(35, 40);
    e.drag([60, 60], [90, 70]);
    expect(e.node("Card").styles).toMatchObject({ width: "60px", height: "60px" });
  });

  test("an artboard resized from its top-left corner moves where its corner moved", () => {
    const e = editorOn();
    e.click(80, 90);
    e.drag([0, 0], [-20, -10], { ctrlKey: true });
    expect(e.node("A").styles).toMatchObject({ width: "120px", height: "110px" });
    expect(positionOf(e, "A")).toEqual({ x: -20, y: -10 });
  });
});

describe("moving nodes", () => {
  test("a node in a flow is reordered at the release, where the drop says, never offset", () => {
    const e = editorOn({ Second: { x: 10, y: 70, width: 50, height: 20 } });
    e.frame(e.ids.A, "Second");
    e.click(35, 40);
    const before = e.saves();
    e.pointer("pointerdown", 35, 40);
    e.pointer("pointermove", 35, 92);
    // Nothing moves until the release.
    expect(e.childNames("A")).toEqual(["Card", "Second"]);
    e.pointer("pointerup", 35, 92);
    expect(e.childNames("A")).toEqual(["Second", "Card"]);
    expect(e.saves()).toBe(before + 1);
    const styles = e.node("Card").styles;
    for (const property of ["left", "top", "margin-top", "margin-left", "position"]) {
      expect(styles[property]).toBeUndefined();
    }
  });

  test("a drop in a frame's middle goes into it; one the nesting rule refuses changes nothing", () => {
    const e = editorOn({
      Second: { x: 10, y: 70, width: 50, height: 20 },
      Para: { x: 210, y: 10, width: 80, height: 80 },
    });
    e.frame(e.ids.A, "Second");
    const para = e.run("createNode", { parent: e.ids.D, type: "Frame", tag: "p", name: "Para" });
    e.names.set(para.nodeId!, "Para");
    e.click(35, 40);
    const before = e.saves();
    e.drag([35, 40], [250, 50]);
    expect(e.childNames("A")).toEqual(["Card", "Second"]);
    expect(e.saves()).toBe(before);
    e.drag([35, 40], [35, 80]);
    expect(e.childNames("Second")).toEqual(["Card"]);
    expect(e.saves()).toBe(before + 1);
  });

  test("dropped off every artboard, a node becomes an artboard where it was dropped", () => {
    const e = editorOn();
    e.click(35, 40);
    e.drag([35, 40], [135, 240]);
    expect(e.node("Card").relation).toMatchObject({ position: { x: 110, y: 210 } });
    expect(e.childNames("A")).toEqual([]);
  });

  test("on a page with no room left right of its artboards, a drop still lands where it is", () => {
    const e = editorOn();
    fillPage(e);
    e.click(35, 40);
    e.drag([35, 40], [135, 240]);
    expect(e.node("Card").relation).toMatchObject({ position: { x: 110, y: 210 } });
    expect(e.childNames("A")).toEqual([]);
  });

  test("a gesture reads tokens in the mode the canvas shows", async () => {
    const e = editorOn({}, { blocks: { Card: { x: 0, y: 0, width: 100, height: 100 } } });
    e.run("setToken", { name: "--left", type: "dimension", value: "10px" });
    e.run("addMode", { name: "dark" });
    e.run("setToken", { name: "--left", type: "dimension", value: "50%", mode: "dark" });
    e.run("setStyles", {
      nodeIds: [e.ids.Card],
      declarations: [
        { property: "position", value: "absolute" },
        { property: "left", value: "var(--left)" },
        { property: "top", value: "10px" },
      ],
    });
    await e.showMode("dark");
    e.click(35, 40);
    e.keyEvent("keydown", "ArrowRight", { shiftKey: true });
    e.keyEvent("keyup", "ArrowRight", { shiftKey: true });
    // Dark's `--left` is a percentage: the new offset keeps its unit, as it would in that mode.
    expect(e.node("Card").styles).toMatchObject({ left: "20%", top: "10px" });
    e.ask({ kind: "undo" });
    e.drag([35, 40], [45, 40], { ctrlKey: true });
    expect(e.node("Card").styles).toMatchObject({ left: "20%", top: "10px" });
  });

  test("an absolute node moves by its offsets", () => {
    const e = editorOn({}, { blocks: { Card: { x: 0, y: 0, width: 100, height: 100 } } });
    e.run("setStyles", {
      nodeIds: [e.ids.Card],
      declarations: [
        { property: "position", value: "absolute" },
        { property: "left", value: "10px" },
        { property: "top", value: "10px" },
      ],
    });
    e.click(35, 40);
    e.pointer("pointerdown", 35, 40);
    e.pointer("pointermove", 55, 70, { ctrlKey: true });
    e.pointer("pointerup", 55, 70, { ctrlKey: true });
    expect(e.node("Card").styles).toMatchObject({ left: "30px", top: "40px" });
    // Snapped: its left edge lands on its parent's (the test's boxes stay where they are). No
    // vertical move: `top` stays as written.
    e.drag([35, 40], [30, 40]);
    expect(e.node("Card").styles).toMatchObject({ left: "0px", top: "40px" });
  });

  test("Alt-drag moves copies: the originals stay", () => {
    const e = editorOn();
    e.pointer("pointerdown", 80, 90, { altKey: true });
    e.pointer("pointermove", 80, 240, { altKey: true });
    e.pointer("pointerup", 80, 240, { altKey: true });
    expect(positionOf(e, "A")).toEqual({ x: 0, y: 0 });
    const [copy] = e.ask({ kind: "selection" }).nodeIds as string[];
    expect(copy).not.toBe(e.ids.A);
    expect(positionOf(e, copy!)).toEqual({ x: 0, y: 150 });
    e.ask({ kind: "undo" });
    expect(e.ask({ kind: "read" })).not.toMatchObject({ document: { nodes: { [copy!]: {} } } });
  });

  test("on a page with no room left right of its artboards, Alt-drag still copies an artboard", () => {
    const e = editorOn();
    fillPage(e);
    e.pointer("pointerdown", 80, 90, { altKey: true });
    e.pointer("pointermove", 80, 240, { altKey: true });
    e.pointer("pointerup", 80, 240, { altKey: true });
    const [copy] = e.ask({ kind: "selection" }).nodeIds as string[];
    expect(copy).not.toBe(e.ids.A);
    expect(positionOf(e, copy!)).toEqual({ x: 0, y: 150 });
    // The gesture is over: an agent's write runs at once, without waiting for it.
    e.run("setStyles", {
      nodeIds: [e.ids.A],
      declarations: [{ property: "opacity", value: "0.5" }],
    });
    expect(e.node("A").styles.opacity).toBe("0.5");
  });

  test("arrows nudge by 1 px, 10 with Shift; held keys are one gesture; a flow node reorders", () => {
    const e = editorOn({ Second: { x: 10, y: 70, width: 50, height: 20 } });
    e.frame(e.ids.A, "Second");
    e.click(80, 90);
    const before = e.saves();
    e.keyEvent("keydown", "ArrowRight");
    e.keyEvent("keydown", "ArrowRight");
    expect(e.saves()).toBe(before);
    e.keyEvent("keyup", "ArrowRight");
    expect(e.saves()).toBe(before + 1);
    e.keyEvent("keydown", "ArrowDown", { shiftKey: true });
    e.keyEvent("keyup", "ArrowDown", { shiftKey: true });
    expect(positionOf(e, "A")).toEqual({ x: 2, y: 10 });
    e.ask({ kind: "undo" });
    expect(positionOf(e, "A")).toEqual({ x: 2, y: 0 });

    e.key("Escape");
    e.click(35, 40);
    expect(e.selected()).toEqual(["Card"]);
    e.key("ArrowDown");
    expect(e.childNames("A")).toEqual(["Second", "Card"]);
    // Across a column, an arrow does nothing.
    e.key("ArrowRight");
    expect(e.childNames("A")).toEqual(["Second", "Card"]);
    e.key("ArrowUp");
    expect(e.childNames("A")).toEqual(["Card", "Second"]);
  });

  test("a padding handle drags the padding", () => {
    const e = editorOn();
    e.click(35, 40);
    e.drag([25, 12], [25, 20]);
    expect(e.node("Card").styles["padding-top"]).toBe("8px");
    e.drag([25, 58], [25, 48]);
    expect(e.node("Card").styles["padding-bottom"]).toBe("10px");
  });
});

describe("review of #88: gestures hold under agents, limits and odd boxes", () => {
  test("a reorder is a gesture from its first move: agents wait, Undo cancels only it", () => {
    const e = editorOn({ Second: { x: 10, y: 70, width: 50, height: 20 } });
    e.frame(e.ids.A, "Second");
    e.advance(3_600_000);
    e.click(35, 40);
    e.pointer("pointerdown", 35, 40);
    e.pointer("pointermove", 35, 92);
    const lock = e.request({
      kind: "execute",
      name: "setNodeProps",
      input: { nodeIds: [e.ids.Card], locked: true },
      author: AGENT,
    });
    expect(e.replyTo(lock)).toBeNull();
    expect(e.ask({ kind: "undo" }).ok).toBe(true);
    // The undo cancelled the reorder, not the frame created before it.
    expect(e.childNames("A")).toEqual(["Card", "Second"]);
    expect(e.replyTo(lock)).toMatchObject({ ok: true });
    e.pointer("pointerup", 35, 92);
    expect(e.childNames("A")).toEqual(["Card", "Second"]);
  });

  test("an Alt-drag reorder left idle, then refused, leaves no copy", () => {
    const e = editorOn({ Para: { x: 210, y: 10, width: 80, height: 80 } });
    const para = e.run("createNode", { parent: e.ids.D, type: "Frame", tag: "p", name: "Para" });
    e.names.set(para.nodeId!, "Para");
    e.click(35, 40);
    const before = e.saves();
    e.pointer("pointerdown", 35, 40, { altKey: true });
    e.pointer("pointermove", 250, 50, { altKey: true });
    e.advance(GESTURE_IDLE_MS);
    e.pointer("pointerup", 250, 50, { altKey: true });
    expect(e.childNames("A")).toEqual(["Card"]);
    expect(e.saves()).toBe(before);
  });

  test("an Alt-drag reorder that lands places the copy, the original stays", () => {
    const e = editorOn({ Second: { x: 10, y: 70, width: 50, height: 20 } });
    e.frame(e.ids.A, "Second");
    e.click(35, 40);
    e.pointer("pointerdown", 35, 40, { altKey: true });
    e.pointer("pointermove", 35, 92, { altKey: true });
    e.pointer("pointerup", 35, 92, { altKey: true });
    const children = e.childNames("A");
    expect(children).toHaveLength(3);
    expect(children.slice(0, 2)).toEqual(["Card", "Second"]);
    expect(e.node(children[2]!).name).toBe("Card");
  });

  test("a handle brought back to where it started leaves the size as it was", () => {
    const e = editorOn();
    e.click(35, 40);
    e.pointer("pointerdown", 60, 35);
    e.pointer("pointermove", 80, 35);
    e.pointer("pointermove", 60, 35);
    e.pointer("pointerup", 60, 35);
    expect(e.node("Card").styles.width).toBeUndefined();
    // The same for an artboard with a size of its own.
    e.key("Escape");
    e.key("Escape");
    e.click(80, 90);
    e.pointer("pointerdown", 100, 50);
    e.pointer("pointermove", 150, 50);
    e.pointer("pointermove", 100, 50);
    e.pointer("pointerup", 100, 50);
    expect(e.node("A").styles.width).toBe("100px");
  });

  test("a side handle never fixes the other axis, even from a fractional box", () => {
    const e = editorOn({ Card: { x: 10, y: 10, width: 50, height: 50.5 } });
    e.click(35, 40);
    e.drag([60, 35], [75, 35]);
    expect(e.node("Card").styles.width).toBe("65px");
    expect(e.node("Card").styles.height).toBeUndefined();
  });

  test("Shift keeps the ratio even where an edge would snap", () => {
    const e = editorOn({ Card: { x: 10, y: 10, width: 50, height: 40 } });
    e.click(35, 30);
    e.drag([60, 50], [95, 50], { shiftKey: true });
    const { width, height } = e.node("Card").styles;
    expect(Number.parseFloat(width!) / Number.parseFloat(height!)).toBeCloseTo(1.25, 1);
  });
});

describe("review of #88: drags that outlive their node, Alt with snapping", () => {
  test("a node an agent locks while a drag waits idle stops following the drag", () => {
    const e = editorOn();
    e.pointer("pointerdown", 80, 90);
    e.pointer("pointermove", 90, 100);
    const lock = e.request({
      kind: "execute",
      name: "setNodeProps",
      input: { nodeIds: [e.ids.A], locked: true },
      author: AGENT,
    });
    e.advance(GESTURE_IDLE_MS);
    expect(e.replyTo(lock)).toMatchObject({ ok: true });
    expect(positionOf(e, "A")).toEqual({ x: 10, y: 10 });
    e.pointer("pointermove", 150, 150);
    e.pointer("pointerup", 150, 150);
    expect(positionOf(e, "A")).toEqual({ x: 10, y: 10 });
  });

  test("Alt resize with snapping lands the snapped edge on the guide", () => {
    const e = editorOn();
    e.click(80, 90);
    // From the center, both edges move: at 197 the right edge snaps to D's left edge, 200.
    e.drag([100, 50], [197, 50], { altKey: true });
    expect(e.node("A").styles.width).toBe("300px");
    expect(positionOf(e, "A")).toEqual({ x: -100, y: 0 });
  });
});

describe("delta review of #88: resumed drags, limits, Alt and Shift", () => {
  test("a drag resumed after its idle commit keeps what an agent changed meanwhile", () => {
    const e = editorOn({}, { blocks: { Card: { x: 0, y: 0, width: 100, height: 100 } } });
    e.click(35, 40);
    e.pointer("pointerdown", 60, 35);
    e.pointer("pointermove", 70, 35);
    const paint = e.request({
      kind: "execute",
      name: "setStyles",
      input: { nodeIds: [e.ids.Card], declarations: [{ property: "color", value: "red" }] },
      author: AGENT,
    });
    e.advance(GESTURE_IDLE_MS);
    expect(e.replyTo(paint)).toMatchObject({ ok: true });
    e.pointer("pointermove", 75, 35);
    e.pointer("pointerup", 75, 35);
    expect(e.node("Card").styles).toMatchObject({ color: "red", width: "65px" });
    // An absolute node moved the same way.
    e.run("setStyles", {
      nodeIds: [e.ids.Card],
      declarations: [
        { property: "position", value: "absolute" },
        { property: "left", value: "10px" },
        { property: "top", value: "10px" },
      ],
    });
    e.pointer("pointerdown", 35, 40);
    e.pointer("pointermove", 40, 40, { ctrlKey: true });
    const shade = e.request({
      kind: "execute",
      name: "setStyles",
      input: { nodeIds: [e.ids.Card], declarations: [{ property: "color", value: "blue" }] },
      author: AGENT,
    });
    e.advance(GESTURE_IDLE_MS);
    expect(e.replyTo(shade)).toMatchObject({ ok: true });
    e.pointer("pointermove", 45, 40, { ctrlKey: true });
    e.pointer("pointerup", 45, 40, { ctrlKey: true });
    expect(e.node("Card").styles).toMatchObject({ color: "blue", left: "20px" });
  });

  test("Alt on a node in flow resizes from its handle: layout places it, it cannot grow about its center", () => {
    const e = editorOn();
    e.click(35, 40);
    // Its left edge stays at 10: at 97 the right edge snaps to A's right edge, 100.
    e.drag([60, 35], [97, 35], { altKey: true });
    expect(e.node("Card").styles.width).toBe("90px");
  });

  test("a limit stops the handle where it shows, in a scaled or turned parent", () => {
    // Doubled: 25 of its own px show as Card's 50, and its maximum of 40 as 80.
    const doubled = { a: 2, b: 0, c: 0, d: 2 };
    const max = { ...EMPTY_METRICS.box.max, width: 40 };
    const e = editorOn(
      {},
      { metrics: { Card: { axes: doubled, box: { ...EMPTY_METRICS.box, max } } } },
    );
    e.click(35, 40);
    e.drag([60, 35], [90, 35], { ctrlKey: true });
    expect(e.node("Card").styles.width).toBe("40px");
    // Turned a quarter: the scene's height is its width, so its maximum width stops it.
    const most = { ...EMPTY_METRICS.box.max, width: 55 };
    const turned = editorOn(
      {},
      {
        metrics: {
          Card: { axes: { a: 0, b: 1, c: -1, d: 0 }, box: { ...EMPTY_METRICS.box, max: most } },
        },
      },
    );
    turned.click(35, 40);
    turned.drag([35, 60], [35, 70], { ctrlKey: true });
    expect(turned.node("Card").styles).toMatchObject({ width: "55px" });
    expect(turned.node("Card").styles).not.toHaveProperty("height");
  });

  test("Shift through zero keeps the ratio where a minimum stops the box", () => {
    const e = editorOn(
      {},
      { metrics: { Card: { box: { ...EMPTY_METRICS.box, min: { width: 20, height: 0 } } } } },
    );
    e.click(35, 40);
    e.drag([60, 60], [0, 0], { shiftKey: true });
    expect(e.node("Card").styles).toMatchObject({ width: "20px", height: "20px" });
  });
});
