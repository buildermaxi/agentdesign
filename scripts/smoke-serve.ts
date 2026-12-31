// `bun run smoke:serve [<file>…] [-t <name>]`, or `--shard=<name>`: `agentdesign serve` end to end, with a real MCP client and a
// real Chromium. Bun does not discover these files, whose names are not those of tests, so that
// `bun run test` leaves them out: each is written in `SHARDS`, and one that is not fails (#21).

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesWithTests, readSources } from "./check-focused.ts";
import { conclude, type Failure, reportPath } from "./smoke-report.ts";
import { isTestFile, type TestCase, testCases } from "./test.ts";

const ROOT = join(import.meta.dir, "..");

/** `--shard=<name>`: CI runs each on a machine of its own, in about the same time. */
const SHARDS: Readonly<Record<string, readonly string[]>> = {
  server: [
    "packages/server/tests/smoke/serve.ts",
    "packages/server/tests/smoke/sync.ts",
    "packages/server/tests/smoke/remote.ts",
    "packages/server/tests/smoke/code.ts",
    "packages/server/tests/smoke/svg-text.ts",
  ],
  page: ["packages/server/tests/smoke/render.ts", "packages/server/tests/smoke/browser.ts"],
  agents: ["packages/mcp/evals/smoke.ts", "packages/desktop/tests/fixture/smoke.ts"],
};
export const SERVE_SHARDS = Object.keys(SHARDS);

export const ENTRIES = Object.values(SHARDS).flat();

/** The files of `root` with tests that neither `bun run test` finds nor `entries` has, and the reverse. */
export async function unregistered(
  root: string,
  entries: readonly string[] = ENTRIES,
): Promise<{ missing: string[]; gone: string[] }> {
  const sources = await readSources(root);
  const withTests = await filesWithTests(sources, isTestFile);
  return {
    missing: withTests.filter((file) => !entries.includes(file)),
    gone: entries.filter((file) => !withTests.includes(file)),
  };
}

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
/** What to type to run `file`, or one test of it, again. */
function reproduce(file: string, name?: string): string {
  const pattern = name?.replaceAll(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`);
  return `bun run smoke:serve ${file}${pattern === undefined ? "" : ` -t ${quoted(pattern)}`}`;
}

/** What Bun reports a failure outside of any test as, and its phase. Before 1.5, a file that does not load is absent. */
const NAMELESS = new Map([
  ["(unnamed)", "hook"],
  ["(unhandled error)", "load"],
]);

/** What is wrong with a run of `files`, by its report. `byName`: only the tests of one name were asked for. */
export function failuresOf(
  files: readonly string[],
  cases: readonly TestCase[],
  { exitCode, byName }: { exitCode: number; byName: boolean },
): Failure[] {
  const failures: Failure[] = [];
  for (const file of files) {
    const own = cases.filter((one) => one.file === file);
    for (const { name, group, outcome, message } of own) {
      const scenario = [file, group, name].filter((part) => part !== "").join(" › ");
      if (outcome === "failed") {
        const nameless = NAMELESS.get(name);
        const again = reproduce(file, nameless === undefined ? name : undefined);
        const phase = nameless ?? "test";
        failures.push({ scenario, phase, problem: message, reproduce: again });
      } else if (outcome === "skipped" && !byName) {
        const problem = `This test was skipped${message === "" ? "" : ` (${message})`}.`;
        failures.push({
          scenario,
          phase: "completeness",
          problem,
          reproduce: reproduce(file, name),
        });
      }
    }
    if (own.length === 0) {
      const problem =
        "No test of this file is in the report: it did not load, had none, or ended the run.";
      failures.push({
        scenario: file,
        phase: "completeness",
        problem,
        reproduce: reproduce(file),
      });
    }
  }
  const again = `bun run smoke:serve${files.length === ENTRIES.length ? "" : ` ${files.join(" ")}`}`;
  if (byName && cases.every(({ outcome }) => outcome === "skipped")) {
    failures.push({
      scenario: files.join(", "),
      phase: "completeness",
      problem: "No test ran.",
      reproduce: again,
    });
  }
  if (exitCode !== 0 && failures.length === 0) {
    const problem = `Every test of the report passed, and Bun exited ${exitCode}.`;
    failures.push({ scenario: "bun test", phase: "exit", problem, reproduce: again });
  }
  return failures;
}

/** Runs `files`, all of `entries` if none is given, and tells what failed. `quiet` for its tests. */
export async function runServe({
  root,
  entries = ENTRIES,
  files = [],
  name,
  quiet = false,
}: {
  root: string;
  entries?: readonly string[];
  files?: readonly string[];
  name?: string | undefined;
  quiet?: boolean;
}): Promise<Failure[]> {
  const { missing, gone } = await unregistered(root, entries);
  const failures = [
    ...missing.map((file) => [
      file,
      "Its tests run nowhere: name it `*.test.ts`, or add it to `SHARDS`.",
    ]),
    ...gone.map((file) => [file, "`SHARDS` has it, and it is no file with tests."]),
  ].map(([file, problem]): Failure => ({
    scenario: file!,
    phase: "completeness",
    problem: `${problem} (scripts/smoke-serve.ts)`,
    reproduce: "bun run smoke:serve",
  }));
  const chosen = files.length === 0 ? entries.filter((file) => !gone.includes(file)) : files;
  const folder = await mkdtemp(join(tmpdir(), "opendesign-junit-"));
  try {
    const path = join(folder, "report.xml");
    const command = [process.execPath, "test", "--timeout", "60000"];
    command.push("--reporter=junit", `--reporter-outfile=${path}`);
    if (name !== undefined) command.push("-t", name);
    const output = quiet ? "ignore" : "inherit";
    const child = Bun.spawn([...command, ...chosen.map((file) => `./${file}`)], {
      cwd: root,
      stdio: ["ignore", output, output],
    });
    const exitCode = await child.exited;
    const report = Bun.file(path);
    const cases = testCases((await report.exists()) ? await report.text() : "");
    failures.push(...failuresOf(chosen, cases, { exitCode, byName: name !== undefined }));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  return failures;
}

/** The files and the name `args`, the command line, asks for. A file may be the end of its path. */
export function chosenBy(
  args: readonly string[],
  entries: readonly string[] = ENTRIES,
): { files: string[]; name: string | undefined } {
  const files: string[] = [];
  let name: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-t" || arg === "--test-name-pattern") {
      name = args[++i];
      if (name === undefined) throw new Error(`${arg} takes the name of a test.`);
      continue;
    }
    if (arg.startsWith("--shard=")) {
      const shard = SHARDS[arg.slice("--shard=".length)];
      if (shard === undefined || args.length > 1) {
        throw new Error(`Give one shard, and nothing else: ${SERVE_SHARDS.join(", ")}.`);
      }
      return { files: [...shard], name: undefined };
    }
    const wanted = arg.replace(/^\.\//, "");
    const found = entries.filter((file) => file === wanted || file.endsWith(`/${wanted}`));
    if (found.length === 0) {
      throw new Error(`${arg} is no file of \`bun run smoke:serve\`:\n${entries.join("\n")}`);
    }
    files.push(...found);
  }
  return { files: [...new Set(files)], name };
}

/** The Chromium that `bun run install-browser` downloads. */
async function chromiumVersion(): Promise<string> {
  const path = join(ROOT, "packages/server/node_modules/playwright-core/browsers.json");
  const { browsers } = (await Bun.file(path).json()) as {
    browsers: { name: string; browserVersion?: string }[];
  };
  return browsers.find(({ name }) => name === "chromium-headless-shell")?.browserVersion ?? "";
}

if (import.meta.main) {
  const failures = await runServe({ root: ROOT, ...chosenBy(process.argv.slice(2)) });
  const chromium = failures.length === 0 ? "" : await chromiumVersion();
  process.exit(await conclude(failures, { path: reportPath("smoke-serve"), tools: { chromium } }));
}
