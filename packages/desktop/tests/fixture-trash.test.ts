import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trashOf } from "./fixture/trash.ts";

let base: string;
let run: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "opendesign-trash-")));
  run = join(base, "run");
  await mkdir(join(run, "designs"), { recursive: true });
  await mkdir(join(run, "trash"));
});
afterEach(() => rm(base, { recursive: true, force: true }));

// The folder of a run is deleted at its end: what is not its own would be lost with it (#71 review).
test("a design from elsewhere is refused, and stays where it is", async () => {
  const theirs = join(base, "theirs.opendesign");
  await writeFile(theirs, "their design");
  await symlink(base, join(run, "designs/out"));
  await mkdir(join(base, "run-2"));
  const beside = join(base, "run-2/a.opendesign");
  await writeFile(beside, "another run's");
  for (const path of [theirs, beside, join(run, "designs/out/theirs.opendesign")]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    expect(await trashOf(run)(path).then(() => "moved", String)).toContain("stays where it is");
  }
  expect([existsSync(theirs), existsSync(beside)]).toEqual([true, true]);
  expect(await readdir(join(run, "trash"))).toEqual([]);
});

test("one of the run goes to its trash", async () => {
  const own = join(run, "designs/a.opendesign");
  await writeFile(own, "a design");
  await trashOf(run)(own);
  expect(existsSync(own)).toBe(false);
  expect(await readdir(join(run, "trash"))).toHaveLength(1);
});
