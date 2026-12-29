import { expect, test } from "bun:test";
import { join } from "node:path";

type Step = { if?: string; uses?: string; run?: string; env?: object };
type Job = {
  if?: string;
  needs?: string[];
  strategy?: { matrix: { run: string[] } };
  steps: Step[];
};

const file = Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml"));
const { jobs } = Bun.YAML.parse(await file.text()) as { jobs: Record<string, Job> };

/** Jobs `main` does not require, for the reason the workflow gives. */
const NOT_REQUIRED = new Set(["macos"]);

test("`check`, the one job `main` requires, needs every other but those left out on purpose", () => {
  const others = Object.keys(jobs).filter((name) => name !== "check");
  expect(others).toContain("macos");
  expect(jobs.check?.needs?.toSorted()).toEqual(
    others.filter((name) => !NOT_REQUIRED.has(name)).toSorted(),
  );
  // Skipped, it would count as passed.
  expect(jobs.check?.if).toBe("always()");
});

const verdict = jobs.check?.steps.at(-1)?.run ?? "";
test.skipIf(Bun.which("jq") === null).each([
  ["success", "success", 0],
  ["success", "failure", 1],
  ["success", "cancelled", 1],
  ["skipped", "success", 1],
])("with jobs that ended in %s and %s, it exits with %i", (one, other, code) => {
  const RESULTS = JSON.stringify({ one: { result: one }, other: { result: other } });
  const { exitCode } = Bun.spawnSync(["bash", "-e", "-c", verdict], {
    env: { ...process.env, RESULTS },
  });
  expect(exitCode).toBe(code);
});

/** What a step of `job` does for `run`, one of its matrix, in order. */
function stepsOf(job: Job, run: string): string[] {
  const applies = ({ if: condition }: Step) => {
    const [, is, value] = /^matrix\.run (==|!=) '(.+)'$/.exec(condition ?? "") ?? [];
    return is === undefined || (run === value) === (is === "==");
  };
  return job.steps
    .filter(applies)
    .map((step) => step.uses ?? step.run!.replace("${{ matrix.run }}", run));
}

test("what runs Electron has it downloaded by a step of its own before", () => {
  const runs = [jobs.browser!, jobs.macos!].flatMap((job) =>
    job.strategy!.matrix.run.map((run) => ({ run, steps: stepsOf(job, run) })),
  );
  const downloading = runs.filter(({ run, steps }) => {
    const download = steps.indexOf("./.github/actions/electron");
    return download !== -1 && download < steps.indexOf(`bun run ${run}`);
  });
  expect(downloading.map(({ run }) => run)).toEqual([
    "smoke --shard=editing",
    "smoke --shard=rest",
    "smoke:serve",
    "parity",
    "smoke",
  ]);
});
