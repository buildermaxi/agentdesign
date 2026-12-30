// What a smoke test leaves: whether all of it ran, and, when it failed, what someone needs to find why
// without reading the whole output. `bun run smoke` and `bun run smoke:serve` both end with `conclude`.

import { mkdir, rm } from "node:fs/promises";
import { homedir, release, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FORCED_FAILURE, MAIN_GROUPS, reproduce } from "./smoke-plan.ts";

const ROOT = join(import.meta.dir, "..");

/** Whether the app's window was in front when a check failed. */
export type FrontState = { visible: boolean; focused: boolean; focusRefused: boolean };

/** What one run of Electron writes as it goes, over the same file: a crash leaves the last state. */
export type RunReport = {
  phase: "starting" | "checks" | "ended";
  /** Every group of the run, those left out on purpose included. */
  groups: { name: string; wanted: boolean }[];
  /** The check that runs. */
  current: { group: string; check: string } | null;
  checks: {
    group: string;
    check: string;
    error?: string;
    front?: FrontState;
    /** What each process of the app did in the seconds before it failed. */
    processes?: string[];
  }[];
  /** What was thrown out of any check. */
  thrown?: string;
  versions: Record<string, string>;
};

/** A run of Electron as `scripts/smoke.ts` saw it. */
export type Run = {
  run: string;
  /** The groups it had to run. */
  groups: readonly string[];
  /** `null` when it was not started: `error` or an earlier run says why. */
  exitCode: number | null;
  report: RunReport | null;
  seconds: number;
  /** What failed around it: a server that did not start. */
  error?: string;
};

export type Failure = {
  /** Where it failed: run, group and check, or file and test. */
  scenario: string;
  phase: string;
  /** What was found, the assertion of a check included. */
  problem: string;
  front?: FrontState;
  processes?: string[];
  reproduce: string;
};

/** All that is wrong with `runs`, in order: failed checks, and what should have run and did not. */
export function failuresOf(runs: readonly Run[]): Failure[] {
  return runs.flatMap((one) => {
    const { run, groups, exitCode, report, error } = one;
    const failure = (phase: string, problem: string, group?: string, check?: string): Failure => ({
      scenario: [run, group, check].filter((part) => part !== undefined).join(" › "),
      phase,
      problem,
      reproduce: reproduce(run, group),
    });
    const around = error === undefined ? [] : [failure("setup", error)];
    if (exitCode === null) {
      return around.length > 0
        ? around
        : [failure("setup", "It did not run: one before it failed.")];
    }
    if (report === null) {
      return [...around, failure("report", `It left no report, and exited ${exitCode}.`)];
    }
    const failures: Failure[] = [];
    for (const { group, check, error: problem, front, processes } of report.checks) {
      if (problem === undefined) continue;
      const found = failure("check", problem, group, check);
      failures.push({
        ...found,
        ...(front === undefined ? {} : { front }),
        ...(processes === undefined ? {} : { processes }),
      });
    }
    failures.push(...around);
    if (report.phase !== "ended") {
      const { group, check } = report.current ?? {};
      const last = group ?? report.groups.findLast(({ wanted }) => wanted)?.name;
      const problem = report.thrown ?? `It exited ${exitCode} before its end.`;
      const phase =
        report.current === null && report.phase === "checks" ? "between checks" : report.phase;
      // The groups after this one are missing for that alone.
      return [...failures, failure(phase, problem, last, check)];
    }
    const ran = report.groups.filter(({ wanted }) => wanted).map(({ name }) => name);
    const incomplete = (group: string, problem: string) =>
      failures.push(failure("completeness", problem, group));
    for (const group of groups) {
      if (!ran.includes(group)) incomplete(group, "This group did not run.");
      else if (!report.checks.some((check) => check.group === group)) {
        incomplete(group, "This group ran no check.");
      }
    }
    for (const [i, group] of ran.entries()) {
      if (ran.indexOf(group) < i) incomplete(group, "This group ran twice.");
      else if (!groups.includes(group)) incomplete(group, "This group was not asked for.");
    }
    if (run === "main") {
      const known = new Set<string>([...MAIN_GROUPS, FORCED_FAILURE]);
      const has = new Set(report.groups.map(({ name }) => name));
      for (const group of has) {
        if (!known.has(group)) incomplete(group, "This group is not in `scripts/smoke-plan.ts`.");
      }
      // Seen even by a run of some groups alone.
      for (const group of MAIN_GROUPS) {
        if (!has.has(group) && !groups.includes(group)) {
          incomplete(group, "`packages/desktop/tests/smoke/main.ts` no longer has this group.");
        }
      }
    }
    if (exitCode !== 0 && failures.length === 0) {
      failures.push(failure("exit", `Every check passed, and it exited ${exitCode}.`));
    }
    return failures;
  });
}

/**
 * Why `offline` cannot run after `runs`, or `undefined`: it starts on the font cache the main run fills,
 * and without one it fails on fonts, far from what went wrong (#66).
 */
export function whyNotOffline(runs: readonly Run[]): string | undefined {
  const ended = runs.find(({ run }) => run === "main")?.report?.phase === "ended";
  if (ended) return undefined;
  return "It did not run: the main run, whose font cache it starts on, did not reach its end.";
}

/** The report a run of Electron left at `path`, or `null`. */
export async function readRunReport(path: string): Promise<RunReport | null> {
  try {
    // Our own process wrote it, into a folder made for this run.
    return (await Bun.file(path).json()) as RunReport;
  } catch {
    return null;
  }
}

/** The most a problem says in the report: a failure on a large document prints all of it. */
const MAX_PROBLEM = 2_000;
/** The most failures the report has. */
const MAX_FAILURES = 20;

/** Where things are on this machine, the longest path first: one may be inside another. */
const PLACES = [
  [ROOT, "."],
  [tmpdir(), "<tmp>"],
  [homedir(), "~"],
]
  .filter(([path]) => path!.length > 1)
  .toSorted(([a], [b]) => b!.length - a!.length) as [string, string][];

/** `text` without what a report has no business telling: the person's folders, addresses and secrets. */
export function redact(text: string): string {
  // Enough for what is kept of it.
  let out = text.slice(0, 4 * MAX_PROBLEM);
  for (const [path, name] of PLACES) out = out.replaceAll(path, name);
  return (
    out
      .replaceAll(/\b(bearer|basic)\s+[^\s"',\\]+/gi, "$1 <redacted>")
      // All the cookies of a header, to the end of its line or of its string.
      .replaceAll(/(cookie\\?["']?\s*:\s*\\?["']?)[^\n"'\\]+/gi, "$1<redacted>")
      // `?token=…`, `"cf-access-client-secret": "…"`, `cookie: …`.
      .replaceAll(
        /([\w-]*(?:token|secret|password|cookie|authorization)[\w-]*\\?["']?\s*[=:]\s*\\?["']?)(?!<redacted>|(?:bearer|basic) <redacted>)[^\s"'&,;\\]+/gi,
        "$1<redacted>",
      )
      .replaceAll(/([?&#]code=)[^\s"'&\\]+/gi, "$1<redacted>")
      .replaceAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<redacted>")
      // An invitation's code as it is shown (`packages/core/src/invitation.ts`).
      .replaceAll(/\b[\dA-Z]{4}-[\dA-Z]{4}-[\dA-Z]{4}\b/g, "<redacted>")
      // A key or a hash: long, with a digit in it.
      .replaceAll(/(?<![\w-])(?=[\w-]*\d)[\w-]{32,}/g, "<redacted>")
  );
}

const git = async (...args: string[]) =>
  (await Bun.$`git ${args}`.cwd(ROOT).quiet().nothrow().text()).trim();

/** The commit checked out. In CI it is the merge of a PR: the commit of its branch is said too. */
async function revision(): Promise<Record<string, unknown>> {
  const commit = await git("cat-file", "-p", "HEAD");
  const parents = [...commit.matchAll(/^parent (\w+)$/gm)].map(([, parent]) => parent!);
  return {
    commit: await git("rev-parse", "HEAD"),
    ...(parents.length === 2 ? { mergeOf: parents[1] } : {}),
    uncommittedChanges: (await git("status", "--porcelain")) !== "",
  };
}

async function versions(): Promise<Record<string, string>> {
  const node = (await Bun.$`node --version`.quiet().nothrow().text()).trim();
  return {
    bun: Bun.version,
    ...(node === "" ? {} : { node }),
    system: `${process.platform} ${release()} ${process.arch}`,
  };
}

/** Where `conclude` writes the report of a failure, which CI keeps: `out/smoke/<name>.json`. */
export const reportPath = (name: string, root = ROOT) => join(root, "out/smoke", `${name}.json`);

function redacted(failure: Failure): Failure {
  const { scenario, phase, problem, front, processes, reproduce: again } = failure;
  const told = redact(problem);
  return {
    scenario: redact(scenario),
    phase,
    problem: told.length > MAX_PROBLEM ? `${told.slice(0, MAX_PROBLEM)}…` : told,
    ...(front === undefined ? {} : { front }),
    ...(processes === undefined ? {} : { processes: processes.map(redact) }),
    reproduce: redact(again),
  };
}

const shown = ({ visible, focused, focusRefused }: FrontState) =>
  `${visible ? "visible" : "hidden"}, ${focused ? "with" : "without"} the focus` +
  (focusRefused ? ", which this window manager refuses it" : "");

/**
 * Ends a smoke test: with no failure, nothing is left of an earlier one. Else the first failure is told
 * last, where one looks first, and all of them are written to `path`. Resolves with the exit code.
 */
export async function conclude(
  failures: readonly Failure[],
  { path, tools = {} }: { path: string; tools?: Record<string, string> },
): Promise<number> {
  await rm(path, { force: true });
  const [first] = failures;
  if (first === undefined) return 0;
  const told = failures.slice(0, MAX_FAILURES).map(redacted);
  const report = {
    first: told[0]!,
    failures: failures.length,
    others: told.slice(1),
    revision: await revision(),
    versions: { ...(await versions()), ...tools },
  };
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, `${JSON.stringify(report, null, 2)}\n`);
  const { scenario, phase, problem, front, processes = [] } = report.first;
  const more = failures.length - 1;
  console.error(
    [
      `\nFirst failure${more === 0 ? "" : `, of ${failures.length}`}: ${scenario}`,
      `  phase: ${phase}`,
      ...problem.split("\n").map((line) => `  ${line}`),
      ...(front === undefined ? [] : [`  window: ${shown(front)}`]),
      ...processes.map((line) => `  process: ${line}`),
      ...told.slice(1).map((one) => `Also: ${one.scenario} (${one.phase})`),
      `Revision: ${JSON.stringify(report.revision)}`,
      `Versions: ${JSON.stringify(report.versions)}`,
      `Again: ${report.first.reproduce}`,
      `Report: ${redact(path)}`,
    ].join("\n"),
  );
  return 1;
}
