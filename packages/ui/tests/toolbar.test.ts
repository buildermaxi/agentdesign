import { describe, expect, test } from "bun:test";
import type { Document } from "@opendesign/core";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

type Editor = ReturnType<typeof editorOn>;

const documentOf = (e: Editor) => (e.ask({ kind: "read" }) as { document: Document }).document;
const button = (e: Editor, label: string) =>
  e.container.querySelector<HTMLButtonElement>(`.od-toolbar [aria-label^="${label}"]`)!;
const pressed = (e: Editor) =>
  Array.from(e.container.querySelectorAll('.od-toolbar [aria-pressed="true"]'), (one) =>
    one.getAttribute("aria-label"),
  );
const options = (e: Editor) =>
  Array.from(e.container.querySelectorAll<HTMLElement>(".od-action-menu .od-option"));
const option = (e: Editor, id: string) => options(e).find((one) => one.dataset.value === id)!;
/** The nodes of the document that were not in `before`. */
const added = (e: Editor, before: Document) => {
  const after = documentOf(e);
  return Object.keys(after.nodes)
    .filter((id) => !Object.hasOwn(before.nodes, id))
    .map((id) => Object.assign({ id, relation: after.relations[id]! }, after.nodes[id]!));
};
const undo = (e: Editor) => e.ask({ kind: "undo" });

describe("the tools", () => {
  test.each([
    ["f", "Frame Tool"],
    ["t", "Text Tool"],
    ["c", "Comment Tool"],
    ["h", "Hand Tool"],
  ])("%s or a press on its button picks the %s, and shows it", async (key, label) => {
    const e = editorOn();
    await settle();
    expect(pressed(e)).toEqual(["Move Tool"]);
    e.key(key);
    await settle();
    expect(pressed(e)).toEqual([label]);
    e.key("v");
    await settle();
    expect(pressed(e)).toEqual(["Move Tool"]);
    button(e, label).click();
    await settle();
    expect(pressed(e)).toEqual([label]);
    button(e, "Move Tool").click();
    await settle();
    expect(pressed(e)).toEqual(["Move Tool"]);
  });

  test("Space shows the hand while it is held, and the tool picked is back after", async () => {
    const e = editorOn();
    e.key("f");
    e.keyEvent("keydown", " ");
    await settle();
    expect(pressed(e)).toEqual(["Hand Tool"]);
    e.keyEvent("keyup", " ");
    await settle();
    expect(pressed(e)).toEqual(["Frame Tool"]);
  });

  test("the hand pans with every press until another tool is picked", () => {
    const e = editorOn({}, { animations: false });
    e.key("h");
    const before = e.shownCamera();
    e.drag([20, 20], [50, 60]);
    e.drag([20, 20], [30, 20]);
    const after = e.shownCamera();
    expect([after.x - before.x, after.y - before.y]).toEqual([40, 40]);
    expect(e.selected()).toEqual([]);
    e.doubleClick(20, 20);
    expect(e.selected()).toEqual([]);
    e.key("Escape");
    e.click(60, 60);
    expect(e.selected()).toEqual(["Card"]);
  });

  test("Space on a button of the bar presses it: the canvas does not pan", async () => {
    const e = editorOn();
    await settle();
    button(e, "Hand Tool").dispatchEvent(
      new e.window.KeyboardEvent("keydown", { key: " ", bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(pressed(e)).toEqual(["Move Tool"]);
  });

  test("a press on the bar ends what is typed in a field, then picks the tool", async () => {
    const e = editorOn();
    e.click(20, 20);
    await settle();
    const field = e.container.querySelector<HTMLInputElement>(
      '.od-panel[data-side="right"] input',
    )!;
    field.focus();
    const frame = button(e, "Frame Tool");
    expect(frame.disabled).toBe(false);
    frame.dispatchEvent(
      new e.window.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event,
    );
    expect(e.window.document.activeElement === (field as unknown)).toBe(false);
    frame.click();
    await settle();
    expect(pressed(e)).toEqual(["Frame Tool"]);
  });
});

describe("the frame tool", () => {
  test("draws an artboard on empty canvas, one history entry, selected", async () => {
    const e = editorOn();
    const before = documentOf(e);
    const saves = e.saves();
    e.key("f");
    // From the bottom right corner to the top left one.
    e.drag([170, 280], [120.4, 180]);
    const [board] = added(e, before);
    expect(board).toMatchObject({
      type: "Frame",
      name: "Artboard",
      relation: { parent: Object.keys(before.pages)[0]!, position: { x: 120, y: 180 } },
    });
    expect(board!.styles).toMatchObject({ width: "50px", height: "100px", display: "flex" });
    expect(e.selected()).toEqual([board!.id]);
    expect(e.saves()).toBe(saves + 1);
    await settle();
    // One frame, then the move tool is back.
    expect(pressed(e)).toEqual(["Move Tool"]);
    undo(e);
    expect(added(e, before)).toEqual([]);

    e.key("f");
    e.drag([120, 180], [130, 190]);
    e.key("f");
    e.drag([140, 180], [150, 190]);
    expect(added(e, before).map(({ name }) => name)).toEqual(["Artboard", "Artboard 2"]);
  });

  test("draws a child of the frame the drag starts in, with a fixed size and no offset", () => {
    const e = editorOn({}, { metrics: {} });
    const before = documentOf(e);
    e.key("f");
    e.drag([15, 45], [95, 75]);
    const [child] = added(e, before);
    expect(child).toMatchObject({ type: "Frame", tag: "div", relation: { parent: e.ids.Card } });
    expect(child!.styles).toEqual({ width: "80px", height: "30px" });
    // Under Inner, whose middle is above the press.
    expect(e.childNames("Card")).toEqual(["Inner", child!.id]);
    undo(e);
    expect(added(e, before)).toEqual([]);
  });

  test("in a row, the frame keeps the width it was drawn with", () => {
    const e = editorOn();
    e.run("setStyles", {
      nodeIds: [e.ids.Card],
      declarations: [{ property: "display", value: "flex" }],
    });
    const before = documentOf(e);
    e.key("f");
    e.drag([15, 45], [95, 75]);
    const { styles } = added(e, before)[0]!;
    // What a resize of a child of the row writes.
    expect(styles.width).toBe("80px");
    expect(styles["flex-shrink"]).toBe("0");
  });

  test("a click draws nothing and keeps the tool; Escape drops the drawing, then the tool", async () => {
    const e = editorOn();
    const before = documentOf(e);
    e.key("f");
    e.click(150, 150);
    e.pointer("pointerdown", 150, 150);
    e.pointer("pointermove", 180, 180);
    e.key("Escape");
    e.pointer("pointerup", 180, 180);
    await settle();
    expect(added(e, before)).toEqual([]);
    expect(pressed(e)).toEqual(["Frame Tool"]);
    e.key("Escape");
    await settle();
    expect(pressed(e)).toEqual(["Move Tool"]);
  });

  test("what cannot hold a frame passes it to the frame around it", () => {
    const e = editorOn({ Line: { x: 60, y: 60, width: 30, height: 30 } });
    const line = e.run("createNode", { parent: e.ids.A, type: "Frame", tag: "p", name: "Line" });
    e.names.set(line.nodeId!, "Line");
    const before = documentOf(e);
    e.key("f");
    e.drag([65, 65], [85, 85]);
    // Beside the paragraph, in the artboard, which takes it.
    expect(added(e, before)[0]).toMatchObject({ relation: { parent: e.ids.A } });
  });
});

/** Places child `name` at `left`, `top`, 20 × 20, out of the flow. */
const absolute = (e: Editor, name: "Card" | "Second" | "Third", left: number, top: number) =>
  e.run("setStyles", {
    nodeIds: [(e.ids as Record<string, string>)[name]!],
    declarations: Object.entries({
      position: "absolute",
      left: `${left}px`,
      top: `${top}px`,
      width: "20px",
      height: "20px",
    }).map(([property, value]) => ({ property, value })),
  });

describe("align and distribute", () => {
  const block = { x: 0, y: 0, width: 100, height: 100 };

  test("aligns absolute children, as one history entry", async () => {
    const e = editorOn(
      {
        Card: { x: 10, y: 10, width: 20, height: 20 },
        Second: { x: 50, y: 60, width: 20, height: 20 },
      },
      { blocks: { Card: block, Second: block } },
    );
    e.frame(e.ids.A, "Second");
    absolute(e, "Card", 10, 10);
    absolute(e, "Second", 50, 60);
    e.advance(3_600_000);
    e.click(12, 12, { ctrlKey: true });
    e.click(60, 70, { ctrlKey: true, shiftKey: true });
    expect(e.selected()).toEqual(["Card", "Second"]);
    const saves = e.saves();
    e.menu("align-left");
    expect(e.node("Card").styles).toMatchObject({ left: "10px", top: "10px" });
    expect(e.node("Second").styles).toMatchObject({ left: "10px", top: "60px" });
    expect(e.saves()).toBe(saves + 1);
    undo(e);
    expect(e.node("Second").styles).toMatchObject({ left: "50px", top: "60px" });
    e.menu("align-bottom");
    expect(e.node("Card").styles).toMatchObject({ left: "10px", top: "60px" });
    undo(e);
    expect(e.node("Card").styles).toMatchObject({ left: "10px", top: "10px" });
  });

  test("a transformed absolute child moves by what is seen, its transform kept", () => {
    // Laid out at 50, shown at 60.
    const shifted = {
      placement: { block, box: { x: 50, y: 60, width: 20, height: 20 } },
    };
    const e = editorOn(
      {
        Card: { x: 10, y: 10, width: 20, height: 20 },
        Second: { x: 60, y: 60, width: 20, height: 20 },
      },
      { blocks: { Card: block }, metrics: { Second: shifted } },
    );
    e.frame(e.ids.A, "Second");
    absolute(e, "Card", 10, 10);
    absolute(e, "Second", 50, 60);
    e.advance(3_600_000);
    e.click(12, 12, { ctrlKey: true });
    e.click(70, 70, { ctrlKey: true, shiftKey: true });
    expect(e.selected()).toEqual(["Card", "Second"]);
    e.menu("align-left");
    // Shown at 10, where the other is.
    expect(e.node("Second").styles).toMatchObject({ left: "0px", top: "60px" });
    undo(e);
    expect(e.node("Second").styles).toMatchObject({ left: "50px", top: "60px" });
  });

  test("distributes absolute children, as one history entry", () => {
    const e = editorOn(
      {
        Card: { x: 0, y: 10, width: 20, height: 20 },
        Second: { x: 25, y: 60, width: 20, height: 20 },
        Third: { x: 80, y: 30, width: 20, height: 20 },
      },
      { blocks: { Card: block, Second: block, Third: block } },
    );
    e.frame(e.ids.A, "Second");
    e.frame(e.ids.A, "Third");
    absolute(e, "Card", 0, 10);
    absolute(e, "Second", 25, 60);
    absolute(e, "Third", 80, 30);
    e.advance(3_600_000);
    e.click(10, 12, { ctrlKey: true });
    e.click(35, 70, { ctrlKey: true, shiftKey: true });
    e.click(90, 40, { ctrlKey: true, shiftKey: true });
    expect(e.selected()).toEqual(["Card", "Second", "Third"]);
    const lefts = () => ["Card", "Second", "Third"].map((name) => e.node(name).styles.left);
    const saves = e.saves();
    e.menu("distribute-horizontally");
    expect(lefts()).toEqual(["0px", "40px", "80px"]);
    expect(e.node("Second").styles.top).toBe("60px");
    expect(e.saves()).toBe(saves + 1);
    undo(e);
    expect(lefts()).toEqual(["0px", "25px", "80px"]);
  });

  test("distributes artboards by their positions, as one history entry", () => {
    const e = editorOn({
      D: { x: 130, y: 20, width: 100, height: 100 },
      Second: { x: 400, y: 50, width: 100, height: 100 },
    });
    const pageId = e.node("A").relation.parent;
    const board = e.run("createArtboard", { pageId, name: "Second", width: 100, height: 100 });
    e.ids.Second = board.nodeId!;
    e.names.set(board.nodeId!, "Second");
    e.run("setArtboardPositions", {
      positions: [
        { nodeId: e.ids.D, x: 130, y: 20 },
        { nodeId: e.ids.Second, x: 400, y: 50 },
      ],
    });
    e.advance(3_600_000);
    e.menu("select-all");
    expect(e.selected()).toEqual(["A", "D", "Second"]);
    const positions = () =>
      ["A", "D", "Second"].map((name) => {
        const { x, y } = e.node(name).relation.position!;
        return [x, y];
      });
    e.menu("distribute-horizontally");
    expect(positions()).toEqual([
      [0, 0],
      [200, 20],
      [400, 50],
    ]);
    undo(e);
    expect(positions()[1]).toEqual([130, 20]);
    e.menu("align-top");
    expect(positions()).toEqual([
      [0, 0],
      [130, 0],
      [400, 0],
    ]);
    undo(e);
    expect(positions()[2]).toEqual([400, 50]);
  });

  test("what its container places is not aligned: the menu is disabled and says why", async () => {
    const e = editorOn({ Second: { x: 60, y: 60, width: 20, height: 20 } });
    e.frame(e.ids.A, "Second");
    e.click(15, 15, { ctrlKey: true });
    e.click(70, 70, { ctrlKey: true, shiftKey: true });
    expect(e.selected()).toEqual(["Card", "Second"]);
    const before = e.saves();
    e.menu("align-left");
    expect(e.saves()).toBe(before);
    await settle();
    button(e, "Align and distribute").click();
    await settle();
    expect(options(e).every((one) => one.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(e.container.querySelector(".od-action-menu-note")!.textContent).toContain(
      "its alignment",
    );
    option(e, "align-left").click();
    await settle();
    expect(e.saves()).toBe(before);
  });

  test("two artboards align from the bar's menu, and are too few to distribute", async () => {
    const e = editorOn({ D: { x: 200, y: 30, width: 100, height: 100 } });
    e.run("setArtboardPositions", { positions: [{ nodeId: e.ids.D, x: 200, y: 30 }] });
    e.menu("select-all");
    await settle();
    button(e, "Align and distribute").click();
    await settle();
    expect(option(e, "distribute-vertically").getAttribute("aria-disabled")).toBe("true");
    expect(e.container.querySelector(".od-action-menu-note")!.textContent).toContain("three");
    option(e, "align-top").click();
    await settle();
    expect(e.node("D").relation.position).toEqual({ x: 200, y: 0 });
    expect(options(e)).toEqual([]);
  });
});

describe("the zoom", () => {
  test("shows the canvas's zoom, and its menu runs the View menu's actions", async () => {
    const e = editorOn();
    await settle();
    expect(button(e, "Zoom").textContent).toBe("100%");
    button(e, "Zoom").click();
    await settle();
    expect(options(e).map((one) => one.dataset.value)).toEqual([
      "zoom-in",
      "zoom-out",
      "zoom-to-100",
      "zoom-to-fit",
      "zoom-to-selection",
    ]);
    option(e, "zoom-in").click();
    await settle();
    expect(button(e, "Zoom").textContent).toBe("200%");
    e.menu("zoom-out");
    e.menu("zoom-out");
    await settle();
    expect(button(e, "Zoom").getAttribute("aria-label")).toBe("Zoom: 50%");
  });

  test("another document starts with its own zoom and the move tool", async () => {
    const e = editorOn();
    const text = JSON.stringify(documentOf(e));
    e.menu("zoom-in");
    e.key("h");
    e.load(text);
    await settle();
    expect(button(e, "Zoom").textContent).toBe("100%");
    expect(pressed(e)).toEqual(["Move Tool"]);
  });
});
