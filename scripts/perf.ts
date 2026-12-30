// `bun run perf [-- --files=1k-many,5k-few] [-- --opens=<n>] [-- --write-budgets]`: builds the app and the perf entry,
// then measures each generated test file in a fresh app, in real Electron (see
// `packages/desktop/tests/perf/main.ts`). Writes the report to `perf-report.json`, prints it as a
// table, and fails when a measurement is above its budget (`scripts/perf-budgets.json`) or has none,
// or when the budgets file is missing or unreadable.
// `--opens` measures the opening alone, `n` times for each file, the files in turn: its medians are held to
// the budgets, as one opening says little (#9).
// `--write-budgets` sets the budgets from this run instead, with a margin (`BUDGET_MARGIN`).
// `--write-missing-budgets` sets only those of a measurement or a file that has none yet, then
// checks the run: the budgets set before never move.
//
// Run by hand, on one machine: the budgets hold for the machine they were set on. Not part of
// `check` or CI, whose shared runners make timings noise.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { arch, cpus, platform, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { build } from "./build.ts";
import { runElectron } from "./electron.ts";
import {
  type Budgets,
  budgetsFrom,
  type FileMeasurements,
  medianOpenings,
  type Opening,
  openingTable,
  overBudget,
  parseBudgets,
  type PerfRun,
  table,
  unbudgeted,
  withMissing,
} from "./perf-report.ts";

const ROOT = join(import.meta.dir, "..");
const REPORT = join(ROOT, "perf-report.json");
const BUDGETS = join(import.meta.dir, "perf-budgets.json");
/** Larger than the window (1280×800), so all of it is on screen. */
const SCREEN = "1920x1080x24";

function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The budgets on disk; `undefined` when there is no file. Throws when the file is unreadable. */
async function readBudgets(): Promise<Budgets | undefined> {
  const file = Bun.file(BUDGETS);
  if (!(await file.exists())) return undefined;
  try {
    return parseBudgets(await file.text());
  } catch (error) {
    throw new Error(
      `${BUDGETS} is unreadable (${messageOf(error)}): fix it, or delete it and run with --write-budgets.`,
      { cause: error },
    );
  }
}

/** How many openings of each file are asked for; `undefined`: everything is measured, once. */
function opensAsked(): number | undefined {
  const asked = argument("opens");
  if (asked === undefined) return undefined;
  if (!/^[1-9]\d{0,2}$/.test(asked)) throw new Error("--opens is a number from 1 to 999.");
  if (process.argv.some((arg) => arg.startsWith("--write-"))) {
    throw new Error("--opens writes no budget: it measures the opening alone.");
  }
  return Number(asked);
}

/** Measures each file asked, in a fresh app, using `scratch` for what the apps write. */
async function measure(scratch: string, opens: number | undefined): Promise<PerfRun> {
  const listPath = join(scratch, "files.json");
  if ((await runElectron("perf.mjs", ["--list", `--out=${listPath}`])) !== 0) {
    throw new Error("the perf entry could not list its files");
  }
  const all = await readJson(listPath);
  if (!Array.isArray(all) || all.length === 0 || !all.every((name) => typeof name === "string")) {
    throw new Error("the perf entry listed no files");
  }
  const asked = argument("files")?.split(",");
  const unknown = asked?.filter((name) => !all.includes(name)) ?? [];
  if (unknown.length > 0) {
    throw new Error(`unknown perf files: ${unknown.join(", ")}. Known: ${all.join(", ")}.`);
  }
  const names: readonly string[] = asked ?? all;

  const files: FileMeasurements[] = [];
  const opened: { file: string; open: Opening }[] = [];
  const failures: PerfRun["failures"] = [];
  // In turn: what slows the machine for a while slows every file.
  const turns = Array.from({ length: opens ?? 1 }, () => names).flat();
  for (const [turn, name] of turns.entries()) {
    console.log(`Measuring ${name}…${opens === undefined ? "" : ` (${turn + 1}/${turns.length})`}`);
    const out = join(scratch, `${name}.json`);
    // One file at a time, each in a fresh app: runs in parallel would measure each other.
    // oxlint-disable-next-line no-await-in-loop -- one app at a time, see above
    const code = await runElectron(
      "perf.mjs",
      [`--file=${name}`, `--out=${out}`, ...(opens === undefined ? [] : ["--open-only"])],
      SCREEN,
    );
    if (code !== 0) {
      failures.push({ file: name, message: `exit code ${code}` });
      continue;
    }
    try {
      // The entry wrote it, from the type `FileMeasurements`, or `Opening` for an opening alone.
      // oxlint-disable-next-line no-await-in-loop -- one app at a time, see above
      const measured = await readJson(out);
      if (opens === undefined) files.push(measured as FileMeasurements);
      else opened.push({ file: name, open: measured as Opening });
    } catch (error) {
      failures.push({ file: name, message: `no report (${messageOf(error)})` });
    }
  }

  const commit = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT });
  const [cpu] = cpus();
  return {
    date: new Date().toISOString(),
    commit: commit.stdout.toString().trim(),
    machine: {
      platform: platform(),
      arch: arch(),
      cpu: cpu?.model ?? "unknown",
      cpus: cpus().length,
      memoryGB: Math.round(totalmem() / 1024 ** 3),
    },
    files,
    ...(opens === undefined ? {} : { opens: opened }),
    failures,
  };
}

/** The whole run; resolves to the exit code. */
async function main(): Promise<number> {
  const writing = process.argv.includes("--write-budgets");
  const opens = opensAsked();
  // Before minutes of measuring: a run against budgets that cannot be read checks nothing.
  const existing = await readBudgets();
  if (existing === undefined && !writing) {
    throw new Error(`no budgets at ${BUDGETS}: run \`bun run perf -- --write-budgets\` first.`);
  }
  if (!(await build({ smoke: false, perf: true }))) return 1;

  const scratch = await mkdtemp(join(tmpdir(), "opendesign-perf-run-"));
  let run: PerfRun;
  try {
    run = await measure(scratch, opens);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  await writeFile(REPORT, `${JSON.stringify(run, null, 2)}\n`);
  const { machine } = run;
  console.log(
    `\nCommit ${run.commit}, ${machine.platform} ${machine.arch}, ${machine.cpu} ×${machine.cpus}, ` +
      `${machine.memoryGB} GB. Report: ${REPORT}\n`,
  );
  for (const { file, message } of run.failures) {
    console.error(`✗ ${file}: the run failed (${message}).`);
  }

  if (writing) {
    // Only the files measured change: a run of some files keeps the budgets of the others.
    const budgets: Budgets = { ...existing, ...budgetsFrom(run.files) };
    await writeFile(BUDGETS, `${JSON.stringify(budgets, null, 2)}\n`);
    console.log(table(run.files, budgets));
    console.log(`\nBudgets written to ${BUDGETS}.`);
    return run.failures.length > 0 ? 1 : 0;
  }

  let budgets = existing ?? {};
  if (run.opens !== undefined) {
    const openings = medianOpenings(run.opens);
    if (openings.length === 0) return 1;
    console.log(openingTable(openings, budgets));
    let over = false;
    for (const { file, values } of openings) {
      for (const [measurement, { median }] of Object.entries(values)) {
        const budget = budgets[file]?.[measurement];
        if (budget === undefined || median <= budget) continue;
        over = true;
        console.error(`✗ ${file}: the median ${measurement} is ${median}, above ${budget}.`);
      }
    }
    return over || run.failures.length > 0 ? 1 : 0;
  }
  if (process.argv.includes("--write-missing-budgets")) {
    budgets = withMissing(budgets, budgetsFrom(run.files));
    await writeFile(BUDGETS, `${JSON.stringify(budgets, null, 2)}\n`);
    console.log(`Missing budgets written to ${BUDGETS}.`);
  }
  console.log(table(run.files, budgets));
  const openings = medianOpenings(run.files);
  if (openings.length > 0) console.log(`\n${openingTable(openings, budgets)}`);
  const overruns = overBudget(run.files, budgets);
  for (const { file, measurement, value, budget } of overruns) {
    console.error(`✗ ${file}: ${measurement} is ${value}, above its budget of ${budget}.`);
  }
  const missing = unbudgeted(run.files, budgets);
  for (const { file, measurement } of missing) {
    console.error(`✗ ${file}: ${measurement} has no budget (run with --write-missing-budgets).`);
  }
  return overruns.length > 0 || missing.length > 0 || run.failures.length > 0 ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`perf: ${messageOf(error)}`);
  process.exitCode = 1;
}
