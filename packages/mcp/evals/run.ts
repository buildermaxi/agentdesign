// `bun run evals`: gives real agents real work through our MCP, and checks what they made. By hand only:
// it calls a model. README.md says when, what it costs and how to add a case.

import { appendFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type EvalCase, fingerprint, NotExercised } from "./case.ts";
import { CASES } from "./cases.ts";
import { claudeCode, RunError } from "./claude-code.ts";
import { CHECKOUT } from "./hosts.ts";
import { openLedger } from "./ledger.ts";
import { exitCodeOf, readResults, type Sample, summarize } from "./results.ts";
import { runSamples } from "./schedule.ts";
import { runCase } from "./world.ts";

const USAGE = `Usage: bun run evals [options]
  --case <id>[,<id>]  Only these: ${CASES.map(({ id }) => id).join(", ")}.
  --model <model>     What Claude Code runs on (default claude-opus-5-6).
  --effort <level>    Its effort (default Claude Code's own).
  --samples <n>       Runs of each case (default 2, and a third when they disagree).
  --budget <dollars>  What this command may cost, at list price (default 10): no run starts that could
                      take it past.
  --ledger <file>     Adds what each run cost to this file, which several commands may share,
                      one after the other.
  --total <dollars>   What all the runs of the ledger may cost together, those of before included.
  --checkout <folder> Another checkout of agentdesign, built there (\`bun run build:serve\`): its tools and
                      texts are those the agent gets, with the cases and the checks of this one.
  --out <folder>      Where the results go (default packages/mcp/evals/runs/<time>).
  --baseline <folder> The results of an earlier run, to compare with.`;

/** What one run may spend: an agent still working then has failed. */
const MAX_DOLLARS_A_RUN = 2;
/** What it may cost past that: Claude Code looks at what it spent after an answer, never during one. */
const LAST_ANSWER_DOLLARS = 1;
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
        ledger: { type: "string" },
        total: { type: "string" },
        checkout: { type: "string", default: CHECKOUT },
        out: { type: "string" },
        baseline: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

function ledgerAt(path: string) {
  try {
    return openLedger(path);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

const options = readOptions();
const samples = Number(options.samples);
const total = options.total === undefined ? undefined : Number(options.total);
if (!Number.isInteger(samples) || samples < 1) fail("--samples must be a whole number, 1 or more.");
if (!(Number(options.budget) > 0)) fail("--budget must be a number of dollars.");
if (total !== undefined && !(total > 0)) fail("--total must be a number of dollars.");
if (total !== undefined && options.ledger === undefined) fail("--total is of a --ledger.");
const checkout = resolve(options.checkout);
if (!(await Bun.file(join(checkout, "dist/serve.mjs")).exists())) {
  fail(`${checkout} is not built: \`bun run build:serve\` there first.`);
}
const asked = options.case?.flatMap((list) => list.split(",")) ?? CASES.map(({ id }) => id);
const ids = [...new Set(asked)];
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

const ledger = options.ledger === undefined ? undefined : ledgerAt(resolve(options.ledger));
// However it ends, but for a kill.
process.on("exit", () => ledger?.close());
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(2));
const remaining = total === undefined ? Infinity : total - (ledger?.spent ?? 0);
const budget = Math.min(Number(options.budget), remaining);
const { model, effort } = options;
const maxDollars = MAX_DOLLARS_A_RUN;
const most = maxDollars + LAST_ANSWER_DOLLARS;
if (budget < most) {
  fail(`A run may cost $${most}, and $${Math.max(0, budget).toFixed(2)} is left: none can start.`);
}
/** What a command says, on one line. */
const said = (command: string[]) =>
  Bun.spawnSync(command, { cwd: checkout }).stdout.toString().trim();
const client = said(["claude", "--version"]);
const changed = said(["git", "status", "--porcelain", "--untracked-files=no"]) !== "";
const build = `${said(["git", "rev-parse", "--short=12", "HEAD"])}${changed ? ".changed" : ""}`;
const agent = claudeCode({
  model,
  maxDollars,
  ...(effort === undefined ? {} : { effort }),
});

async function runSample(one: EvalCase, sample: number): Promise<Sample> {
  const { id } = one;
  const start = performance.now();
  let dollars = 0;
  let limited = false;
  let transcript = "";
  let judged: Partial<Sample>;
  const ended = ledger?.starts(`${out}/${id}-${sample}`, most);
  try {
    const work = async (task: Parameters<typeof agent>[0]) => {
      const run = await agent(task);
      // Spent and said, whatever becomes of its work.
      ({ dollars, transcript, limited } = run);
      return run;
    };
    const { problems, firstRead, report } = await runCase(one, work, checkout);
    const unfinished = report.finished ? [] : [`Still working at $${maxDollars}.`];
    judged = {
      problems: [...unfinished, ...problems],
      calls: report.calls.length,
      failedCalls: report.calls.filter((call) => call.failed).length,
      ...(firstRead === null ? {} : { firstRead }),
    };
  } catch (error) {
    if (error instanceof RunError) ({ dollars = most, transcript } = error);
    judged = {
      error: error instanceof Error ? error.message : String(error),
      why:
        error instanceof RunError
          ? error.why
          : error instanceof NotExercised
            ? "scene"
            : "infrastructure",
    };
  }
  ended?.(dollars);
  if (transcript !== "") await Bun.write(join(out, `${id}-${sample}.jsonl`), transcript);
  const seconds = Math.round((performance.now() - start) / 1000);
  const result: Sample = {
    case: id,
    sample,
    model,
    ...(effort === undefined ? {} : { effort }),
    client,
    fixture: fingerprint(one),
    samples,
    build,
    ...judged,
    ...(limited ? { limited } : {}),
    dollars,
    seconds,
  };
  await appendFile(resultsOf(out), `${JSON.stringify(result)}\n`);
  const verdict = result.problems?.length ? "fail" : "pass";
  const so = ledger === undefined ? "" : `, $${ledger.spent.toFixed(2)} so far`;
  console.log(
    `${result.why ?? verdict}  ${id} #${sample}, ${seconds} s, $${dollars.toFixed(2)}${so}`,
  );
  return result;
}

const { done, left, stopped } = await runSamples({
  ids: cases.map(({ id }) => id),
  samples,
  budget,
  most,
  concurrency: CONCURRENCY,
  run: (id, sample) => runSample(cases.find((one) => one.id === id) as EvalCase, sample),
});

const order = new Map(ids.map((id, index) => [id, index]));
const sorted = done.toSorted(
  (a, b) => (order.get(a.case) ?? 0) - (order.get(b.case) ?? 0) || a.sample - b.sample,
);
const summary = summarize(sorted, baseline);
await Bun.write(join(out, "summary.txt"), `${summary}\n`);
console.log(`\n${summary}\n${out}`);
if (left > 0) {
  const reason =
    stopped === "access"
      ? "the access was refused or the plan is used up. Do not start again before that is looked at"
      : `another could have gone past $${budget.toFixed(2)}`;
  console.error(`${left} runs were left out: ${reason}.`);
}
process.exit(exitCodeOf(done, left));
