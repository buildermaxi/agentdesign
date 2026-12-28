import { encodePng } from "@opendesign/mcp/testing";
import { describe, expect, test } from "bun:test";
import { compareImages, differences } from "./parity/compare.ts";

// `bun run parity` needs two browsers; what it calls the same is checked here.

const answer = (width: number, padding: string) => ({
  nodes: [{ box: { width }, styles: { padding } }],
});

const treeOf = (name: string) => ({ tree: { name } });
const styled = (value: string) => ({ styles: { value } });

describe("answers", () => {
  test("numbers are the same when only their rounding differs, alone or in a text", () => {
    expect(differences(answer(10, "3px 4px"), answer(10.02, "3.01px 4px"))).toEqual([]);
    expect(differences(answer(10, "3px 4px"), answer(10.03, "3px 4.5px"))).toEqual([
      "nodes[0].box.width: 10 in Electron, 10.03 headless",
      'nodes[0].styles.padding: "3px 4px" in Electron, "3px 4.5px" headless',
    ]);
  });

  test("the rest is the same or differs", () => {
    expect(differences({ role: "button" }, { role: "link" })).toHaveLength(1);
    expect(differences({ name: "Send" }, {})).toHaveLength(1);
    expect(differences({}, { name: "Send" })).toHaveLength(1);
    expect(differences([1, 2], [1])).toHaveLength(1);
    expect(differences("4px", 4)).toHaveLength(1);
    expect(differences("1px solid", "1px dashed")).toHaveLength(1);
    expect(differences(null, {})).toHaveLength(1);
  });

  test("a newer Chrome's name of a flex alignment is the same value, from its side only", () => {
    expect(differences(styled("flex-start"), styled("flow-start"))).toEqual([]);
    expect(differences(styled("flex-end"), styled("flow-end"))).toEqual([]);
    expect(differences(styled("flex-start"), styled("flow-end"))).toHaveLength(1);
    expect(differences(styled("flow-start"), styled("flex-start"))).toHaveLength(1);
  });

  test("a text that is no computed style is the same to the letter", () => {
    expect(differences(treeOf("Pay $10.00"), treeOf("Pay $10.01"))).toHaveLength(1);
    expect(differences(treeOf("Order #"), treeOf("Order 9"))).toHaveLength(1);
    expect(differences(treeOf("flow-start"), treeOf("flow-start"))).toEqual([]);
    expect(differences(styled("a # 1"), styled("a 2 #"))).toHaveLength(1);
  });
});

describe("images", () => {
  const SIZE = 40;
  /** A white PNG with its `changed` first pixels in `gray`. */
  function png(changed: number, gray = 0, height = SIZE): Uint8Array {
    const data = new Uint8Array(SIZE * height * 4).fill(255);
    for (let i = 0; i < changed; i++) data.fill(gray, i * 4, i * 4 + 3);
    return encodePng({ width: SIZE, height, data });
  }

  test("a color a little off is the same, a pixel of another color is not", () => {
    expect(compareImages(png(0), png(0), 1)).toBeUndefined();
    expect(compareImages(png(0), png(SIZE * SIZE, 225), 1)).toBeUndefined();
    // 1 pixel of 1600 is under 0.1%, 2 are over it.
    expect(compareImages(png(0), png(1), 1)).toBeUndefined();
    expect(compareImages(png(0), png(2), 1)).toMatch(/differ/);
  });

  test("more of it may differ above scale 1", () => {
    expect(compareImages(png(0), png(16), 2)).toBeUndefined();
    expect(compareImages(png(0), png(17), 2)).toMatch(/differ/);
  });

  test("another size, or no PNG, is never the same", () => {
    expect(compareImages(png(0), png(0, 0, SIZE + 1), 1)).toBe("40×40 in Electron, 40×41 headless");
    expect(compareImages(png(0), new Uint8Array([1]), 1)).toBe("not a PNG");
  });
});
