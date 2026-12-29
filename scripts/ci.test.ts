import { expect, test } from "bun:test";
import { join } from "node:path";

type Job = { if?: string; needs?: string[]; steps: { run?: string; env?: object }[] };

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

type Workflow = { on: object; permissions: object; jobs: Record<string, { permissions?: object }> };
test("what looks at a published release only reads, and is no check of a pull request", async () => {
  const path = join(import.meta.dir, "../.github/workflows/verify-release.yml");
  const text = await Bun.file(path).text();
  const { on, permissions, jobs: all } = Bun.YAML.parse(text) as Workflow;
  expect(Object.keys(on).toSorted()).toEqual(["workflow_dispatch", "workflow_run"]);
  expect(permissions).toEqual({});
  for (const job of Object.values(all)) expect(job.permissions).toEqual({ contents: "read" });
  // Its token is given to no step: what is public must be so with none.
  expect(text).not.toMatch(/secrets\.|github\.token|GH_TOKEN|GITHUB_TOKEN/);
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
