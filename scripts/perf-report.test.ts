import { describe, expect, test } from "bun:test";
import {
  budgetsFrom,
  type FileMeasurements,
  flatten,
  overBudget,
  parseBudgets,
  table,
  unbudgeted,
  withMissing,
} from "./perf-report.ts";

function measurements(file: string, scale = 1): FileMeasurements {
  const frames = { frames: 60, medianMs: 16.7 * scale, p95Ms: 17 * scale, worstMs: 20 * scale };
  return {
    file,
    nodes: 1_000,
    fileBytes: 400_000,
    open: { loadedMs: 100 * scale, paintedMs: 150 * scale },
    memory: {
      rendererMB: 170 * scale,
      rendererHeapMB: 10 * scale,
      mainHeapMB: 30 * scale,
      serverHeapMB: 40 * scale,
    },
    zoom: frames,
    pan: frames,
    cross: { ...frames, blankFrames: 1 * scale },
    layoutChecked: 500,
    setStyles: { answerMs: 5 * scale, canvasMs: 20 * scale, diskMs: 30 * scale },
    getTreeMs: 40 * scale,
    getNodeMs: 2 * scale,
    typing: { keyMs: 12 * scale, worstMs: 20 * scale, savedMs: 30 * scale },
    drag: { ...frames, savedMs: 30 * scale },
  };
}

describe("perf report", () => {
  test("flatten names each cost by its path, and leaves out sizes of the input and counts", () => {
    const flat = flatten(measurements("a"));
    expect(flat["open.paintedMs"]).toBe(150);
    expect(flat["memory.serverHeapMB"]).toBe(40);
    expect(flat["zoom.p95Ms"]).toBe(17);
    expect(flat["cross.blankFrames"]).toBe(1);
    for (const name of [
      "nodes",
      "fileBytes",
      "zoom.frames",
      "pan.frames",
      "cross.frames",
      "drag.frames",
      "layoutChecked",
      "file",
    ]) {
      expect(name in flat).toBe(false);
    }
  });

  test("budgets sit above the run by the margin, and at least by a floor", () => {
    const budgets = budgetsFrom([measurements("a")]);
    expect(budgets.a?.["open.paintedMs"]).toBe(225);
    // 2 × 1.5 is below 2 + 10 ms.
    expect(budgets.a?.getNodeMs).toBe(12);
    expect(budgets.a?.["memory.rendererHeapMB"]).toBe(30);
    expect(budgets.a?.["zoom.worstMs"]).toBe(54);
    // A key to its paint is counted in frames too; the disk is not.
    expect(budgets.a?.["typing.keyMs"]).toBe(46);
    expect(budgets.a?.["drag.worstMs"]).toBe(54);
    expect(budgets.a?.["drag.savedMs"]).toBe(45);
    // Frames in a row: two frames of room.
    expect(budgets.a?.["cross.blankFrames"]).toBe(3);
    expect(overBudget([measurements("a")], budgets)).toEqual([]);
  });

  test("the missing budgets are added, and those set before stay as they are", () => {
    const before = budgetsFrom([measurements("a")]);
    const { getNodeMs: _, ...lacking } = before.a ?? {};
    const after = withMissing(
      { a: lacking },
      budgetsFrom([measurements("a", 3), measurements("b")]),
    );
    expect(after.a).toEqual({ ...lacking, getNodeMs: 16 });
    expect(after.b).toEqual(budgetsFrom([measurements("b")]).b);
  });

  test("a measurement above its budget is an overrun; one with no budget is not checked", () => {
    const budgets = budgetsFrom([measurements("a")]);
    const overruns = overBudget([measurements("a", 2), measurements("b", 10)], budgets);
    expect(overruns.map((overrun) => overrun.measurement)).toContain("open.paintedMs");
    expect(overruns.every((overrun) => overrun.file === "a")).toBe(true);
    expect(overruns.find((overrun) => overrun.measurement === "getNodeMs")).toBeUndefined();
  });

  test("a measurement with no budget is reported, so a gap in the budgets cannot pass unseen", () => {
    const budgets = budgetsFrom([measurements("a")]);
    expect(unbudgeted([measurements("a")], budgets)).toEqual([]);
    const own = { ...budgets.a };
    delete own.getNodeMs;
    const missing = unbudgeted([measurements("a"), measurements("b")], { a: own });
    expect(missing).toEqual([
      { file: "a", measurement: "getNodeMs" },
      ...Object.keys(flatten(measurements("b"))).map((measurement) => ({ file: "b", measurement })),
    ]);
  });

  test("the budgets file is read strictly: anything but files of finite numbers throws", () => {
    const budgets = budgetsFrom([measurements("a")]);
    expect(parseBudgets(JSON.stringify(budgets))).toEqual(budgets);
    for (const text of [
      "",
      "{",
      "null",
      "[]",
      '{"a": 3}',
      '{"a": []}',
      '{"a": {"getNodeMs": "12"}}',
      '{"a": {"getNodeMs": null}}',
      '{"a": {"getNodeMs": -1}}',
    ]) {
      expect(() => parseBudgets(text)).toThrow();
    }
  });

  test("the table has a row per measurement, a column per file, and marks overruns", () => {
    const budgets = budgetsFrom([measurements("a")]);
    const lines = table([measurements("a", 2), measurements("b")], budgets).split("\n");
    expect(lines[0]).toBe("| measurement | a | b |");
    expect(lines).toContain("| open.paintedMs | ✗ 300 (> 225) | 150 |");
    expect(lines.length).toBe(2 + Object.keys(flatten(measurements("a"))).length);
  });
});
