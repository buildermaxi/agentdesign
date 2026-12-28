import { describe, expect, test } from "bun:test";
import { decodePng } from "../src/png.ts";
import { encodePng } from "./helpers.ts";

// The PNG decoder of the contrast rule (#62): Chrome's screenshots, read back into pixels.

/** A 5×4 bitmap whose every byte differs from its neighbors, alpha included. */
function bitmap(alpha = true) {
  const data = new Uint8Array(5 * 4 * 4).map((_, i) => (i * 37 + (i >> 2) * 11) & 0xff);
  if (!alpha) for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { width: 5, height: 4, data };
}

describe("decodePng", () => {
  test("every row filter, with alpha or without, gives back the pixels", () => {
    for (const filter of [0, 1, 2, 3, 4]) {
      expect(decodePng(encodePng(bitmap(), { filters: [filter] }))).toEqual(bitmap());
      expect(decodePng(encodePng(bitmap(false), { rgb: true, filters: [filter] }))).toEqual(
        bitmap(false),
      );
    }
    expect(decodePng(encodePng(bitmap(), { filters: [4, 3, 2, 1] }))).toEqual(bitmap());
  });

  test("anything else is refused: not a PNG, damaged, cut short", () => {
    const png = encodePng(bitmap());
    expect(decodePng(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(decodePng(png.subarray(0, png.length - 30))).toBeUndefined();
    const damaged = png.slice();
    damaged[50] = (damaged[50] as number) ^ 0xff;
    expect(decodePng(damaged)).toBeUndefined();
    // A palette image (color type 3) is not read.
    const palette = png.slice();
    palette[25] = 3;
    expect(decodePng(palette)).toBeUndefined();
  });
});
