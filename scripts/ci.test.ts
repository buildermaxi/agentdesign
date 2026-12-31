import { expect, test } from "bun:test";
import { join } from "node:path";

type Step = { if?: string; uses?: string; run?: string; env?: object; with?: object };
type Job = {
  if?: string;
  needs?: string[];
  strategy?: { matrix: { run?: string[]; include?: { name: string; run: string }[] } };
  steps: Step[];
};

const file = Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml"));
const { jobs } = Bun.YAML.parse(await file.text()) as { jobs: Record<string, Job> };

/** Jobs `main` does not require, for the reason the workflow gives. */
const NOT_REQUIRED = new Set(["macos", "report"]);

test("`check`, the one job `main` requires, needs every other but those left out on purpose", () => {
  const others = Object.keys(jobs).filter((name) => name !== "check");
  expect(others).toContain("macos");
  expect(jobs.check?.needs?.toSorted()).toEqual(
    others.filter((name) => !NOT_REQUIRED.has(name)).toSorted(),
  );
  // Skipped, it would count as passed.
  expect(jobs.check?.if).toBe("always()");
});

test("what `bun run check` does is done by the jobs of `test`, one beside the other", async () => {
  const { scripts } = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as {
    scripts: Record<string, string>;
  };
  const runs = jobs.test?.strategy?.matrix.include?.map(({ run }) => run);
  expect(runs?.toSorted()).toEqual(scripts.check?.split(" && ").toSorted());
  expect(jobs.test?.steps.at(-1)?.run).toBe("${{ matrix.run }}");
});

type Workflow = {
  on: object;
  permissions: object;
  jobs: Record<string, { permissions?: object; uses?: string; steps?: Step[] }>;
};
const workflow = async (name: string) => {
  const text = await Bun.file(join(import.meta.dir, "../.github/workflows", name)).text();
  return { text, ...(Bun.YAML.parse(text) as Workflow) };
};

test("what looks at a published release only reads, and is no check of a pull request", async () => {
  const { text, on, permissions, jobs: all } = await workflow("verify-release.yml");
  expect(Object.keys(on).toSorted()).toEqual(["workflow_call", "workflow_dispatch"]);
  expect(permissions).toEqual({});
  for (const job of Object.values(all)) expect(job.permissions).toEqual({ contents: "read" });
  // Its token is given to no step: what is public must be so with none.
  expect(text).not.toMatch(/secrets\.|github\.token|GH_TOKEN|GITHUB_TOKEN/);
});

test("a release starts after CI on `main`, and what builds it cannot publish", async () => {
  const { text, on, permissions, jobs: all } = await workflow("release.yml");
  expect(on).toMatchObject({ workflow_run: { workflows: ["CI"], branches: ["main"] } });
  expect(Object.keys(on)).toEqual(["workflow_run", "workflow_dispatch"]);
  expect(permissions).toEqual({});
  const writes = Object.entries(all).filter(([, job]) =>
    Object.values(job.permissions ?? { all: "write" }).includes("write"),
  );
  expect(writes.map(([name]) => name)).toEqual(["publish", "next"]);
  expect(all.publish!.permissions).toEqual({ contents: "write" });
  expect(all.publish).toMatchObject({ needs: ["find", "build", "dmg"] });
  for (const name of ["build", "dmg"]) {
    expect(all[name]!.permissions).toEqual({ contents: "read" });
    // Neither what it runs nor what it makes comes from a cache another run may write to.
    expect(all[name]!.steps!.flatMap(({ uses }) => uses ?? []).join()).not.toMatch(
      /cache@|\.github/,
    );
  }
  // Nothing of a dependency runs where the token may write.
  expect(all.publish!.steps!.map(({ run }) => run).join()).not.toMatch(/install|bun run release/);
  // It is public with the last one: a step that failed after it would leave it with no check (`verify`).
  expect(all.publish!.steps!.slice(-3).map(({ run, uses }) => run ?? uses)).toEqual([
    expect.stringMatching(/ --sums$/),
    expect.stringContaining("actions/upload-artifact@"),
    expect.stringMatching(/ --publish$/),
  ]);
  expect(text).not.toContain("secrets.");
});

test("what may write to the repository uses actions of a known commit, and installs nothing", async () => {
  const update = await workflow("release-pr.yml");
  expect(Object.keys(update.on)).not.toContain("pull_request_target");
  expect(update.text).not.toContain("bun install");
  const all = [update, await workflow("release.yml"), await workflow("verify-release.yml")];
  const steps = all.flatMap((each) => Object.values(each.jobs).flatMap((job) => job.steps ?? []));
  const used = steps.flatMap(({ uses }) => uses ?? []);
  expect(used.length).toBeGreaterThan(8);
  expect(used.filter((each) => !/@[0-9a-f]{40}$/.test(each))).toEqual([]);
  // A build may write to the cache of `main`: no program that may publish comes from there.
  const buns = [update, all[1]!]
    .flatMap((each) => Object.values(each.jobs).flatMap((job) => job.steps ?? []))
    .filter(({ uses }) => uses?.startsWith("oven-sh/setup-bun@"));
  expect(buns.length).toBeGreaterThan(3);
  for (const bun of buns) expect(bun.with).toMatchObject({ "no-cache": true });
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
    job.strategy!.matrix.run!.map((run) => ({ run, steps: stepsOf(job, run) })),
  );
  const downloading = runs.filter(({ run, steps }) => {
    const download = steps.indexOf("./.github/actions/electron");
    return download !== -1 && download < steps.indexOf(`bun run ${run}`);
  });
  expect(downloading.map(({ run }) => run)).toEqual([
    "smoke --shard=editing",
    "smoke --shard=servers",
    "smoke --shard=rest",
    "smoke:serve --shard=server",
    "smoke:serve --shard=page",
    "smoke:serve --shard=agents",
    "parity",
    "smoke",
  ]);
});
