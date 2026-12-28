import { describe, expect, test } from "bun:test";
import { type LaidOutNode, type MeasuredElement, offsetBoxOf } from "../src/index.ts";

type Rect = [x: number, y: number, width: number, height: number];

const PLAIN = {
  display: "block",
  position: "static",
  "border-left-width": "0px",
  "border-top-width": "0px",
  "margin-left": "0px",
  "margin-top": "0px",
  transform: "none",
  translate: "none",
  rotate: "none",
  scale: "none",
  filter: "none",
  "backdrop-filter": "none",
};

/**
 * A node whose box on the page is `box`, laid out at `size` (its box's, rounded, by default), its
 * first line at `corner` of its offset parent.
 */
function node(
  id: string,
  [x, y, width, height]: Rect,
  styles: Partial<typeof PLAIN> = {},
  [offsetWidth, offsetHeight]: [number, number] = [Math.round(width), Math.round(height)],
  type: LaidOutNode["type"] = "Frame",
  [offsetLeft, offsetTop]: [number, number] = [0, 0],
): LaidOutNode {
  const element: MeasuredElement = {
    box: { x, y, width, height },
    scrollWidth: 0,
    scrollHeight: 0,
    clientWidth: 0,
    clientHeight: 0,
    clientLeft: 0,
    clientTop: 0,
    offsetLeft,
    offsetTop,
    offsetWidth,
    offsetHeight,
    styles: { ...PLAIN, ...styles },
  };
  return { id, type, element };
}

const BORDER = { "border-left-width": "1px", "border-top-width": "1px" };
/** An artboard as create_artboard makes it: positioned, at the render page's margin. */
const board = node("board", [80, 80, 390, 844], { position: "relative" });

describe("offsetBoxOf", () => {
  test("from the padding box of the nearest positioned ancestor, past the static ones", () => {
    const path = [
      node("pin", [131.5, 148.25, 20, 10], { position: "absolute" }),
      node("static", [125, 145, 60, 40]),
      node("card", [120, 140, 100, 60], { position: "relative", "border-left-width": "1px" }),
      node("outer", [100, 100, 200, 200], { position: "relative" }),
      board,
    ];
    expect(offsetBoxOf(path)).toEqual({
      offsetBox: { x: 10.5, y: 8.25, width: 20, height: 10 },
      containingBlock: "card",
    });
  });

  test("an artboard has no containing block", () => {
    expect(offsetBoxOf([board])).toBeUndefined();
    expect(offsetBoxOf([])).toBeUndefined();
  });

  test("with no positioned ancestor, from the artboard's: its padding box, or its slot's corner", () => {
    const pin = node("pin", [112, 93, 20, 10]);
    const bordered = { ...BORDER, "margin-left": "12px", "margin-top": "3px" };
    const at = (position: string) =>
      offsetBoxOf([
        pin,
        node("plain", [80, 80, 60, 60]),
        node("b", [92, 83, 390, 844], { ...bordered, position }),
      ]);
    expect(at("relative")).toMatchObject({ offsetBox: { x: 19, y: 9 }, containingBlock: "b" });
    // Not positioned, Chrome counts from the slot that holds it, whose corner is at 80, 80.
    expect(at("static")).toMatchObject({ offsetBox: { x: 32, y: 13 }, containingBlock: "b" });
  });

  /**
   * What Chrome 150 measured (Electron 45.7) of an `absolute` node at `left: 10.5px; top: 7.25px`,
   * 20×10, in a 103.5×62 block with a 1 px border: the block's styles, its box, the node's box.
   */
  const MEASURED: [name: string, styles: Partial<typeof PLAIN>, block: Rect, pin: Rect][] = [
    ["translate", { translate: "5px" }, [20, 342, 103.5, 62], [31.5, 350.25, 20, 10]],
    [
      "an identity transform",
      { transform: "matrix(1, 0, 0, 1, 0, 0)" },
      [15, 1910, 103.5, 62],
      [26.5, 1918.25, 20, 10],
    ],
    ["no rotation", { rotate: "0deg" }, [15, 2022, 103.5, 62], [26.5, 2030.25, 20, 10]],
    ["scale", { scale: "1.5" }, [-10.875, 774.5, 155.25, 93], [6.375, 786.875, 30, 15]],
    ["scale per axis", { scale: "2 0.5" }, [-36.75, 917.5, 207, 31], [-13.75, 921.625, 40, 5]],
    ["a quarter turn", { rotate: "90deg" }, [35.75, 657.25, 62, 103.5], [79.5, 668.75, 10, 20]],
    ["filter", { filter: "blur(1px)" }, [15, 1126, 103.5, 62], [26.5, 1134.25, 20, 10]],
    [
      "backdrop-filter",
      { "backdrop-filter": "blur(1px)" },
      [15, 1238, 103.5, 62],
      [26.5, 1246.25, 20, 10],
    ],
  ];
  test.each(MEASURED)("exact in a block with %s", (_, styles, block, pin) => {
    const path = [
      node("pin", pin, {}, [20, 10]),
      node("b", block, { ...BORDER, ...styles }, [104, 62]),
      board,
    ];
    expect(offsetBoxOf(path)).toEqual({
      offsetBox: { x: 10.5, y: 7.25, width: 20, height: 10 },
      containingBlock: "b",
    });
  });

  const TURNED: typeof MEASURED = [
    [
      "a rotation",
      { rotate: "30deg" },
      [6.421875, 544.265625, 120.65625, 105.46875],
      [38.265625, 557.171875, 22.328125, 18.671875],
    ],
    [
      "a rotation, a scale and a skew",
      { transform: "matrix(1.87939, 0.68404, -0.352654, 2, 0, 0)" },
      [-41.453125, 1731.59375, 216.40625, 194.8125],
      [-4.40625, 1755.953125, 41.125, 33.703125],
    ],
  ];
  test.each(TURNED)("within a twentieth of a pixel in a block with %s", (_, styles, block, pin) => {
    const path = [
      node("pin", pin, {}, [20, 10]),
      node("b", block, { ...BORDER, ...styles }, [104, 62]),
      board,
    ];
    const { offsetBox } = offsetBoxOf(path) ?? {};
    const expected = { x: 10.5, y: 7.25, width: 20, height: 10 };
    for (const key of ["x", "y", "width", "height"] as const) {
      expect(Math.abs((offsetBox?.[key] ?? NaN) - expected[key])).toBeLessThanOrEqual(0.05);
    }
  });

  test("the transforms of every ancestor count, not only the block's", () => {
    // At 10, 20 of a positioned block, at 5, 5 of a frame scaled by 2 from its corner at 100, 100.
    const path = [
      node("pin", [130, 150, 40, 20]),
      node("block", [110, 110, 100, 100], { position: "absolute" }),
      node("scaled", [100, 100, 400, 400], { transform: "matrix(2, 0, 0, 2, 0, 0)" }),
      board,
    ];
    expect(offsetBoxOf(path)).toEqual({
      offsetBox: { x: 10, y: 20, width: 20, height: 10 },
      containingBlock: "block",
    });
  });

  test("a node's own transform stays in its box: an overlay goes where it shows", () => {
    // 40×20 at 100, 50 of the artboard, centered there by `translate(-50%, -50%)`.
    const centered = node("menu", [160, 120, 40, 20], {
      transform: "matrix(1, 0, 0, 1, -20, -10)",
    });
    expect(offsetBoxOf([centered, board])?.offsetBox).toEqual({
      x: 80,
      y: 40,
      width: 40,
      height: 20,
    });
    // A quarter turn inside an eighth: its sides swap, whatever the outer angle.
    const turned = node("menu", [0, 0, 60, 60], { rotate: "90deg" }, [40, 20]);
    const outer = node("outer", [0, 0, 60, 60], { rotate: "45deg" }, [40, 40]);
    const { offsetBox } = offsetBoxOf([turned, outer, board]) ?? {};
    expect(offsetBox).toEqual({ x: 10, y: 0, width: 20, height: 40 });
  });

  test("a transform does nothing to an inline box, but to an image or an icon; a filter contains", () => {
    const pin = node("pin", [100, 100, 10, 10]);
    const inline = (styles: Partial<typeof PLAIN>, type?: LaidOutNode["type"]) =>
      offsetBoxOf([
        pin,
        node("span", [90, 90, 40, 20], { display: "inline", ...styles }, undefined, type),
        board,
      ])?.containingBlock;
    expect(inline({ transform: "matrix(2, 0, 0, 2, 0, 0)" })).toBe("board");
    expect(inline({ translate: "5px" })).toBe("board");
    expect(inline({ filter: "blur(1px)" })).toBe("span");
    expect(inline({ position: "relative" })).toBe("span");
    // An icon rotated in a rotated block: its own turn is undone in its size.
    const outer = node("outer", [0, 0, 100, 100], { rotate: "45deg" }, [80, 60]);
    const icon = node(
      "icon",
      [0, 0, 50, 50],
      { display: "inline", rotate: "90deg" },
      [30, 10],
      "Svg",
    );
    expect(offsetBoxOf([icon, outer, board])?.offsetBox).toMatchObject({ width: 10, height: 30 });
  });

  test("a scale of the node's own in a rotated block does not multiply the rounding of its size", () => {
    // 40.45×20.45 scaled by 4, in a block turned by 30°, as Chrome measured them.
    const path = [
      node("pin", [49.40625, -38.734375, 180.96875, 151.6875], { scale: "4" }, [40, 20]),
      node(
        "b",
        [75.09375, 11.6875, 309.8125, 236.625],
        { position: "relative", rotate: "30deg" },
        [300, 100],
      ),
      board,
    ];
    const { offsetBox } = offsetBoxOf(path) ?? {};
    // Chrome lays it out in 1/64 px: 40.4375×20.4375, at 5.296875, 4.390625, scaled from its center.
    expect(Math.abs((offsetBox?.width ?? NaN) - 161.75)).toBeLessThan(0.1);
    expect(Math.abs((offsetBox?.height ?? NaN) - 81.75)).toBeLessThan(0.1);
    expect(Math.abs((offsetBox?.x ?? NaN) + 55.36)).toBeLessThan(0.1);
    expect(Math.abs((offsetBox?.y ?? NaN) + 26.27)).toBeLessThan(0.1);
  });

  describe("in an inline box broken over several lines, from its first line, as Chrome", () => {
    // Measured by Chrome: a node at `left: 10px; top: 3px` in a positioned span whose first line
    // starts after a 60 px one, and whose second starts back at the left.
    const span = { display: "inline", position: "relative" };
    const size: [number, number] = [126, 35];
    const bordered = (width: string) => ({
      ...span,
      "border-left-width": width,
      "border-top-width": width,
    });

    test("on the page as laid out", () => {
      const path = [
        node("pin", [150, 83, 20, 10], { position: "absolute" }),
        node("span", [80, 80, 125.84375, 35], span, size, "Frame", [60, 0]),
        node("row", [80, 80, 130, 36], { position: "relative" }),
        board,
      ];
      expect(offsetBoxOf(path)).toEqual({
        offsetBox: { x: 10, y: 3, width: 20, height: 10 },
        containingBlock: "span",
      });
    });

    test("turned", () => {
      const path = [
        node("pin", [150, 103, 10, 20], { position: "absolute" }, [20, 10]),
        node("span", [128, 33, 35, 125.84375], span, size, "Frame", [60, 0]),
        node("row", [127, 33, 36, 130], { position: "relative", rotate: "90deg" }, [130, 36]),
        board,
      ];
      expect(offsetBoxOf(path)?.offsetBox).toEqual({ x: 10, y: 3, width: 20, height: 10 });
    });

    test("inside another one, with borders", () => {
      const path = [
        node("pin", [92, 101, 20, 10], { position: "absolute" }),
        node("inner", [80, 96, 91.8125, 39], bordered("2px"), [92, 39], "Frame", [-40, 19]),
        node("outer", [80, 77, 94.8125, 59], bordered("3px"), [95, 59], "Frame", [40, -3]),
        node("row", [80, 80, 130, 54], { position: "relative" }),
        board,
      ];
      expect(offsetBoxOf(path)?.offsetBox).toEqual({ x: 10, y: 3, width: 20, height: 10 });
      // The inner one itself, in the outer one: its box starts 40 px left of the first line.
      expect(offsetBoxOf(path.slice(1))?.offsetBox).toMatchObject({ x: -43, y: 16 });
    });

    test("on one line, its fraction of a pixel is not taken for another line", () => {
      const path = [
        node("pin", [133.390625, 83, 20, 10], { position: "absolute" }),
        node(
          "span",
          [120.390625, 77, 23.796875, 23],
          { ...span, ...BORDER, "border-left-width": "3px", "border-top-width": "3px" },
          [24, 23],
          "Frame",
          [40, -3],
        ),
        node("row", [80, 80, 330, 18], { position: "relative" }),
        board,
      ];
      expect(offsetBoxOf(path)?.offsetBox).toEqual({ x: 10, y: 3, width: 20, height: 10 });
    });
  });

  test("inside a block scaled to nothing, there is no box to give", () => {
    const path = [
      node("pin", [100, 100, 0, 0]),
      node("gone", [100, 100, 0, 0], { scale: "0" }, [50, 50]),
      board,
    ];
    expect(offsetBoxOf(path)).toEqual({ containingBlock: "gone" });
  });
});
