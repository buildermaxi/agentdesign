// The gap and padding band of the canvas follows the layout (#208), read from what the HUD draws.
import { describe, expect, test } from "bun:test";
import type { Document } from "@opendesign/core";
import type { Rect } from "../src/camera.ts";
import { createEditor } from "../src/editor.ts";
import { SPACING_HIT_PX } from "../src/gestures.ts";
import { EMPTY_METRICS } from "../src/metrics.ts";
import { editor as sessionOn, page } from "./helpers.ts";

/** Where the frame under test is in the scene, and the size of each of its items. */
const ORIGIN = { x: 100, y: 100 };
const ITEM = { width: 50, height: 30 };

type Styles = Record<string, string>;

const px = (styles: Styles, property: string) => Number.parseFloat(styles[property] ?? "0");

/**
 * Flex layout of items of `ITEM`'s size, as much of it as the band needs: direction (reversed
 * too), wrapping, gaps and paddings, in a frame with the size its styles give or its content's.
 * With `trailing`, the last item has an auto margin before it: it goes to the end of its line.
 */
function layOut(
  styles: Styles,
  count: number,
  trailing = false,
): { box: Rect; items: Rect[]; margin: number } {
  const direction = styles["flex-direction"] ?? "row";
  const row = direction.startsWith("row");
  const [main, cross] = row ? [ITEM.width, ITEM.height] : [ITEM.height, ITEM.width];
  const mainGap = px(styles, row ? "column-gap" : "row-gap");
  const crossGap = px(styles, row ? "row-gap" : "column-gap");
  const [left, right] = [px(styles, "padding-left"), px(styles, "padding-right")];
  const [top, bottom] = [px(styles, "padding-top"), px(styles, "padding-bottom")];
  const given = styles[row ? "width" : "height"];
  const hug = count * main + (count - 1) * mainGap;
  const room =
    given === undefined ? hug : Number.parseFloat(given) - (row ? left + right : top + bottom);
  const perLine =
    styles["flex-wrap"] === "wrap"
      ? Math.max(1, Math.floor((room + mainGap) / (main + mainGap)))
      : count;
  const lines = Math.ceil(count / perLine);
  const crossSize = lines * cross + (lines - 1) * crossGap;
  const lastOffset = ((count - 1) % perLine) * (main + mainGap);
  const margin = trailing ? room - main - lastOffset : 0;
  const items = Array.from({ length: count }, (_, i): Rect => {
    const offset = (i % perLine) * (main + mainGap) + (i === count - 1 ? margin : 0);
    const along = direction.endsWith("-reverse") ? room - offset - main : offset;
    const across = Math.floor(i / perLine) * (cross + crossGap);
    return {
      x: ORIGIN.x + left + (row ? along : across),
      y: ORIGIN.y + top + (row ? across : along),
      ...ITEM,
    };
  });
  return {
    box: {
      ...ORIGIN,
      width: left + right + (row ? room : crossSize),
      height: top + bottom + (row ? crossSize : room),
    },
    items,
    margin,
  };
}

/** A canvas context that keeps the last frame's band (the fill at the band's opacity) and texts. */
function recordingContext() {
  const drawn: { band: Rect | null; texts: string[] } = { band: null, texts: [] };
  const alphas: number[] = [];
  const context = {
    globalAlpha: 1,
    save: () => alphas.push(context.globalAlpha),
    restore: () => (context.globalAlpha = alphas.pop() ?? 1),
    clearRect: () => Object.assign(drawn, { band: null, texts: [] }),
    fillRect(x: number, y: number, width: number, height: number) {
      if (context.globalAlpha < 1) drawn.band = { x, y, width, height };
    },
    fillText: (text: string) => drawn.texts.push(text),
    measureText: () => ({ width: 10 }),
  };
  const recorded = new Proxy(context, {
    get: (target, key) => Reflect.get(target, key) ?? (() => {}),
  });
  return { drawn, recorded };
}

/**
 * An editor whose one artboard holds a flex frame with `styles` and `count` items, selected, laid
 * out by `layOut` from the live document; frames run when `band` is read.
 */
function bandOn(styles: Styles, count = 3, { trailing = false } = {}) {
  const { session, doc, execute } = sessionOn();
  const { pageId } = execute("createPage", { name: "Home" }).output;
  const board = execute("createArtboard", { pageId, name: "A", width: 600, height: 600 }).output
    .nodeId as string;
  const add = (parent: string, index?: number) =>
    execute("createNode", {
      parent,
      type: "Frame",
      tag: "div",
      name: "Item",
      ...(index === undefined ? {} : { index }),
    }).output.nodeId as string;
  const frameId = add(board);
  const declare = (changes: Styles) => ({
    nodeIds: [frameId],
    declarations: Object.entries(changes).map(([property, value]) => ({ property, value })),
  });
  execute("setStyles", declare({ display: "flex", ...styles }));
  const items = Array.from({ length: count }, () => add(frameId));

  const { window, container } = page();
  // Without Web Animations, the camera goes at once where it is sent.
  Object.defineProperty(window.HTMLElement.prototype, "animate", { value: undefined });
  const { drawn, recorded } = recordingContext();
  Object.defineProperty(window.HTMLCanvasElement.prototype, "getContext", {
    value: () => recorded,
  });
  const queued: (() => void)[] = [];
  const watched = new Map<() => void, Set<unknown>>();
  class Recording {
    readonly targets = new Set<unknown>();
    constructor(callback: () => void) {
      watched.set(callback, this.targets);
    }
    observe(target: unknown) {
      this.targets.add(target);
    }
    unobserve(target: unknown) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  Object.assign(window, {
    ResizeObserver: Recording,
    requestAnimationFrame: (run: () => void) => queued.push(run),
  });
  const live = () => (doc as Document).nodes[frameId]!.styles as Styles;
  const order = () =>
    Object.keys(doc.relations)
      .filter((id) => doc.relations[id]!.parent === frameId)
      .toSorted((a, b) => (doc.relations[a]!.sortKey < doc.relations[b]!.sortKey ? -1 : 1));
  const created = createEditor(container, doc, {
    isMac: false,
    runCommand(name, input) {
      const result = session.execute(name, input, { author: { kind: "human" }, time: 1 });
      if (!result.ok) return result;
      created.applyPatches(result.patches);
      return { ok: true, output: result.output };
    },
    metrics: (id) => {
      const now = live();
      const ids = order();
      if (id === ids.at(-1)) {
        // The margin as laid out, as `getComputedStyle` gives an `auto` one.
        const { margin } = layOut(now, ids.length, trailing);
        return { ...EMPTY_METRICS, margins: { ...EMPTY_METRICS.margins, left: margin } };
      }
      if (id !== frameId) return EMPTY_METRICS;
      const side = (name: string) => px(now, `padding-${name}`);
      return {
        ...EMPTY_METRICS,
        box: {
          ...EMPTY_METRICS.box,
          padding: {
            top: side("top"),
            right: side("right"),
            bottom: side("bottom"),
            left: side("left"),
          },
        },
        gap: { column: px(now, "column-gap"), row: px(now, "row-gap") },
      };
    },
    measure: () => {
      const ids = order();
      const laid = layOut(live(), ids.length, trailing);
      return new Map<string, Rect>([
        [board, { x: 0, y: 0, width: 600, height: 600 }],
        [frameId, laid.box],
        ...ids.map((id, i) => [id, laid.items[i]!] as const),
      ]);
    },
  });
  const viewport = container.querySelector<HTMLElement>(".od-viewport")!;
  Object.defineProperty(viewport, "clientWidth", { value: 1000 });
  Object.defineProperty(viewport, "clientHeight", { value: 1000 });
  const canvas = container.querySelector(".od-hud");
  const frames = () => {
    for (let i = 0; queued.length > 0 && i < 50; i++) {
      for (const run of queued.splice(0)) run();
      for (const [callback, targets] of watched) if (targets.has(canvas)) callback();
    }
  };
  const camera = () => {
    const layer = container.querySelector<HTMLElement>(".od-camera")!;
    const values = /matrix3d\((.*)\)/.exec(layer.style.transform)![1]!.split(",").map(Number);
    return { zoom: values[0]!, x: values[12]!, y: values[13]! };
  };
  created.select([frameId]);
  frames();
  const send = (type: string, x: number, y: number) => {
    const { zoom, x: left, y: top } = camera();
    viewport.dispatchEvent(
      new window.PointerEvent(type, {
        clientX: x * zoom + left,
        clientY: y * zoom + top,
        button: 0,
        pointerId: 1,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
  };
  return {
    editor: created,
    items,
    viewport,
    send,
    camera,
    frames,
    laidOut: () => layOut(live(), order().length, trailing),
    styles: live,
    /** The spacing band the HUD shows now, in scene coordinates, and its label. */
    band(): { rect: Rect; label: string | undefined } | null {
      frames();
      if (drawn.band === null) return null;
      const { zoom, x, y } = camera();
      return {
        rect: {
          x: (drawn.band.x - x) / zoom,
          y: (drawn.band.y - y) / zoom,
          width: drawn.band.width / zoom,
          height: drawn.band.height / zoom,
        },
        label: drawn.texts.find((text) => /^(row-gap|column-gap|padding-)/.test(text)),
      };
    },
    /** A change made elsewhere: the properties panel, an agent. */
    change(name: string, input: unknown) {
      const result = session.execute(name, input, {
        author: { kind: "agent", id: "claude" },
        time: 2,
      });
      if (!result.ok) throw new Error(result.message);
      created.applyPatches(result.patches);
    },
    set(changes: Styles) {
      this.change("setStyles", declare(changes));
    },
    undo() {
      const result = session.undo();
      if (!result.ok) throw new Error(result.message);
      created.applyPatches(result.patches);
    },
    addItem(index: number) {
      this.change("createNode", {
        parent: frameId,
        type: "Frame",
        tag: "div",
        name: "New",
        index,
      });
    },
  };
}

type Band = ReturnType<typeof bandOn>;

/** The space between items `a` and `b` (the one first on screen) along `axis`, as laid out now. */
function space(e: Band, a: number, b: number, axis: "x" | "y"): Rect {
  const items = e.laidOut().items;
  const [first, second] = [items[a]!, items[b]!];
  const size = axis === "x" ? "width" : "height";
  const gap = second[axis] - first[axis] - first[size];
  const thick = Math.max(gap, SPACING_HIT_PX);
  return {
    ...first,
    [axis]: first[axis] + first[size] - (thick - gap) / 2,
    [size]: thick,
  };
}

describe("the band of a gap being dragged", () => {
  const cases = [
    { direction: "row", property: "column-gap", axis: "x", sign: 1, pair: [1, 2] },
    { direction: "row-reverse", property: "column-gap", axis: "x", sign: -1, pair: [2, 1] },
    { direction: "column", property: "row-gap", axis: "y", sign: 1, pair: [1, 2] },
    { direction: "column-reverse", property: "row-gap", axis: "y", sign: -1, pair: [2, 1] },
  ] as const;
  for (const { direction, property, axis, sign, pair } of cases) {
    test(`${direction}: it is the space between the two items at every step, on the gap pressed`, () => {
      const e = bandOn({ "flex-direction": direction, [property]: "20px" });
      const start = space(e, pair[0], pair[1], axis);
      const from = { x: start.x + start.width / 2, y: start.y + start.height / 2 };
      e.send("pointermove", from.x, from.y);
      expect(e.band()).toEqual({ rect: start, label: `${property} 20` });
      e.send("pointerdown", from.x, from.y);
      for (const value of [12, 3, 0, 35, 8]) {
        const moved = sign * (value - 20);
        e.send(
          "pointermove",
          from.x + (axis === "x" ? moved : 0),
          from.y + (axis === "y" ? moved : 0),
        );
        expect(e.styles()[property]).toBe(`${value}px`);
        expect(e.band()).toEqual({
          rect: space(e, pair[0], pair[1], axis),
          label: `${property} ${value}`,
        });
      }
    });
  }

  test("between wrapped lines, it follows the lines", () => {
    const e = bandOn({ "flex-wrap": "wrap", width: "120px", "row-gap": "10px" });
    // Two items, then one: the band runs across them all.
    e.send("pointerdown", 120, 135);
    e.send("pointermove", 120, 145);
    expect(e.band()).toEqual({
      rect: { x: 100, y: 130, width: 100, height: 20 },
      label: "row-gap 20",
    });
    e.send("pointermove", 120, 100);
    expect(e.band()).toEqual({
      rect: { x: 100, y: 127, width: 100, height: 6 },
      label: "row-gap 0",
    });
  });

  test("none while the drag wraps the items of the gap pressed; it is back with the gap", () => {
    const e = bandOn({ "flex-wrap": "wrap", width: "180px", "column-gap": "10px" });
    // Between the second and the third item, which wraps past a gap of 15.
    e.send("pointerdown", 215, 115);
    e.send("pointermove", 225, 115);
    expect(e.laidOut().items[2]).toMatchObject({ x: 100, y: 130 });
    expect(e.band()).toBeNull();
    e.send("pointermove", 217, 115);
    expect(e.band()).toEqual({ rect: space(e, 1, 2, "x"), label: "column-gap 12" });
  });

  test("none once an item pushed to the end by an auto margin wraps; back with the gap", () => {
    const e = bandOn({ "flex-wrap": "wrap", width: "110px", "column-gap": "10px" }, 2, {
      trailing: true,
    });
    e.send("pointerdown", 155, 115);
    expect(e.band()).toEqual({ rect: space(e, 0, 1, "x"), label: "column-gap 10" });
    // It wraps where it was along the row: still past the end of the first item.
    e.send("pointermove", 165, 115);
    expect(e.laidOut().items[1]).toMatchObject({ x: 160, y: 130 });
    expect(e.band()).toBeNull();
    e.send("pointermove", 153, 115);
    expect(e.band()).toEqual({ rect: space(e, 0, 1, "x"), label: "column-gap 8" });
  });

  test("it stays on the items of the gap pressed when one comes before them", () => {
    const e = bandOn({ "column-gap": "10px" });
    e.send("pointerdown", 155, 115);
    e.addItem(0);
    expect(e.band()?.rect).toEqual(space(e, 1, 2, "x"));
    // Parted by a new item, the gap pressed is no more.
    e.addItem(2);
    expect(e.band()).toBeNull();
  });
});

describe("the band of a padding being dragged", () => {
  for (const [side, axis, sign] of [
    ["top", "y", 1],
    ["bottom", "y", -1],
    ["left", "x", 1],
    ["right", "x", -1],
  ] as const) {
    test(`padding-${side}: it is the padding as laid out at every step`, () => {
      const property = `padding-${side}`;
      const e = bandOn({ [property]: "20px" });
      /** The band of a padding of `value`, from the frame's box now. */
      const expected = (value: number): Rect => {
        const { box } = e.laidOut();
        const thick = Math.max(value, SPACING_HIT_PX);
        const along = axis === "x" ? "width" : "height";
        const far = side === "bottom" || side === "right" ? box[along] - thick : 0;
        return { ...box, [axis]: box[axis] + far, [along]: thick };
      };
      const start = expected(20);
      const from = { x: start.x + start.width / 2, y: start.y + start.height / 2 };
      e.send("pointerdown", from.x, from.y);
      for (const value of [12, 0, 35]) {
        const moved = sign * (value - 20);
        e.send(
          "pointermove",
          from.x + (axis === "x" ? moved : 0),
          from.y + (axis === "y" ? moved : 0),
        );
        expect(e.styles()[property]).toBe(`${value}px`);
        expect(e.band()).toEqual({ rect: expected(value), label: `${property} ${value}` });
      }
    });
  }
});

describe("the band under a still pointer", () => {
  test("it follows a gap changed elsewhere, and its undo", () => {
    const e = bandOn({ "column-gap": "20px" });
    e.send("pointermove", 152, 115);
    expect(e.band()).toEqual({ rect: space(e, 0, 1, "x"), label: "column-gap 20" });
    e.set({ "column-gap": "8px" });
    expect(e.band()).toEqual({ rect: space(e, 0, 1, "x"), label: "column-gap 8" });
    e.undo();
    expect(e.band()).toEqual({ rect: space(e, 0, 1, "x"), label: "column-gap 20" });
  });

  test("it goes, with its cursor, when the layout takes the gap from under the pointer", () => {
    const e = bandOn({ "column-gap": "20px" });
    e.send("pointermove", 165, 115);
    expect(e.viewport.style.cursor).toBe("col-resize");
    e.set({ "column-gap": "0px" });
    expect(e.band()).toBeNull();
    expect(e.viewport.style.cursor).toBe("");
    e.undo();
    expect(e.band()?.label).toBe("column-gap 20");
  });

  test("it follows a padding changed elsewhere", () => {
    const e = bandOn({ "padding-top": "20px" });
    e.send("pointermove", 135, 103);
    expect(e.band()?.rect.height).toBe(20);
    e.set({ "padding-top": "9px" });
    expect(e.band()).toEqual({
      rect: { x: 100, y: 100, width: 150, height: 9 },
      label: "padding-top 9",
    });
  });

  test("it goes when the pointer leaves the canvas, and stays gone as the spacing changes", () => {
    const e = bandOn({ "column-gap": "20px" });
    e.send("pointermove", 155, 115);
    expect(e.band()).not.toBeNull();
    e.send("pointerleave", -300, 115);
    expect(e.band()).toBeNull();
    expect(e.viewport.style.cursor).toBe("");
    e.set({ "column-gap": "12px" });
    expect(e.band()).toBeNull();
  });
});
