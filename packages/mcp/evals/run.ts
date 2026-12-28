// `bun run evals`: gives real agents real work through our MCP, and checks what they made. By hand only:
// it calls a model. README.md says when, what it costs and how to add a case.

import { appendFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { EvalCase } from "./case.ts";
import { CASES } from "./cases.ts";
import { claudeCode } from "./claude-code.ts";
import { needsAnother, readResults, type Sample, summarize, verdictOf } from "./results.ts";
import { runCase } from "./world.ts";

const USAGE = `Usage: bun run evals [options]
  --case <id>[,<id>]  Only these: ${CASES.map(({ id }) => id).join(", ")}.
  --model <model>     What Claude Code runs on (default claude-opus-5-6).
  --effort <level>    Its effort (default Claude Code's own).
  --samples <n>       Runs of each case (default 2, and a third when they disagree).
  --budget <dollars>  No run starts once this much is spent, at list price (default 10).
  --out <folder>      Where the results go (default packages/mcp/evals/runs/<time>).
  --baseline <folder> The results of an earlier run, to compare with.`;

/** What one run may spend: an agent still working then has failed. */
const MAX_DOLLARS_A_RUN = 2;
/** Each has a server, a Chromium and an agent. */
const CONCURRENCY = 3;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function readOptions() {
  try {
    return parseArgs({
      options: {
        case: { type: "string", multiple: true },
        model: { type: "string", default: "claude-opus-5-6" },
        effort: { type: "string" },
        samples: { type: "string", default: "2" },
        budget: { type: "string", default: "10" },
        out: { type: "string" },
        baseline: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

const options = readOptions();
const samples = Number(options.samples);
const budget = Number(options.budget);
if (!Number.isInteger(samples) || samples < 1) fail("--samples must be a whole number, 1 or more.");
if (!(budget > 0)) fail("--budget must be a number of dollars.");
const ids = options.case?.flatMap((list) => list.split(",")) ?? CASES.map(({ id }) => id);
const cases = ids.map(
  (id) => CASES.find((one) => one.id === id) ?? fail(`There is no case \`${id}\`.`),
);
if (Bun.which("claude") === null) fail("Claude Code (`claude`) is not installed.");

const resultsOf = (folder: string) => join(folder, "results.jsonl");
const baseline =
  options.baseline === undefined
    ? []
    : readResults(await Bun.file(resultsOf(resolve(options.baseline))).text());
const time = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
const out = resolve(options.out ?? join(import.meta.dir, "runs", time));
if (await Bun.file(resultsOf(out)).exists()) fail(`${out} has results already.`);
await mkdir(out, { recursive: true });

const { model, effort } = options;
const agent = claudeCode({
  model,
  maxDollars: Math.min(MAX_DOLLARS_A_RUN, budget),
  ...(effort === undefined ? {} : { effort }),
});
const done: Sample[] = [];
const spent = () => done.reduce((total, { dollars }) => total + dollars, 0);

async function runSample(one: EvalCase, sample: number): Promise<void> {
  const start = performance.now();
  const base = { case: one.id, sample, model };
  const seconds = () => Math.round((performance.now() - start) / 1000);
  let result: Sample;
  try {
    const { problems, report } = await runCase(one, async (task) => {
      const run = await agent(task);
      await Bun.write(join(out, `${one.id}-${sample}.jsonl`), run.transcript);
      return run;
    });
    const { calls, dollars, finished } = report;
    result = {
      ...base,
      problems: finished ? problems : [`Still working at $${MAX_DOLLARS_A_RUN}.`, ...problems],
      calls: calls.length,
      failedCalls: calls.filter((call) => call.failed).length,
      dollars,
      seconds: seconds(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { ...base, error: message, dollars: 0, seconds: seconds() };
  }
  done.push(result);
  await appendFile(resultsOf(out), `${JSON.stringify(result)}\n`);
  const said = result.error === undefined ? (result.problems?.length ? "fail" : "pass") : "error";
  console.log(`${said}  ${one.id} #${sample}, ${result.seconds} s`);
}

const queue = cases.flatMap((one) =>
  Array.from({ length: samples }, (_, index) => ({ one, sample: index + 1 })),
);
let left = 0;
async function work(): Promise<void> {
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (spent() >= budget) {
      left++;
      continue;
    }
    const { one, sample } = next;
    // oxlint-disable-next-line no-await-in-loop -- one run at a time for each of the CONCURRENCY workers
    await runSample(one, sample);
    const own = done.filter((result) => result.case === one.id);
    if (samples === 2 && needsAnother(own)) queue.push({ one, sample: 3 });
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, work));

const order = new Map(ids.map((id, index) => [id, index]));
const sorted = done.toSorted(
  (a, b) => (order.get(a.case) ?? 0) - (order.get(b.case) ?? 0) || a.sample - b.sample,
);
const summary = summarize(sorted, baseline);
await Bun.write(join(out, "summary.txt"), `${summary}\n`);
console.log(`\n${summary}\n${out}`);
if (left > 0) console.error(`${left} runs were left out: $${budget} was spent.`);
const verdicts = [...Map.groupBy(sorted, (one) => one.case).values()].map(verdictOf);
const judgedAll = verdicts.length === cases.length && !verdicts.includes("not judged");
process.exit(judgedAll && left === 0 ? (verdicts.includes("fail") ? 1 : 0) : 2);
