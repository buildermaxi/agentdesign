import { describe, expect, test } from "bun:test";
import { artboardSize, type Document, type NodeTag } from "../src/index.ts";
import { growthRatio } from "./helpers.ts";

const tokens: Document["tokens"] = {
  modes: ["light", "compact"],
  items: {
    "--w": { type: "dimension", values: { light: "390px", compact: "320px" } },
    "--calc": { type: "dimension", values: { light: "calc(1px + 1px)", compact: "2px" } },
  },
};

/** Styles written `width: 1px; height: 2px`, sized in `mode`. */
function sizeOf(css: string, tag: NodeTag = "div", mode = "light") {
  const styles = Object.fromEntries(
    css.split(";").map((each) => each.split(":").map((part) => part.trim()) as [string, string]),
  );
  const { width, height } = artboardSize({ tag, styles }, tokens, mode);
  return [width, height];
}

/** Reads a `width` that is a number of `digits` digits, in a unit it cannot read. */
const longNumber = (digits: number) => sizeOf(`width: ${"9".repeat(digits)}%; height: 1px`);

describe("the size of an artboard, as its styles tell it", () => {
  test.each([
    ["width: 390px; height: 844px", [390, 844]],
    ["width: 10rem; height: 2em; font-size: 20px", [160, 40]],
    ["width: 390px; height: 844px; padding-left: 16px; border-top-width: 2px", [406, 844]],
    ["width: 390px; height: 10px; border-top-width: 2px; border-top-style: solid", [390, 12]],
    ["width: 390px; height: 10px; border-top-style: solid", [390, 13]],
    ["width: 390px; height: 10px; padding-left: 16px; box-sizing: border-box", [390, 10]],
    ["width: 10px; height: 10px; padding-left: 16px; box-sizing: border-box", [16, 10]],
    ["width: 390px; max-width: 300px; height: 10px; min-height: 40px", [300, 40]],
    ["width: 390px; max-width: 300px; min-width: 350px; height: 1px; max-height: none", [350, 1]],
  ])("%s", (css, size) => {
    expect(sizeOf(css)).toEqual(size);
  });

  test("a token counts for its value in the mode asked", () => {
    expect(sizeOf("width: var(--w); height: 1px")).toEqual([390, 1]);
    expect(sizeOf("width: var(--w); height: 1px", "div", "compact")).toEqual([320, 1]);
  });

  test.each([
    ["height: 844px", [null, 844]],
    ["width: 390px; height: auto", [390, null]],
    ["width: 50%; height: 10px", [null, 10]],
    ["width: calc(100px + 1px); height: 10px", [null, 10]],
    ["width: var(--calc); height: 10px", [null, 10]],
    ["width: 390px; height: 10px; min-width: max-content", [null, 10]],
    ["width: 390px; height: 10px; max-width: 80%", [null, 10]],
    ["width: 390px; height: 10px; padding-top: 5%", [390, null]],
    // Chrome snaps it to the pixels of the screen.
    ["width: 390px; height: 10px; border-top-width: 1.5px; border-top-style: solid", [390, null]],
    ["width: 390px; height: 10px; display: inline", [null, null]],
    ["width: 390px; height: 10px; display: none", [null, null]],
    ["width: 390px; height: 10px; scale: 2", [null, null]],
    ["width: 390px; height: 10px; transform: rotate(4deg)", [null, null]],
    ["width: 390px; height: 10px; position: absolute; aspect-ratio: 1", [null, null]],
    ["width: 390px; height: 10px; padding-left: 9px; box-sizing: var(--box)", [null, null]],
    ["width: 390px; height: 10px; aspect-ratio: 1; position: var(--place)", [null, null]],
    ["width: 39em; height: 10px; font-size: larger", [null, null]],
  ])("only a render tells what is null: %s", (css, size) => {
    expect(sizeOf(css)).toEqual(size);
  });

  test("a tag Chrome styles itself is not told", () => {
    for (const tag of ["span", "a", "button", "ul", "h1", "img", "svg"] as const) {
      expect(sizeOf("width: 390px; height: 10px", tag)).toEqual([null, null]);
    }
  });

  test("a number of many digits is read in a time that grows with its length alone", () => {
    expect(growthRatio(longNumber, 2_000, 16_000)).toBeLessThan(24);
  }, 60_000);
});
