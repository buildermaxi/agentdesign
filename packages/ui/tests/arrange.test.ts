import { describe, expect, test } from "bun:test";
import { type ArrangeActionId, arrangeDeltas } from "../src/arrange.ts";
import type { Rect } from "../src/camera.ts";

const box = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});
const BOXES = [box(0, 0, 10, 10), box(100, 50, 30, 20), box(40, 20, 20, 60)];

const moved = (action: ArrangeActionId, boxes: readonly Rect[]) =>
  arrangeDeltas(action, boxes).map(({ x, y }, i) => [boxes[i]!.x + x, boxes[i]!.y + y]);

describe("align and distribute", () => {
  test("aligns the boxes to the edges and the middles of their bounds", () => {
    // The bounds: 0 to 130, 0 to 80.
    expect(moved("align-left", BOXES)).toEqual([
      [0, 0],
      [0, 50],
      [0, 20],
    ]);
    expect(moved("align-center", BOXES).map(([x]) => x)).toEqual([60, 50, 55]);
    expect(moved("align-right", BOXES).map(([x]) => x)).toEqual([120, 100, 110]);
    expect(moved("align-top", BOXES).map(([, y]) => y)).toEqual([0, 0, 0]);
    expect(moved("align-middle", BOXES).map(([, y]) => y)).toEqual([35, 30, 10]);
    expect(moved("align-bottom", BOXES).map(([, y]) => y)).toEqual([70, 60, 20]);
  });

  test("distributes with the same space between neighbours, the ends in place", () => {
    // 130 wide, 60 of boxes: 35 between each two. Whatever the order they were selected in.
    expect(moved("distribute-horizontally", BOXES)).toEqual([
      [0, 0],
      [100, 50],
      [45, 20],
    ]);
    expect(moved("distribute-vertically", BOXES).map(([, y]) => y)).toEqual([0, 60, 5]);
  });

  test("boxes longer together than their bounds overlap by the same amount", () => {
    const boxes = [box(0, 0, 60, 10), box(10, 0, 60, 10), box(40, 0, 60, 10)];
    expect(moved("distribute-horizontally", boxes).map(([x]) => x)).toEqual([0, 20, 40]);
  });

  test("boxes of different sizes that cannot fit: evenly by their middles, the same when repeated", () => {
    const boxes = [box(0, 0, 60, 10), box(10, 0, 10, 10), box(20, 0, 60, 10)];
    const first = moved("distribute-horizontally", boxes).map(([x]) => x!);
    // The middles were at 30, 15 and 50: the outermost stay.
    expect(first).toEqual([2.5, 10, 20]);
    const again = boxes.map((one, i) => box(first[i]!, 0, one.width, 10));
    expect(moved("distribute-horizontally", again).map(([x]) => x)).toEqual(first);
  });

  test("distributing again moves nothing, whatever the boxes", () => {
    // A linear congruential generator: the same boxes at each run.
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let run = 0; run < 2000; run++) {
      const boxes = Array.from({ length: 3 + next(4) }, () =>
        box(next(100), 0, 1 + next(run % 2 === 0 ? 20 : 150), 10),
      );
      const shifts = arrangeDeltas("distribute-horizontally", boxes);
      const done = boxes.map((one, i) => box(one.x + shifts[i]!.x, 0, one.width, 10));
      for (const { x } of arrangeDeltas("distribute-horizontally", done)) {
        expect(Math.abs(x)).toBeLessThan(1e-6);
      }
    }
  });

  test("nothing to align moves nothing", () => {
    expect(arrangeDeltas("align-left", [])).toEqual([]);
    expect(arrangeDeltas("distribute-vertically", [box(5, 5, 1, 1)])).toEqual([{ x: 0, y: 0 }]);
  });
});
