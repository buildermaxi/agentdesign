import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chosenBy, ENTRIES, runServe, SERVE_SHARDS } from "./smoke-serve.ts";
import { conclude } from "./smoke-report.ts";

const PASSES = 'import { test } from "bun:test";\ntest("passes", () => {});\n';

/**
 * What `unregistered` tells of the repository, asked in a process of its own while this one waits. Bun
 * ends the processes of a test that passes its limit: the thousands of questions still queued for
 * TypeScript's then failed one by one, each in the test that ran by then (#92).
 */
function unregisteredHere(): unknown {
  const asked = `import { unregistered } from ${JSON.stringify(join(import.meta.dir, "smoke-serve.ts"))};
    console.log(JSON.stringify(await unregistered(${JSON.stringify(join(import.meta.dir, ".."))})));`;
  const { pid, exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, "-e", asked], {
    stderr: "pipe",
    // A group of its own, to end TypeScript's process with it: left alone, that one stays.
    detached: true,
  });
  if (exitCode === 0) return JSON.parse(stdout.toString());
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Nothing of it is left.
  }
  throw new Error(`The search for tests did not end by itself (${exitCode}). ${stderr.toString()}`);
}

test("every file of the repository with tests is run by `bun run test` or `bun run smoke:serve`", () => {
  expect(unregisteredHere()).toEqual({ missing: [], gone: [] });
}, 60_000);

describe("the command line", () => {
  const entries = ["packages/server/tests/smoke/serve.ts", "packages/mcp/evals/smoke.ts"];

  test("may name files, by the end of their path, and a test", () => {
    expect(chosenBy([], entries)).toEqual({ files: [], name: undefined });
    expect(chosenBy(["./packages/mcp/evals/smoke.ts", "serve.ts", "-t", "a b"], entries)).toEqual({
      files: ["packages/mcp/evals/smoke.ts", "packages/server/tests/smoke/serve.ts"],
      name: "a b",
    });
  });

  test("is refused when it names no file there is", () => {
    expect(() => chosenBy(["serv.ts"], entries)).toThrow("serv.ts is no file");
    expect(() => chosenBy(["-t"], entries)).toThrow("-t takes the name of a test");
  });
});

describe("the shards", () => {
  test("run every file between them, each once", () => {
    const run = SERVE_SHARDS.flatMap((shard) => chosenBy([`--shard=${shard}`]).files);
    expect(run.toSorted()).toEqual(ENTRIES.toSorted());
    expect(new Set(run).size).toBe(run.length);
  });

  test("are each a job of CI that `check` needs, and refused with anything beside them", async () => {
    type Job = { strategy?: { matrix: { run: string[] } }; needs?: string[] };
    const file = Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml"));
    const { jobs } = Bun.YAML.parse(await file.text()) as { jobs: Record<string, Job> };
    expect(
      jobs.browser!.strategy!.matrix.run.filter((run) => run.startsWith("smoke:serve")),
    ).toEqual(SERVE_SHARDS.map((shard) => `smoke:serve --shard=${shard}`));
    expect(jobs.check!.needs).toContain("browser");
    for (const args of [
      ["--shard=pages"],
      ["--shard=page", "-t", "a"],
      ["serve.ts", "--shard=page"],
    ]) {
      expect(() => chosenBy(args)).toThrow("Give one shard");
    }
  });
});

describe("a run", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "opendesign-serve-run-"));
  });
  beforeEach(async () => {
    await rm(join(root, "smoke"), { recursive: true, force: true });
    await Bun.write(join(root, "smoke/one.ts"), PASSES);
    await Bun.write(join(root, "smoke/two.ts"), PASSES);
  });
  afterAll(() => rm(root, { recursive: true }));

  const entries = ["smoke/one.ts", "smoke/two.ts"];
  /** What is wrong with a run whose `smoke/two.ts` is `two`. */
  const failures = async (two: string, options: { files?: string[]; name?: string } = {}) => {
    await Bun.write(join(root, "smoke/two.ts"), two);
    return runServe({ root, entries, quiet: true, ...options });
  };
  const said = async (...args: Parameters<typeof failures>) =>
    (await failures(...args)).map(({ scenario, phase }) => `${scenario} (${phase})`);

  test("passes when every file ran, or those asked for", async () => {
    expect(await said(PASSES)).toEqual([]);
    expect(await said('throw new Error("broken");', { files: ["smoke/one.ts"] })).toEqual([
      // Seen all the same: it no longer has tests.
      "smoke/two.ts (completeness)",
    ]);
    const two = `${PASSES}test("other", () => { throw 1; });`;
    expect(await said(two, { name: "passes" })).toEqual([]);
  }, 60_000);

  test("fails when a file with tests is written nowhere", async () => {
    await Bun.write(join(root, "smoke/code.ts"), PASSES);
    // A name `bun test` finds, and a helper that registers no test, are not concerned.
    await Bun.write(join(root, "smoke/b.test.ts"), PASSES);
    await Bun.write(join(root, "smoke/c.ts"), 'import { expect } from "bun:test"; expect(1);');
    expect(await failures(PASSES)).toEqual([
      {
        scenario: "smoke/code.ts",
        phase: "completeness",
        problem: expect.stringContaining("Its tests run nowhere"),
        reproduce: "bun run smoke:serve",
      },
    ]);
  }, 60_000);

  test("fails when a file nobody wrote down takes `test` from `import()`", async () => {
    await Bun.write(
      join(root, "smoke/code.ts"),
      'const { test } = await import("bun:test"); test("fails", () => { throw 1; });',
    );
    expect(await said(PASSES)).toEqual(["smoke/code.ts (completeness)"]);
  }, 60_000);

  test.each([
    ["has no test", 'import { test } from "bun:test"; void test;', "smoke/two.ts (completeness)"],
    [
      "skips one",
      `${PASSES}test.skipIf(true)("later", () => {});`,
      "smoke/two.ts › later (completeness)",
    ],
    [
      "fails in a hook",
      `${PASSES}import { beforeAll } from "bun:test"; beforeAll(() => { throw 1; });`,
      "smoke/two.ts › (unnamed) (hook)",
    ],
  ])(
    "fails when a file %s",
    async (_what, two, expected) => {
      expect(await said(two)).toEqual([expected]);
    },
    60_000,
  );

  test("fails when a file does not load, and says to run all of it again", async () => {
    const [failure, ...others] = await failures(`${PASSES}throw new Error("broken");`);
    expect(others).toEqual([]);
    // Bun 1.5 reports the error; before, the file is absent from the report.
    expect(failure?.scenario).toStartWith("smoke/two.ts");
    expect(["load", "completeness"]).toContain(failure!.phase);
    expect(failure?.reproduce).toBe("bun run smoke:serve smoke/two.ts");
  }, 60_000);

  test("fails when a test ends the process, which Bun passes with no report", async () => {
    const two = 'import { test } from "bun:test"; test("ends", () => process.exit(0));';
    expect(await said(two)).toEqual(["smoke/one.ts (completeness)", "smoke/two.ts (completeness)"]);
  }, 60_000);

  test("fails when no test has the name asked for", async () => {
    expect(await said(PASSES, { name: "nothing" })).toEqual([
      "smoke/one.ts, smoke/two.ts (completeness)",
    ]);
  }, 60_000);

  // A failure forced from end to end, with secrets made up.
  test("that fails leaves a small report with the assertion and what to type, and no secret", async () => {
    const two = `import { describe, expect, test } from "bun:test";
describe("a server > here", () => {
  test("gives 'one' (1 & 2)", () => {
    expect({ authorization: "Bearer made-up-0123456789", home: "${homedir()}/designs" }).toEqual({});
  });
});
`;
    const path = join(root, "out/smoke/smoke-serve.json");
    const found = await failures(two);
    // Not in the output of the tests, where it would pass for theirs.
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await conclude(found, { path })).toBe(1);
    } finally {
      spy.mockRestore();
    }
    const text = await Bun.file(path).text();
    expect(text.length).toBeLessThan(5_000);
    expect(text).not.toContain("made-up-0123456789");
    expect(text).not.toContain(homedir());
    const { first, failures: count } = JSON.parse(text);
    expect(count).toBe(1);
    expect(first).toEqual({
      scenario: "smoke/two.ts › a server > here › gives 'one' (1 & 2)",
      phase: "test",
      problem: expect.stringContaining('"authorization": "Bearer <redacted>"'),
      reproduce: String.raw`bun run smoke:serve smoke/two.ts -t 'gives '\''one'\'' \(1 & 2\)'`,
    });
    expect(first.problem).toContain("expect(received).toEqual(expected)");
  }, 60_000);
});
