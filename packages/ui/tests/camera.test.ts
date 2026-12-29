import { describe, expect, test } from "bun:test";
import {
  type Camera,
  cameraMatrix,
  clampZoom,
  containsRect,
  fitRect,
  freeRect,
  interpolate,
  MAX_ZOOM,
  MIN_ZOOM,
  panBy,
  rectToScreen,
  roundToPixel,
  toScene,
  toScreen,
  unionRect,
  zoomAt,
  zoomTo,
} from "../src/camera.ts";

const camera: Camera = { x: 120, y: -40, zoom: 0.75 };

/** Equal within floating point error. */
function close(a: number, b: number): void {
  expect(Math.abs(a - b)).toBeLessThan(1e-9);
}

describe("camera math", () => {
  test("screen and scene coordinates are inverse", () => {
    const point = { x: 33.5, y: -12 };
    const back = toScene(camera, toScreen(camera, point));
    close(back.x, point.x);
    close(back.y, point.y);
  });

  test.each([
    [{ x: 0, y: 0 }, 2],
    [{ x: 640, y: 400 }, 1.25],
    [{ x: 13, y: 777 }, 0.1],
    [{ x: -50, y: 20 }, 37],
  ])("zooming at %j by %d keeps the scene point under it in place", (at, factor) => {
    const before = toScene(camera, at);
    const next = zoomAt(camera, at, factor);
    const after = toScene(next, at);
    close(after.x, before.x);
    close(after.y, before.y);
    close(next.zoom, clampZoom(camera.zoom * factor));
  });

  test("zoom stays within its limits, and a limit still keeps the point in place", () => {
    const at = { x: 300, y: 200 };
    const before = toScene(camera, at);
    for (const factor of [1e6, 1e-6]) {
      const next = zoomAt(camera, at, factor);
      expect(next.zoom).toBe(factor > 1 ? MAX_ZOOM : MIN_ZOOM);
      const after = toScene(next, at);
      close(after.x, before.x);
      close(after.y, before.y);
    }
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(zoomTo(camera, at, 0).zoom).toBe(MIN_ZOOM);
  });

  test("a pan moves the scene by the same screen distance at any zoom", () => {
    const point = { x: 10, y: 10 };
    const moved = toScreen(panBy(camera, 25, -5), point);
    const before = toScreen(camera, point);
    close(moved.x - before.x, 25);
    close(moved.y - before.y, -5);
  });

  test("a fit shows the rectangle whole, centered, with its padding, and respects a maximum", () => {
    const rect = { x: 80, y: 80, width: 1440, height: 900 };
    const size = { x: 0, y: 0, width: 1280, height: 720 };
    const fitted = fitRect(rect, size, { padding: { x: 40, y: 40 } });
    const shown = rectToScreen(fitted, rect);
    // Within the padding, up to floating point error.
    const room = { x: 40 - 1e-9, y: 40 - 1e-9, width: 1200 + 2e-9, height: 640 + 2e-9 };
    expect(containsRect(room, shown)).toBe(true);
    // Centered, and touching the padding on one axis.
    close(shown.x + shown.width / 2, 640);
    close(shown.y + shown.height / 2, 360);
    close(Math.max(shown.width - 1200, shown.height - 640), 0);
    // Each axis has its own padding: a wide rectangle touches one, a tall one the other.
    const padding = { x: 40, y: 60 };
    const wide = { x: 0, y: 0, width: 2400, height: 100 };
    const tall = { x: 0, y: 0, width: 100, height: 2400 };
    close(rectToScreen(fitRect(wide, size, { padding }), wide).x, 40);
    close(rectToScreen(fitRect(tall, size, { padding }), tall).y, 60);
    // A small rectangle is not blown up past the maximum.
    const small = fitRect({ x: 0, y: 0, width: 100, height: 50 }, size, { maxZoom: 1 });
    expect(small.zoom).toBe(1);
    close(rectToScreen(small, { x: 0, y: 0, width: 100, height: 50 }).x, 590);
    // An empty rectangle and a tiny viewport do not divide by zero.
    const degenerate = fitRect(
      { x: 5, y: 5, width: 0, height: 0 },
      { x: 0, y: 0, width: 0, height: 0 },
    );
    expect(Number.isFinite(degenerate.x) && Number.isFinite(degenerate.zoom)).toBe(true);
  });

  test("a fit in a part of the viewport is centered in that part", () => {
    const rect = { x: 80, y: 80, width: 1440, height: 900 };
    // Between a left panel of 246 px and a right one of 280, above the bars.
    const area = freeRect(
      { width: 1440, height: 848 },
      { top: 0, right: 280, bottom: 90, left: 246 },
    );
    expect(area).toEqual({ x: 246, y: 0, width: 914, height: 758 });
    const shown = rectToScreen(fitRect(rect, area, { padding: { x: 40, y: 40 } }), rect);
    close(shown.x + shown.width / 2, 246 + 914 / 2);
    close(shown.y + shown.height / 2, 758 / 2);
    close(shown.x, 286);
  });

  test("the translation is rounded to the physical pixel, the zoom is not", () => {
    expect(roundToPixel({ x: 10.3, y: -2.6, zoom: 1.37 }, 1)).toEqual({ x: 10, y: -3, zoom: 1.37 });
    expect(roundToPixel({ x: 10.3, y: -2.6, zoom: 1.37 }, 2)).toEqual({
      x: 10.5,
      y: -2.5,
      zoom: 1.37,
    });
    expect(roundToPixel({ x: 10.3, y: 1, zoom: 1 }, 0)).toEqual({ x: 10, y: 1, zoom: 1 });
  });

  test("interpolating two cameras that zoom at the same point keeps that point all the way", () => {
    const at = { x: 400, y: 300 };
    const to = zoomAt(camera, at, 6);
    const anchor = toScene(camera, at);
    for (const t of [0, 0.1, 0.5, 0.93, 1]) {
      const shown = toScreen(interpolate(camera, to, t), anchor);
      close(shown.x, at.x);
      close(shown.y, at.y);
    }
  });

  test("the matrix scales then translates", () => {
    expect(cameraMatrix({ x: 5, y: -6, zoom: 2 })).toBe(
      "matrix3d(2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 5, -6, 0, 1)",
    );
  });

  test("the union of rectangles holds them all; of none, null", () => {
    expect(
      unionRect([
        { x: 10, y: 20, width: 5, height: 5 },
        { x: -3, y: 22, width: 2, height: 30 },
      ]),
    ).toEqual({ x: -3, y: 20, width: 18, height: 32 });
    expect(unionRect([])).toBeNull();
  });
});
