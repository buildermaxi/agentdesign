// What `bun run perf` measures, and how its report is read: the measurements of one test file, the
// budgets they are held to, and the table printed for a person. Pure: the Electron entry
// (`packages/desktop/tests/perf/main.ts`) writes `FileMeasurements`, `scripts/perf.ts` reads them.

/** Frame times during a scripted camera move, in milliseconds between two frames. */
export type FrameStats = { frames: number; medianMs: number; p95Ms: number; worstMs: number };

/**
 * When each part of an opening was over, from asking to open the file: the page said that it has it; its
 * first useful frame was painted (an artboard, where it stays); the run began to watch the canvas, once
 * the page answered it; the canvas was quiet two frames in a row; fonts and images were there; two more
 * frames went.
 */
export type OpeningMarks = {
  loaded: number;
  firstFrame: number;
  watched: number;
  settled: number;
  resources: number;
  painted: number;
};

/** Where `paintedMs` goes: one after the other, these add up to it. Only the first two are the app's own. */
export type OpeningPhases = {
  loadMs: number;
  firstFrameMs: number;
  watchMs: number;
  settleMs: number;
  resourcesMs: number;
  finalWaitMs: number;
};

/** From asking to open the file to the window's acknowledgement, then to its first full paint. */
export type Opening = { loadedMs: number; paintedMs: number; phases: OpeningPhases };

const tenth = (value: number) => Math.round(value * 10) / 10;

/**
 * An opening from its marks. The first useful frame may come before the main process hears of the load, or
 * after the canvas is watched: a phase starts where the latest one before it ended, and none is negative.
 */
export function openingOf(marks: OpeningMarks): Opening {
  let from = 0;
  const until = (mark: number): number => {
    const end = Math.max(from, tenth(mark));
    const took = tenth(end - from);
    from = end;
    return took;
  };
  return {
    loadedMs: tenth(marks.loaded),
    paintedMs: tenth(marks.painted),
    phases: {
      loadMs: until(marks.loaded),
      firstFrameMs: until(marks.firstFrame),
      watchMs: until(marks.watched),
      settleMs: until(marks.settled),
      resourcesMs: until(marks.resources),
      finalWaitMs: until(marks.painted),
    },
  };
}

/** Everything measured on one test file, in a fresh app. Times in milliseconds. */
export type FileMeasurements = {
  file: string;
  nodes: number;
  fileBytes: number;
  open: Opening;
  /** After opening: the renderer's working set and JS heap, the main process's and the server's. */
  memory: {
    rendererMB: number;
    rendererHeapMB: number;
    mainHeapMB: number;
    serverHeapMB: number;
  };
  zoom: FrameStats;
  pan: FrameStats;
  /**
   * A fast sideways pan across the file at 100%: frame times, and the most frames in a row that
   * showed an artboard in the window unmounted (culling had not caught up).
   */
  cross: FrameStats & { blankFrames: number };
  /** Nodes in the window whose boxes were found the same with culling on and off (fit, then 100%). */
  layoutChecked: number;
  /** One `set_styles` call from an MCP client: to its answer, to the canvas painted, to disk. */
  setStyles: { answerMs: number; canvasMs: number; diskMs: number };
  getTreeMs: number;
  getNodeMs: number;
  /**
   * The human types in a text on screen at 100%: from a key to its paint (the median, and the
   * slowest), then from Escape to the edit on disk.
   */
  typing: { keyMs: number; worstMs: number; savedMs: number };
  /** The human drags an artboard at 100%: frame times, then from the release to the disk. */
  drag: FrameStats & { savedMs: number };
};

/** The machine and the code measured. */
export type PerfRun = {
  date: string;
  commit: string;
  machine: { platform: string; arch: string; cpu: string; cpus: number; memoryGB: number };
  files: FileMeasurements[];
  /** With `--opens`, each opening in turn, and nothing in `files`. */
  opens?: { file: string; open: Opening }[];
  /** Files whose run failed, with why. */
  failures: { file: string; message: string }[];
};

/** Per file, per measurement (as `flatten` names it): the highest value that passes. */
export type Budgets = Record<string, Record<string, number>>;

/** Not costs: sizes of the input, counts, and the parts of a cost. They have no budget. */
const NOT_COSTS = new Set([
  "nodes",
  "fileBytes",
  "zoom.frames",
  "pan.frames",
  "cross.frames",
  "drag.frames",
  "layoutChecked",
  "open.phases",
]);

/** The measurements of a file that have a budget, by dotted name (`open.paintedMs`). */
export function flatten(measurements: FileMeasurements): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (value: unknown, path: string) => {
    if (NOT_COSTS.has(path)) return;
    if (typeof value === "number") {
      out[path] = value;
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, child] of Object.entries(value))
      walk(child, path === "" ? key : `${path}.${key}`);
  };
  walk(measurements, "");
  return out;
}

/** How far above the first run a budget sits: a ratio, and at least a floor by unit. */
export const BUDGET_MARGIN = 1.5;

/** What is a time between two frames, or ends at a paint. */
const FRAME_TIMES = /^(?:(?:zoom|pan|cross|drag)\.(?:median|p95|worst)Ms|typing\.(?:key|worst)Ms)$/;

function floor(name: string): number {
  // A frame more or less, at 60 Hz, is noise: two frames of room.
  if (name === "cross.blankFrames") return 2;
  if (FRAME_TIMES.test(name)) return 34;
  if (name.endsWith("MB")) return 20;
  return 10;
}

/** Budgets from a run: each value with the margin, rounded up. */
export function budgetsFrom(files: readonly FileMeasurements[]): Budgets {
  const budgets: Budgets = {};
  for (const file of files) {
    const own: Record<string, number> = {};
    for (const [name, value] of Object.entries(flatten(file))) {
      own[name] = Math.ceil(Math.max(value * BUDGET_MARGIN, value + floor(name)));
    }
    budgets[file.file] = own;
  }
  return budgets;
}

/** `existing` with the budgets of `fresh` it lacks: none it has changes. */
export function withMissing(existing: Budgets, fresh: Budgets): Budgets {
  const budgets: Budgets = { ...existing };
  for (const [file, own] of Object.entries(fresh)) budgets[file] = { ...own, ...existing[file] };
  return budgets;
}

export type Overrun = { file: string; measurement: string; value: number; budget: number };

/** Each measurement above its budget. One with no budget is not checked. */
export function overBudget(files: readonly FileMeasurements[], budgets: Budgets): Overrun[] {
  const overruns: Overrun[] = [];
  for (const file of files) {
    const own = budgets[file.file] ?? {};
    for (const [measurement, value] of Object.entries(flatten(file))) {
      const budget = own[measurement];
      if (budget !== undefined && value > budget) {
        overruns.push({ file: file.file, measurement, value, budget });
      }
    }
  }
  return overruns;
}

/** Each measurement with no budget: a file added, or a measurement, since the budgets were set. */
export function unbudgeted(
  files: readonly FileMeasurements[],
  budgets: Budgets,
): { file: string; measurement: string }[] {
  return files.flatMap((file) =>
    Object.keys(flatten(file))
      .filter((measurement) => budgets[file.file]?.[measurement] === undefined)
      .map((measurement) => ({ file: file.file, measurement })),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The budgets file's text, checked: throws unless it maps files to measurements to finite numbers ≥ 0. */
export function parseBudgets(text: string): Budgets {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error("the budgets are not an object of files");
  const budgets: Budgets = {};
  for (const [file, own] of Object.entries(value)) {
    if (!isRecord(own)) throw new Error(`the budgets of ${file} are not an object`);
    const checked: Record<string, number> = {};
    for (const [measurement, budget] of Object.entries(own)) {
      if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) {
        throw new Error(`the budget of ${file} ${measurement} is not a number ≥ 0`);
      }
      checked[measurement] = budget;
    }
    budgets[file] = checked;
  }
  return budgets;
}

/** A Markdown table: one row per measurement, one column per file; `✗` marks an overrun. */
export function table(files: readonly FileMeasurements[], budgets: Budgets): string {
  const columns = files.map((file) => ({ file, values: flatten(file) }));
  const names = [...new Set(columns.flatMap((column) => Object.keys(column.values)))];
  const lines = [
    `| measurement | ${columns.map((column) => column.file.file).join(" | ")} |`,
    `|---|${columns.map(() => "---:").join("|")}|`,
  ];
  for (const name of names) {
    const cells = columns.map(({ file, values }) => {
      const value = values[name];
      if (value === undefined) return "";
      const budget = budgets[file.file]?.[name];
      return budget !== undefined && value > budget ? `✗ ${value} (> ${budget})` : String(value);
    });
    lines.push(`| ${name} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

export type Spread = { median: number; min: number; max: number };
/** The openings of one file: each phase, and each cost by its dotted name. */
export type Openings = { file: string; runs: number; values: Record<string, Spread> };

function spreadOf(values: readonly number[]): Spread {
  const sorted = values.toSorted((a, b) => a - b);
  const [low, high] = [sorted[(sorted.length - 1) >> 1]!, sorted[sorted.length >> 1]!];
  return { median: tenth((low + high) / 2), min: sorted[0]!, max: sorted.at(-1)! };
}

/** The median and the spread of the openings of each file, in the order the files came. */
export function medianOpenings(opens: readonly { file: string; open: Opening }[]): Openings[] {
  return [...Map.groupBy(opens, ({ file }) => file)].map(([file, own]) => {
    const rows = own.map(({ open: { phases, loadedMs, paintedMs } }) => ({
      ...phases,
      "open.loadedMs": loadedMs,
      "open.paintedMs": paintedMs,
    }));
    const names = Object.keys(rows[0]!) as (keyof (typeof rows)[number])[];
    const values = names.map((name) => [name, spreadOf(rows.map((row) => row[name]))] as const);
    return { file, runs: own.length, values: Object.fromEntries(values) };
  });
}

/** Why openings do not pass: a median above its budget, or a cost that has none. */
export function openingFailures(openings: readonly Openings[], budgets: Budgets): string[] {
  return openings.flatMap(({ file, values }) =>
    ["open.loadedMs", "open.paintedMs"].flatMap((name) => {
      const { median } = values[name]!;
      const budget = budgets[file]?.[name];
      if (budget === undefined) {
        return `${file}: ${name} has no budget (run without --opens, with --write-missing-budgets).`;
      }
      return median > budget
        ? `${file}: the median ${name} is ${median}, above its budget of ${budget}.`
        : [];
    }),
  );
}

/** The rows of `openingTable`: what happens, in its order, then the two costs that have a budget. */
const OPENING_ROWS: readonly (readonly [name: string, label: string])[] = [
  ["loadMs", "file load"],
  ["firstFrameMs", "first useful frame"],
  ["watchMs", "until the run watches"],
  ["settleMs", "scene settling"],
  ["resourcesMs", "fonts and images"],
  ["finalWaitMs", "final wait"],
  ["open.loadedMs", "open.loadedMs"],
  ["open.paintedMs", "open.paintedMs, all of it"],
];

/**
 * Where the time of an opening goes, as `table`: a row per phase, a column per file. Of several openings,
 * the median, then the fastest and the slowest: medians of phases only nearly add up to that of the whole.
 */
export function openingTable(openings: readonly Openings[], budgets: Budgets): string {
  const cell = ({ file, runs, values }: Openings, name: string) => {
    const { median, min, max } = values[name]!;
    const budget = budgets[file]?.[name];
    const spread = runs > 1 ? ` (${min}–${max})` : "";
    const over = budget !== undefined && median > budget;
    return over ? `✗ ${median}${spread} (> ${budget})` : `${median}${spread}`;
  };
  return [
    `| opening | ${openings.map(({ file }) => file).join(" | ")} |`,
    `|---|${openings.map(() => "---:").join("|")}|`,
    ...OPENING_ROWS.map(
      ([name, label]) => `| ${label} | ${openings.map((one) => cell(one, name)).join(" | ")} |`,
    ),
  ].join("\n");
}
