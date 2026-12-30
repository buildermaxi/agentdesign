import { describe, expect, test } from "bun:test";
import {
  budgetsFrom,
  type FileMeasurements,
  flatten,
  medianOpenings,
  openingFailures,
  openingOf,
  openingTable,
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
    open: openingOf({
      loaded: 100 * scale,
      firstFrame: 120 * scale,
      watched: 125 * scale,
      settled: 135 * scale,
      resources: 136 * scale,
      painted: 150 * scale,
    }),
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

const sum = (phases: object) =>
  Object.values(phases).reduce((total: number, ms: number) => total + ms, 0);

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
      "open.phases.loadMs",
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

  const OPENING = {
    loaded: 171.64,
    firstFrame: 205.31,
    watched: 218.9,
    settled: 249.44,
    resources: 249.81,
    painted: 282.86,
  };
  test("the phases of an opening add up to its settled paint, whatever the rounding", () => {
    const open = openingOf(OPENING);
    expect(open.loadedMs).toBe(171.6);
    expect(open.paintedMs).toBe(282.9);
    expect(open.phases).toEqual({
      loadMs: 171.6,
      firstFrameMs: 33.7,
      watchMs: 13.6,
      settleMs: 30.5,
      resourcesMs: 0.4,
      finalWaitMs: 33.1,
    });
    expect(sum(open.phases)).toBeCloseTo(open.paintedMs, 6);
  });

  test("a frame painted before the page said that it loaded, or after the canvas was looked at, takes no time from another phase", () => {
    // The main process heard of the load late: the frame costs nothing more.
    const early = openingOf({ ...OPENING, firstFrame: 160 });
    expect(early.phases).toMatchObject({ loadMs: 171.6, firstFrameMs: 0, watchMs: 47.3 });
    // A large file, whose canvas is still filling when it is looked at.
    const late = openingOf({ ...OPENING, firstFrame: 230 });
    expect(late.phases).toMatchObject({ firstFrameMs: 58.4, watchMs: 0, settleMs: 19.4 });
    for (const open of [early, late]) {
      expect(sum(open.phases)).toBeCloseTo(open.paintedMs, 6);
      expect(Object.values(open.phases).every((ms) => ms >= 0)).toBe(true);
    }
  });

  test("the openings of a file give their medians and their spread, by file", () => {
    const opened = [300, 200, 240].map((painted) => ({
      file: "a",
      open: openingOf({ ...OPENING, painted: painted + 50 }),
    }));
    const other = { file: "b", open: openingOf(OPENING) };
    const [a, b] = medianOpenings([...opened, other]);
    expect(a).toMatchObject({ file: "a", runs: 3 });
    expect(a?.values["open.paintedMs"]).toEqual({ median: 290, min: 250, max: 350 });
    expect(a?.values["open.loadedMs"]).toEqual({ median: 171.6, min: 171.6, max: 171.6 });
    expect(a?.values.finalWaitMs?.median).toBe(40.2);
    expect(b?.runs).toBe(1);
  });

  test("an even number of openings has the mean of the two in the middle for median", () => {
    const opened = [300, 260].map((painted) => ({
      file: "a",
      open: openingOf({ ...OPENING, painted }),
    }));
    expect(medianOpenings(opened)[0]?.values["open.paintedMs"]).toEqual({
      median: 280,
      min: 260,
      max: 300,
    });
  });

  test("the table of the openings has a row per phase, and marks a median above its budget", () => {
    const openings = medianOpenings([{ file: "a", open: openingOf(OPENING) }]);
    const lines = openingTable(openings, { a: { "open.paintedMs": 224, "open.loadedMs": 212 } });
    expect(lines.split("\n")).toEqual([
      "| opening | a |",
      "|---|---:|",
      "| file load | 171.6 |",
      "| first useful frame | 33.7 |",
      "| until the run watches | 13.6 |",
      "| scene settling | 30.5 |",
      "| fonts and images | 0.4 |",
      "| final wait | 33.1 |",
      "| open.loadedMs | 171.6 |",
      "| open.paintedMs, all of it | ✗ 282.9 (> 224) |",
    ]);
  });

  test("the table of several openings says how far they spread", () => {
    const openings = medianOpenings(
      [250, 350, 300].map((painted) => ({ file: "a", open: openingOf({ ...OPENING, painted }) })),
    );
    expect(openingTable(openings, {})).toContain("| open.paintedMs, all of it | 300 (250–350) |");
  });

  test("openings fail on a median above its budget, and on a cost that has none", () => {
    const openings = medianOpenings([{ file: "a", open: openingOf(OPENING) }]);
    const enough = { "open.loadedMs": 212, "open.paintedMs": 283 };
    expect(openingFailures(openings, { a: enough })).toEqual([]);
    expect(openingFailures(openings, { a: { ...enough, "open.paintedMs": 224 } })).toEqual([
      "a: the median open.paintedMs is 282.9, above its budget of 224.",
    ]);
    const why = "has no budget (run without --opens, with --write-missing-budgets).";
    // The phases have none, and need none.
    expect(openingFailures(openings, { a: { "open.loadedMs": 212 } })).toEqual([
      `a: open.paintedMs ${why}`,
    ]);
    expect(openingFailures(openings, {})).toEqual([
      `a: open.loadedMs ${why}`,
      `a: open.paintedMs ${why}`,
    ]);
  });
});
