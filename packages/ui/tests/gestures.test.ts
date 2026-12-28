import { describe, expect, test } from "bun:test";
import type { Rect } from "../src/camera.ts";
import {
  DROP_EDGE_SHARE,
  gapZones,
  type ItemFlow,
  type Handle,
  HANDLE_HIT_PX,
  handleAt,
  handleCursor,
  HANDLES,
  inMiddle,
  paddingZones,
  resizeBox,
  roundBox,
  snapMove,
  snapResize,
  topmost,
} from "../src/gestures.ts";
import { EMPTY_METRICS } from "../src/metrics.ts";
import {
  moveArtboardSteps,
  moveAbsoluteSteps,
  moveKind,
  nudgeAbsoluteSteps,
  resizable,
  resizeSteps,
} from "../src/translate.ts";
import { editor } from "./helpers.ts";

const BOX: Rect = { x: 100, y: 100, width: 200, height: 100 };
const NONE = { keepRatio: false, fromCenter: false };
const ZERO = { top: 0, right: 0, bottom: 0, left: 0 };

describe("resize handles", () => {
  test("eight handles; a corner wins where it overlaps a side; each has its cursor", () => {
    expect(HANDLES).toHaveLength(8);
    expect(handleAt(BOX, { x: 100, y: 100 })).toEqual({ x: -1, y: -1 });
    expect(handleAt(BOX, { x: 200, y: 200 + HANDLE_HIT_PX / 2 - 1 })).toEqual({ x: 0, y: 1 });
    expect(handleAt(BOX, { x: 300 + HANDLE_HIT_PX / 2 + 1, y: 150 })).toBeNull();
    expect(handleAt(BOX, { x: 200, y: 150 })).toBeNull();
    // A tiny box: its corners overlap its sides, and win.
    const tiny = { x: 0, y: 0, width: 4, height: 4 };
    expect(handleAt(tiny, { x: 2, y: 0 })).toEqual({ x: -1, y: -1 });
    const cursors = HANDLES.map(handleCursor);
    expect(new Set(cursors)).toEqual(
      new Set(["nwse-resize", "nesw-resize", "ns-resize", "ew-resize"]),
    );
  });

  test("a handle moves its edges; the opposite ones stay", () => {
    const cases: [Handle, { x: number; y: number }, Rect][] = [
      [
        { x: 1, y: 1 },
        { x: 10, y: 20 },
        { x: 100, y: 100, width: 210, height: 120 },
      ],
      [
        { x: -1, y: -1 },
        { x: 10, y: 20 },
        { x: 110, y: 120, width: 190, height: 80 },
      ],
      [
        { x: 0, y: 1 },
        { x: 50, y: 20 },
        { x: 100, y: 100, width: 200, height: 120 },
      ],
      [
        { x: -1, y: 0 },
        { x: -30, y: 99 },
        { x: 70, y: 100, width: 230, height: 100 },
      ],
      // Past the opposite edge: the size stops at zero.
      [
        { x: 1, y: 0 },
        { x: -500, y: 0 },
        { x: 100, y: 100, width: 0, height: 100 },
      ],
    ];
    for (const [handle, delta, expected] of cases) {
      expect(resizeBox(BOX, handle, delta, NONE)).toEqual(expected);
    }
  });

  test("Shift keeps the ratio; Alt grows from the center", () => {
    expect(resizeBox(BOX, { x: 1, y: 1 }, { x: 100, y: 0 }, { ...NONE, keepRatio: true })).toEqual({
      x: 100,
      y: 100,
      width: 300,
      height: 150,
    });
    // A side handle with Shift: the other size follows, centered.
    expect(resizeBox(BOX, { x: 0, y: 1 }, { x: 0, y: 50 }, { ...NONE, keepRatio: true })).toEqual({
      x: 50,
      y: 100,
      width: 300,
      height: 150,
    });
    expect(resizeBox(BOX, { x: 1, y: 0 }, { x: 10, y: 0 }, { ...NONE, fromCenter: true })).toEqual({
      x: 90,
      y: 100,
      width: 220,
      height: 100,
    });
  });

  test("a box is rounded by its edges", () => {
    expect(roundBox({ x: 0.4, y: 0.6, width: 10.2, height: 10.2 })).toEqual({
      x: 0,
      y: 1,
      width: 11,
      height: 10,
    });
  });
});

describe("snapping", () => {
  const target: Rect = { x: 400, y: 0, width: 100, height: 50 };

  test("a moved box's nearest edge or center lands on a target's, with a guide", () => {
    const moved = snapMove({ x: 297, y: 22, width: 100, height: 10 }, [target], 6);
    // Its right edge (397) lands on 400; its center (27) on the target's center (25).
    expect(moved.box).toEqual({ x: 300, y: 20, width: 100, height: 10 });
    expect(moved.guides).toEqual([
      { from: { x: 400, y: 0 }, to: { x: 400, y: 50 } },
      { from: { x: 300, y: 25 }, to: { x: 500, y: 25 } },
    ]);
    expect(snapMove({ x: 290, y: 100, width: 100, height: 10 }, [target], 6).guides).toEqual([]);
    // A distance of zero: snapping is off.
    expect(snapMove({ x: 297, y: 22, width: 100, height: 10 }, [target], 0).box.x).toBe(297);
  });

  test("a resize snaps only the edges its handle moves", () => {
    const start = { x: 300, y: 30, width: 97, height: 17 };
    const right = snapResize(start, { x: 1, y: 0 }, [target], 6);
    expect(right.box).toEqual({ x: 300, y: 30, width: 100, height: 17 });
    const left = snapResize({ x: 403, y: 0, width: 50, height: 10 }, { x: -1, y: 0 }, [target], 6);
    expect(left.box).toEqual({ x: 400, y: 0, width: 53, height: 10 });
    expect(snapResize(start, { x: 0, y: 1 }, [target], 6).box).toEqual({
      ...start,
      height: 20,
    });
  });
});

const ROW: ItemFlow = { axis: "x", reverse: false, wrap: false, grid: false };
const COLUMN: ItemFlow = { ...ROW, axis: "y" };
const WRAP: ItemFlow = { ...ROW, wrap: true };
/** Items 50 by 20, at these places. */
const cells = (...at: [x: number, y: number][]): Rect[] =>
  at.map(([x, y]) => ({ x, y, width: 50, height: 20 }));

describe("spacing handles", () => {
  test("a gap between items side by side is a column gap, one above the other a row gap", () => {
    const items: Rect[] = [
      { x: 0, y: 0, width: 50, height: 20 },
      { x: 60, y: 0, width: 50, height: 20 },
      // Wrapped to the next line: the row gap between the lines, across all the items.
      { x: 0, y: 30, width: 50, height: 20 },
    ];
    const zones = gapZones(items, WRAP);
    expect(zones).toEqual([
      {
        kind: "gap",
        property: "column-gap",
        item: 1,
        axis: "x",
        sign: 1,
        rect: { x: 50, y: 0, width: 10, height: 20 },
      },
      {
        kind: "gap",
        property: "row-gap",
        item: 2,
        axis: "y",
        sign: 1,
        rect: { x: 0, y: 20, width: 110, height: 10 },
      },
    ]);
    const column = gapZones([items[0]!, items[2]!], COLUMN);
    expect(column.map((zone) => [zone.property, zone.rect])).toEqual([
      ["row-gap", { x: 0, y: 20, width: 50, height: 10 }],
    ]);
    // Reversed: the items come in document order from the end.
    expect(gapZones([items[1]!, items[0]!], { ...ROW, reverse: true })).toHaveLength(1);
    // A gap thinner than the minimum takes the pointer over the minimum, centered.
    const touching = gapZones(
      [
        { x: 0, y: 0, width: 50, height: 20 },
        { x: 50, y: 0, width: 50, height: 20 },
      ],
      ROW,
      6,
    );
    expect(touching[0]?.rect).toEqual({ x: 47, y: 0, width: 6, height: 20 });
  });

  test("padding bands lie inside the border, at least the minimum thick; inward grows them", () => {
    const border = { top: 1, right: 1, bottom: 1, left: 1 };
    const zones = paddingZones(BOX, border, { ...ZERO, top: 10 }, 4);
    const byProperty = Object.fromEntries(zones.map((zone) => [zone.property, zone]));
    expect(byProperty["padding-top"]).toMatchObject({
      sign: 1,
      rect: { x: 101, y: 101, width: 198, height: 10 },
    });
    expect(byProperty["padding-bottom"]).toMatchObject({
      sign: -1,
      rect: { x: 101, y: 195, width: 198, height: 4 },
    });
    expect(byProperty["padding-right"]).toMatchObject({ axis: "x", sign: -1 });
  });
});

describe("spacing handles: review of #88", () => {
  test("reversed, a gap grows the other way", () => {
    const left = { x: 0, y: 0, width: 50, height: 20 };
    const right = { x: 60, y: 0, width: 50, height: 20 };
    // In document order: the first item is on the right in a `row-reverse`.
    expect(gapZones([right, left], { ...ROW, reverse: true })[0]).toMatchObject({
      property: "column-gap",
      sign: -1,
    });
    expect(gapZones([left, right], ROW)[0]).toMatchObject({ property: "column-gap", sign: 1 });
  });

  test("items that wrap have a row gap between their lines", () => {
    const items: Rect[] = [
      { x: 0, y: 0, width: 50, height: 20 },
      { x: 60, y: 0, width: 50, height: 30 },
      { x: 0, y: 40, width: 50, height: 20 },
      { x: 60, y: 40, width: 50, height: 20 },
    ];
    const rows = gapZones(items, WRAP).filter((zone) => zone.property === "row-gap");
    expect(rows.map((zone) => zone.rect)).toEqual([{ x: 0, y: 30, width: 110, height: 10 }]);
  });
});

/** As `measureElements`: a single-precision screen length, divided by the zoom. */
const shown = (value: number, zoom: number) => Math.fround(value * zoom) / zoom;

describe("spacing handles: boxes read back from the screen (#208)", () => {
  test("items that touch have a gap between them, whatever the rounding of the zoom", () => {
    const size = 33.328125;
    for (const zoom of [0.02, 0.07, 0.37, 0.9, 1.1, 3.3]) {
      for (const axis of ["x", "y"] as const) {
        const items = Array.from({ length: 8 }, (_, i): Rect => {
          const along = shown(i * size, zoom);
          const length = shown(size, zoom);
          return axis === "x"
            ? { x: along, y: 0, width: length, height: 20 }
            : { x: 0, y: along, width: 20, height: length };
        });
        const zones = gapZones(items, axis === "x" ? ROW : COLUMN, 6);
        expect(zones.map((zone) => [zone.property, zone.item])).toEqual(
          items.slice(1).map((_, i) => [axis === "x" ? "column-gap" : "row-gap", i + 1]),
        );
        for (const [i, { rect }] of zones.entries()) {
          expect(axis === "x" ? rect.width : rect.height).toBe(6);
          expect((axis === "x" ? rect.x : rect.y) + 3).toBeCloseTo((i + 1) * size, 1);
        }
      }
    }
  });
});

const rects = (zones: ReturnType<typeof gapZones>) =>
  zones.map(({ property, sign, rect }) => [property, sign, rect]);

/** A line with a tall and a short item, then a line at `y` with a wide one. */
const unevenLines = (y: number): Rect[] => [
  { x: 0, y: 0, width: 100, height: 100 },
  { x: 110, y: 0, width: 60, height: 30 },
  { x: 0, y, width: 180, height: 40 },
];

describe("gaps follow the container's flow: review of #211", () => {
  test("the gap between wrapped lines is between the whole lines, whatever their items' sizes", () => {
    // The wide item is below the short one too, but the line ends with the tall one.
    expect(rects(gapZones(unevenLines(110), WRAP))[1]).toEqual([
      "row-gap",
      1,
      { x: 0, y: 100, width: 180, height: 10 },
    ]);
    expect(gapZones(unevenLines(100), WRAP, 6)[1]?.rect).toEqual({
      x: 0,
      y: 97,
      width: 180,
      height: 6,
    });
    // The next line starts with its highest item, not its first one.
    const lower = gapZones([...unevenLines(140).slice(0, 2), ...cells([0, 140], [60, 110])], WRAP);
    expect(lower[1]?.rect).toEqual({ x: 0, y: 100, width: 170, height: 10 });
  });

  test("a wrapping column has a column gap between its whole lines", () => {
    const zones = gapZones(
      [
        { x: 0, y: 0, width: 100, height: 100 },
        { x: 0, y: 110, width: 30, height: 60 },
        { x: 110, y: 0, width: 40, height: 180 },
      ],
      { ...COLUMN, wrap: true },
    );
    expect(rects(zones)).toEqual([
      ["row-gap", 1, { x: 0, y: 100, width: 100, height: 10 }],
      ["column-gap", 1, { x: 100, y: 0, width: 10, height: 180 }],
    ]);
  });

  test("items of one line keep its gap however they are aligned across it", () => {
    // `flex-start` and `flex-end`: one above the other, yet side by side.
    const aligned: Rect[] = [
      { x: 0, y: 0, width: 50, height: 40 },
      { x: 70, y: 60, width: 50, height: 40 },
    ];
    for (const flow of [ROW, WRAP]) {
      expect(rects(gapZones(aligned, flow))).toEqual([
        ["column-gap", 1, { x: 50, y: 0, width: 20, height: 100 }],
      ]);
    }
    // In a column, the same boxes are one above the other.
    expect(rects(gapZones(aligned, COLUMN))).toEqual([
      ["row-gap", 1, { x: 0, y: 40, width: 120, height: 20 }],
    ]);
    expect(rects(gapZones(aligned.toReversed(), { ...ROW, reverse: true }))).toEqual([
      ["column-gap", -1, { x: 50, y: 0, width: 20, height: 100 }],
    ]);
  });

  test("lines stacked from the end (`wrap-reverse`) have their gap, grown upward", () => {
    const zones = gapZones(cells([0, 60], [60, 60], [0, 30]), WRAP);
    expect(rects(zones)[1]).toEqual(["row-gap", -1, { x: 0, y: 50, width: 110, height: 10 }]);
  });

  test("a grid's gap stops at a cell that spans the rows, wherever it is in the document", () => {
    const grid = { ...WRAP, grid: true };
    const spanning: Rect = { x: 0, y: 0, width: 50, height: 80 };
    const beside = cells([60, 0], [60, 30], [60, 60]);
    for (const all of [
      [spanning, ...beside],
      [...beside, spanning],
    ]) {
      const rows = gapZones(all, grid).filter((zone) => zone.property === "row-gap");
      expect(rows.map((zone) => zone.rect)).toEqual([
        { x: 60, y: 20, width: 50, height: 10 },
        { x: 60, y: 50, width: 50, height: 10 },
      ]);
    }
    // An item placed on a row above the one before it: a grid's rows never stack from the end.
    expect(gapZones(cells([0, 30], [0, 0]), grid)).toEqual([]);
  });

  test("an item that wrapped is on the next line, even past the end of the one before", () => {
    // `margin-left: auto` in a row 110 wide: 10 apart, where one line would need 20 or more.
    const wrapped = cells([0, 0], [60, 30]);
    expect(rects(gapZones(wrapped, WRAP, 0, () => 80))).toEqual([
      ["row-gap", 1, { x: 0, y: 20, width: 110, height: 10 }],
    ]);
    expect(rects(gapZones(wrapped, WRAP, 0, () => 10))).toEqual([
      ["column-gap", 1, { x: 50, y: 0, width: 10, height: 50 }],
    ]);
  });

  test("a grid's item past empty cells is on the next line; one that spans lines parts no gap", () => {
    const grid = { ...WRAP, grid: true };
    expect(rects(gapZones(cells([0, 0], [60, 30]), grid))).toEqual([
      ["row-gap", 1, { x: 0, y: 20, width: 110, height: 10 }],
    ]);
    const spanning: Rect[] = [{ x: 0, y: 0, width: 50, height: 50 }, ...cells([60, 0], [60, 30])];
    expect(rects(gapZones(spanning, grid))).toEqual([
      ["column-gap", 1, { x: 50, y: 0, width: 10, height: 50 }],
      ["row-gap", 1, { x: 60, y: 20, width: 50, height: 10 }],
    ]);
  });
});

describe("drops and selection", () => {
  test("the middle of a frame takes a drop; its edges drop beside it", () => {
    const insetX = BOX.width * DROP_EDGE_SHARE;
    expect(inMiddle(BOX, { x: 200, y: 150 })).toBe(true);
    expect(inMiddle(BOX, { x: BOX.x + insetX - 1, y: 150 })).toBe(false);
    expect(inMiddle(BOX, { x: BOX.x + insetX, y: 150 })).toBe(true);
  });

  test("topmost keeps the nodes none of whose ancestors is listed", () => {
    const parents: Record<string, string> = { b: "a", c: "b", d: "x" };
    expect(topmost(["c", "a", "d"], (id) => parents[id])).toEqual(["a", "d"]);
  });
});

/** The properties a list of `setStyles` steps declares, in order. */
function properties(steps: { input: unknown }[]): string[] {
  return steps.flatMap((step) =>
    (step.input as { declarations: { property: string }[] }).declarations.map((d) => d.property),
  );
}

/** An artboard holding a flex row with a frame and a text in it. */
function fixture() {
  const e = editor();
  const pageId = e.execute("createPage", { name: "Home" }).output.pageId!;
  const artboard = e.execute("createArtboard", { pageId, name: "A", width: 100, height: 100 })
    .output.nodeId!;
  const row = e.execute("createNode", {
    parent: artboard,
    type: "Frame",
    tag: "div",
    name: "Row",
  }).output.nodeId!;
  e.execute("setStyles", {
    nodeIds: [row],
    declarations: [{ property: "display", value: "flex" }],
  });
  const item = e.execute("createNode", { parent: row, type: "Frame", tag: "div", name: "Item" })
    .output.nodeId!;
  const text = e.execute("createNode", {
    parent: row,
    type: "Text",
    tag: "span",
    name: "T",
    text: "x",
  }).output.nodeId!;
  return { ...e, pageId, artboard, row, item, text };
}

describe("translation of a gesture into commands", () => {
  test("how each node moves, and which have a size of their own", () => {
    const f = fixture();
    expect(moveKind(f.doc, f.artboard)).toBe("artboard");
    expect(moveKind(f.doc, f.item)).toBe("flow");
    f.execute("setStyles", {
      nodeIds: [f.item],
      declarations: [{ property: "position", value: "absolute" }],
    });
    expect(moveKind(f.doc, f.item)).toBe("absolute");
    expect(resizable(f.doc, f.row)).toBe(true);
  });

  test("a resized flex item becomes fixed on the axes that changed, nothing else", () => {
    const f = fixture();
    const start = { x: 0, y: 0, width: 50, height: 20 };
    const styles = { ...f.doc.nodes[f.item]!.styles };
    // The properties the gesture set, kept from one step to the next.
    const owned = new Set<string>();
    const steps = resizeSteps(
      f.doc,
      f.item,
      start,
      { ...start, width: 80 },
      EMPTY_METRICS,
      null,
      styles,
      owned,
    );
    expect(steps).toEqual([
      {
        name: "setStyles",
        input: {
          nodeIds: [f.item],
          declarations: expect.arrayContaining([{ property: "width", value: "80px" }]),
        },
      },
    ]);
    const declarations = (steps[0]!.input as { declarations: { property: string }[] }).declarations;
    expect(declarations.map((d) => d.property)).not.toContain("height");
    expect(
      resizeSteps(f.doc, f.item, start, start, EMPTY_METRICS, null, styles, new Set()),
    ).toEqual([]);
    // Applied, then brought back to the start: the steps restore the start styles exactly.
    f.execute("setStyles", (steps[0] as { input: unknown }).input);
    const back = resizeSteps(f.doc, f.item, start, start, EMPTY_METRICS, null, styles, owned);
    for (const step of back) f.execute(step.name, step.input);
    expect(f.doc.nodes[f.item]!.styles).toEqual(styles);
  });

  test("an artboard resized from its top-left moves by as much; one moved shifts its position", () => {
    const f = fixture();
    const start = { x: 0, y: 0, width: 100, height: 100 };
    const steps = resizeSteps(
      f.doc,
      f.artboard,
      start,
      { x: -10, y: -5, width: 110, height: 105 },
      EMPTY_METRICS,
      { x: 0, y: 0 },
      f.doc.nodes[f.artboard]!.styles,
      new Set(),
    );
    expect(steps.at(-1)).toEqual({
      name: "setArtboardPositions",
      input: { positions: [{ nodeId: f.artboard, x: -10, y: -5 }] },
    });
    expect(moveArtboardSteps(new Map([[f.artboard, { x: 3, y: 4 }]]), { x: 0.6, y: -0.4 })).toEqual(
      [
        {
          name: "setArtboardPositions",
          input: { positions: [{ nodeId: f.artboard, x: 4, y: 4 }] },
        },
      ],
    );
    expect(moveArtboardSteps(new Map(), { x: 1, y: 1 })).toEqual([]);
  });

  test("an absolute node moved or resized along one axis keeps the other's offsets as written", () => {
    const f = fixture();
    f.execute("setStyles", {
      nodeIds: [f.item],
      declarations: [
        { property: "position", value: "absolute" },
        { property: "left", value: "10px" },
        { property: "top", value: "2rem" },
        { property: "width", value: "50px" },
        { property: "height", value: "20px" },
      ],
    });
    const block = { width: 200, height: 100 };
    const metrics = {
      ...EMPTY_METRICS,
      placement: { block, box: { x: 10, y: 32, width: 50, height: 20 } },
    };
    // Shown at 100, 100 from the block's corner.
    const box = { x: 110, y: 132, width: 50, height: 20 };
    const moved = moveAbsoluteSteps(f.doc, f.item, { x: 5, y: 0 }, metrics);
    expect(properties(moved)).toEqual(["left"]);
    const styles = { ...f.doc.nodes[f.item]!.styles };
    const target = { ...box, width: 80 };
    const resized = resizeSteps(f.doc, f.item, box, target, metrics, null, styles, new Set());
    expect(properties(resized)).toEqual(["width"]);
  });

  test("an absolute node moves by its offsets from its containing block; never its size", () => {
    const f = fixture();
    f.execute("setStyles", {
      nodeIds: [f.item],
      declarations: [
        { property: "position", value: "absolute" },
        { property: "right", value: "5px" },
        { property: "top", value: "5px" },
      ],
    });
    const metrics = {
      ...EMPTY_METRICS,
      placement: {
        block: { width: 200, height: 100 },
        box: { x: 145, y: 5, width: 50, height: 20 },
      },
    };
    const steps = moveAbsoluteSteps(f.doc, f.item, { x: -10, y: 10 }, metrics);
    const declarations = (steps[0]!.input as { declarations: unknown[] }).declarations;
    // Anchored right and top: those move, and no left, width or height appears.
    expect(declarations).toEqual(
      expect.arrayContaining([
        { property: "right", value: "15px" },
        { property: "top", value: "15px" },
      ]),
    );
    const declared = (declarations as { property: string }[]).map((d) => d.property);
    for (const property of ["left", "width", "height"]) expect(declared).not.toContain(property);
    // Without a known containing block, nothing.
    expect(moveAbsoluteSteps(f.doc, f.item, { x: 1, y: 1 }, EMPTY_METRICS)).toEqual([]);
  });

  // In a parent 210 × 40 scaled by `scale` from its corner (#239): the child laid out at 40, 3.
  test.each([2, 0.5, -1])(
    "in a parent scaled by %p, a drag of 20 px moves an absolute node by 20 px that show",
    (scale) => {
      const metrics = {
        ...EMPTY_METRICS,
        axes: { a: scale, b: 0, c: 0, d: scale },
        placement: {
          block: { width: 210, height: 40 },
          box: { x: 40, y: 3, width: 50, height: 35 },
        },
      };
      const left = placed("left");
      const leftSteps = moveAbsoluteSteps(left.doc, left.item, { x: 20, y: 0 }, metrics);
      expect(declarationsOf(leftSteps)).toEqual({ left: `${40 + 20 / scale}px` });
      const right = placed("right");
      const rightMetrics = {
        ...metrics,
        placement: { ...metrics.placement, box: { x: 130, y: 3, width: 50, height: 35 } },
      };
      const rightSteps = moveAbsoluteSteps(right.doc, right.item, { x: 20, y: 0 }, rightMetrics);
      expect(declarationsOf(rightSteps)).toEqual({ right: `${30 - 20 / scale}px` });
    },
  );

  test.each([2, 0.5])(
    "in a parent scaled by %p, a right resize adds the 20 px that show and keeps the left edge",
    (scale) => {
      const metrics = {
        ...EMPTY_METRICS,
        axes: { a: scale, b: 0, c: 0, d: scale },
        placement: {
          block: { width: 210, height: 40 },
          box: { x: 40, y: 3, width: 50, height: 35 },
        },
      };
      // Shown from the parent's corner at 45, 5.
      const start = { x: 45 + 40 * scale, y: 5 + 3 * scale, width: 50 * scale, height: 35 * scale };
      const target = { ...start, width: start.width + 20 };
      const f = placed("left");
      const styles = { ...f.doc.nodes[f.item]!.styles };
      const steps = resizeSteps(f.doc, f.item, start, target, metrics, null, styles, new Set());
      // The left edge stays: its offset is not written again.
      expect(declarationsOf(steps)).toEqual({ width: `${50 + 20 / scale}px` });
      const r = placed("right");
      const rightMetrics = {
        ...metrics,
        placement: { ...metrics.placement, box: { x: 130, y: 3, width: 50, height: 35 } },
      };
      const shifted = { ...start, x: 45 + 130 * scale };
      const rightStyles = { ...r.doc.nodes[r.item]!.styles };
      const rightSteps = resizeSteps(
        r.doc,
        r.item,
        shifted,
        { ...shifted, width: shifted.width + 20 },
        rightMetrics,
        null,
        rightStyles,
        new Set(),
      );
      expect(declarationsOf(rightSteps)).toEqual({
        width: `${50 + 20 / scale}px`,
        right: `${30 - 20 / scale}px`,
      });
    },
  );

  test("a node in a grid area moves from where it is in that area, not in its grid", () => {
    // Laid out at 40 in the second column's area, 100 wide, at 100 in the grid: shown at 140.
    const metrics = {
      ...EMPTY_METRICS,
      placement: { block: { width: 100, height: 40 }, box: { x: 40, y: 3, width: 50, height: 35 } },
    };
    const left = placed("left");
    expect(
      declarationsOf(moveAbsoluteSteps(left.doc, left.item, { x: 20, y: 0 }, metrics)),
    ).toEqual({
      left: "60px",
    });
    const right = placed("right");
    const inArea = {
      ...metrics,
      placement: { ...metrics.placement, box: { x: 20, y: 3, width: 50, height: 35 } },
    };
    expect(
      declarationsOf(moveAbsoluteSteps(right.doc, right.item, { x: 20, y: 0 }, inArea)),
    ).toEqual({
      right: "10px",
    });
    const start = { x: 120, y: 3, width: 50, height: 35 };
    const styles = { ...right.doc.nodes[right.item]!.styles };
    const resized = resizeSteps(
      right.doc,
      right.item,
      start,
      { ...start, width: 70 },
      inArea,
      null,
      styles,
      new Set(),
    );
    expect(declarationsOf(resized)).toEqual({ width: "70px", right: "10px" });
  });

  test("a turned parent moves its node along its own axes", () => {
    // Turned a quarter: the scene's right is the parent's up.
    const metrics = {
      ...EMPTY_METRICS,
      axes: { a: 0, b: 1, c: -1, d: 0 },
      placement: { block: { width: 210, height: 40 }, box: { x: 40, y: 3, width: 50, height: 35 } },
    };
    const f = placed("left");
    expect(declarationsOf(moveAbsoluteSteps(f.doc, f.item, { x: 20, y: 0 }, metrics))).toEqual({
      top: "-17px",
    });
    // A parent scaled to nothing shows no move to make.
    const flat = { ...metrics, axes: { a: 0, b: 0, c: 0, d: 0 } };
    expect(moveAbsoluteSteps(f.doc, f.item, { x: 20, y: 0 }, flat)).toEqual([]);
  });

  test("a nudge moves by the node's own pixels, at least one, in a scaled parent too", () => {
    const metrics = {
      ...EMPTY_METRICS,
      axes: { a: 2, b: 0, c: 0, d: 2 },
      placement: {
        block: { width: 210, height: 40 },
        box: { x: 40.4, y: 3, width: 50, height: 35 },
      },
    };
    const f = placed("left");
    expect(declarationsOf(nudgeAbsoluteSteps(f.doc, f.item, { x: -1, y: 0 }, metrics))).toEqual({
      left: "39px",
    });
    expect(declarationsOf(nudgeAbsoluteSteps(f.doc, f.item, { x: 0, y: 10 }, metrics))).toEqual({
      top: "13px",
    });
    const half = {
      ...metrics,
      placement: { ...metrics.placement, box: { ...metrics.placement.box, x: 40.2 } },
    };
    expect(declarationsOf(nudgeAbsoluteSteps(f.doc, f.item, { x: 0.5, y: 0 }, half))).toEqual({
      left: "41px",
    });
  });

  test("a one-axis resize leaves the other axis as written, whatever its fractions", () => {
    const f = fixture();
    f.execute("setStyles", {
      nodeIds: [f.item],
      declarations: [
        { property: "position", value: "absolute" },
        { property: "left", value: "10%" },
        { property: "top", value: "2.5rem" },
        { property: "width", value: "33%" },
        { property: "height", value: "20px" },
      ],
    });
    // As Chrome computes them in a block 301 wide: six significant digits.
    const metrics = {
      ...EMPTY_METRICS,
      placement: {
        block: { width: 301, height: 100 },
        box: { x: 30.0938, y: 40, width: 99.3281, height: 20 },
      },
    };
    const start = { x: 30.0938, y: 40, width: 99.3281, height: 20 };
    const styles = { ...f.doc.nodes[f.item]!.styles };
    const taller = resizeSteps(
      f.doc,
      f.item,
      start,
      { ...start, height: 40 },
      metrics,
      null,
      styles,
      new Set(),
    );
    // The width and its offset, which no handle moved, as written: no px for a % or a rem.
    expect(declarationsOf(taller)).toMatchObject({ height: "40px" });
    expect(Object.keys(declarationsOf(taller))).not.toContain("width");
    expect(Object.keys(declarationsOf(taller))).not.toContain("left");
    const wider = resizeSteps(
      f.doc,
      f.item,
      start,
      { ...start, width: 120 },
      metrics,
      null,
      styles,
      new Set(),
    );
    expect(Object.keys(declarationsOf(wider))).toEqual(["width"]);
    expect(f.doc.nodes[f.item]!.styles.top).toBe("2.5rem");
  });

  test("in a parent scaled up, a gesture lands where the pointer is, to the scene's pixel", () => {
    const metrics = {
      ...EMPTY_METRICS,
      axes: { a: 2, b: 0, c: 0, d: 2 },
      placement: {
        block: { width: 210, height: 40 },
        box: { x: 40, y: 3, width: 50, height: 35 },
      },
    };
    const f = placed("left");
    expect(declarationsOf(moveAbsoluteSteps(f.doc, f.item, { x: 5, y: 0 }, metrics))).toEqual({
      left: "42.5px",
    });
    const start = { x: 125, y: 11, width: 100, height: 70 };
    const styles = { ...f.doc.nodes[f.item]!.styles };
    const steps = resizeSteps(
      f.doc,
      f.item,
      start,
      { ...start, width: 105 },
      metrics,
      null,
      styles,
      new Set(),
    );
    expect(declarationsOf(steps)).toEqual({ width: "52.5px" });
  });

  test("a node in flow in a parent turned a quarter is resized along its own axes", () => {
    const f = fixture();
    const metrics = { ...EMPTY_METRICS, axes: { a: 0, b: 1, c: -1, d: 0 } };
    // 50 × 35 of its own, shown 35 × 50: the scene's width is its height.
    const start = { x: 0, y: 0, width: 35, height: 50 };
    const styles = { ...f.doc.nodes[f.item]!.styles };
    const steps = resizeSteps(
      f.doc,
      f.item,
      start,
      { ...start, width: 55 },
      metrics,
      null,
      styles,
      new Set(),
    );
    expect(declarationsOf(steps)).toMatchObject({ height: "55px" });
    expect(declarationsOf(steps)).not.toHaveProperty("width");
  });

  test("a node in flow in a scaled parent is resized by what shows", () => {
    const f = fixture();
    const metrics = { ...EMPTY_METRICS, axes: { a: 2, b: 0, c: 0, d: 2 } };
    const start = { x: 0, y: 0, width: 100, height: 40 };
    const styles = { ...f.doc.nodes[f.item]!.styles };
    const steps = resizeSteps(
      f.doc,
      f.item,
      start,
      { ...start, width: 120 },
      metrics,
      null,
      styles,
      new Set(),
    );
    expect(declarationsOf(steps)).toMatchObject({ width: "60px" });
  });
});

/** The fixture's item, absolute at `left: 40px; top: 3px` (or `right: 30px`), 50 × 35. */
function placed(anchor: "left" | "right") {
  const f = fixture();
  f.execute("setStyles", {
    nodeIds: [f.item],
    declarations: [
      { property: "position", value: "absolute" },
      { property: anchor, value: anchor === "left" ? "40px" : "30px" },
      { property: "top", value: "3px" },
      { property: "width", value: "50px" },
      { property: "height", value: "35px" },
    ],
  });
  return f;
}

/** The offsets and sizes `steps` set. */
function declarationsOf(steps: { input: unknown }[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const step of steps) {
    const { declarations } = step.input as {
      declarations: { property: string; value: string | null }[];
    };
    for (const { property, value } of declarations) out[property] = value;
  }
  return out;
}
