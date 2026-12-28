import { expect, test } from "bun:test";

// Another package reaches `core` only through its entry points (`src/index.ts`, `src/testing.ts`), so a global `.d.ts` that nothing imports is
// missing there even though `core`'s own typecheck (`include: ["src"]`) sees it.
test("core typechecks when reached only through its entry points", () => {
  const project = `${import.meta.dir}/fixtures/entry-only/tsconfig.json`;
  const result = Bun.spawnSync([process.execPath, "x", "tsc", "--noEmit", "-p", project]);
  expect(result.stdout.toString() + result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
