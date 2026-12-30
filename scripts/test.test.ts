import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesNotRun, OF_BUN_TEST, runTests, testFiles } from "./test.ts";

const suite = (file: string) => `<testsuite name="${file}" file="${file}" tests="1"></testsuite>`;
const report = (...files: string[]) => `<testsuites>${files.map(suite).join("")}</testsuites>`;

describe("the test files a report leaves out", () => {
  test("are none when each one ran", () => {
    expect(filesNotRun(["a.test.ts", "b/c.test.tsx"], report("b/c.test.tsx", "a.test.ts"))).toEqual(
      [],
    );
  });

  test("are named, in order", () => {
    expect(filesNotRun(["a.test.ts", "b.test.ts", "c.test.ts"], report("b.test.ts"))).toEqual([
      "a.test.ts",
      "c.test.ts",
    ]);
  });

  test("are all of them when the report is empty", () => {
    expect(filesNotRun(["a.test.ts"], "")).toEqual(["a.test.ts"]);
  });

  test("are told apart from a file whose path only ends the same", () => {
    expect(filesNotRun(["a.test.ts"], report("other/a.test.ts"))).toEqual(["a.test.ts"]);
  });

  test("are found by a path XML escapes", () => {
    expect(filesNotRun(["a&b.test.ts"], report("a&amp;b.test.ts"))).toEqual([]);
  });
});

const dies = `import { test } from "bun:test";
test("dies", async () => { process.kill(process.pid, "SIGKILL"); await Bun.sleep(10_000); });`;

describe("a run", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "opendesign-run-"));
    const passes = 'import { test } from "bun:test"; test("passes", () => {});';
    await Bun.write(join(root, "one.test.ts"), passes);
    await Bun.write(join(root, "in/two.test.ts"), passes);
    await Bun.write(join(root, ".hidden.test.ts"), passes);
    await Bun.write(join(root, "node_modules/x/x.test.ts"), passes);
    await Bun.write(join(root, ".folder/x.test.ts"), passes);
  });
  afterAll(() => rm(root, { recursive: true }));

  test("lists the files bun runs, and none of a dependency or a hidden folder", () => {
    expect(testFiles(root)).toEqual([".hidden.test.ts", "in/two.test.ts", "one.test.ts"]);
  });

  test("passes when every file ran", async () => {
    expect(await runTests({ root, quiet: true })).toEqual({
      exitCode: 0,
      notRun: [],
      ended: [],
      killed: [],
    });
  }, 60_000);

  test("fails, and names the file, when bun left one out and still passed", async () => {
    // What bun once did by itself (#10): here it is asked for one of the files.
    expect(await runTests({ root, quiet: true, only: ["one.test.ts"] })).toEqual({
      exitCode: 1,
      notRun: [".hidden.test.ts", "in/two.test.ts"],
      ended: [],
      killed: [],
    });
  }, 60_000);

  test("fails as bun did when a test fails", async () => {
    const failing = join(root, "fails.test.ts");
    await Bun.write(failing, 'import { test } from "bun:test"; test("fails", () => { throw 1; });');
    const { exitCode } = await runTests({ root, quiet: true });
    await rm(failing);
    expect(exitCode).not.toBe(0);
  }, 60_000);

  // Bun fails the next test for what the one it ended left undone: the cause has to be named (#92).
  test("names the test Bun ended at its limit, and not the one that failed for it", async () => {
    const ending = join(root, "ends.test.ts");
    await Bun.write(
      ending,
      `import { describe, test } from "bun:test";
const { promise, reject } = Promise.withResolvers();
describe("a <group>", () => {
  test("waits & is ended", () => promise, 50);
  test("gives up by itself", () => { throw new DOMException("The operation timed out.", "TimeoutError"); });
  test("comes after", async () => { reject(new Error("late")); await Bun.sleep(50); });
});`,
    );
    const { exitCode, ended } = await runTests({ root, quiet: true });
    await rm(ending);
    expect(exitCode).not.toBe(0);
    expect(ended).toEqual(["ends.test.ts › a <group> › waits & is ended"]);
  }, 60_000);

  // What a machine out of memory does to it (#130).
  test("fails, and names the file, when the system killed the process that ran it", async () => {
    const dying = join(root, "dies.test.ts");
    await Bun.write(dying, dies);
    const { exitCode, killed } = await runTests({ root, quiet: true });
    await rm(dying);
    expect(exitCode).not.toBe(0);
    expect(killed).toEqual(["dies.test.ts"]);
  }, 60_000);

  test("fails, and says so, when the system killed the whole of bun test", async () => {
    const alone = await mkdtemp(join(tmpdir(), "opendesign-run-"));
    // One file has no process of its own.
    await Bun.write(join(alone, "dies.test.ts"), dies);
    const { exitCode, killed, notRun } = await runTests({ root: alone, quiet: true });
    await rm(alone, { recursive: true });
    expect(exitCode).not.toBe(0);
    expect(killed).toEqual([OF_BUN_TEST]);
    expect(notRun).toEqual(["dies.test.ts"]);
  }, 60_000);

  test("tells a crash of another kind from it", async () => {
    const crashing = join(root, "crashes.test.ts");
    await Bun.write(crashing, dies.replace("SIGKILL", "SIGTERM"));
    const { exitCode, killed } = await runTests({ root, quiet: true });
    await rm(crashing);
    expect(exitCode).not.toBe(0);
    expect(killed).toEqual([]);
  }, 60_000);

  test("loses nothing of what it prints when its reader is slow", async () => {
    const alone = await mkdtemp(join(tmpdir(), "opendesign-run-"));
    await Bun.write(join(alone, "scripts/test.ts"), Bun.file(join(import.meta.dir, "test.ts")));
    await Bun.write(
      join(alone, "says.test.ts"),
      `import { test } from "bun:test";
test("says much", () => { console.error("line\\n".repeat(200_000) + "the last"); throw 1; });`,
    );
    // `sh` between the two: a pipe of `Bun.spawn` is read at once, however late one asks for what it has.
    const slow = `{ "$0" scripts/test.ts 2>&1 >/dev/null; echo "exit $?"; } | { sleep 1; cat; }`;
    const child = Bun.spawn(["sh", "-c", slow, process.execPath], { cwd: alone });
    const said = await new Response(child.stdout).text();
    await rm(alone, { recursive: true });
    expect(said.split("\n").filter((line) => line === "line")).toHaveLength(200_000);
    expect(said).toContain("1 fail");
    expect(said).toEndWith("exit 1\n");
  }, 60_000);
});
