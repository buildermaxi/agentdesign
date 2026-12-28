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
