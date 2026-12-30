import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_GROUPS } from "./smoke-plan.ts";
import {
  conclude,
  failuresOf,
  readRunReport,
  redact,
  type Run,
  type RunReport,
  whyNotOffline,
} from "./smoke-report.ts";

/** The report of a main run where each of `wanted` ran a check that passed. */
function report(
  wanted: readonly string[] = MAIN_GROUPS,
  change: Partial<RunReport> = {},
): RunReport {
  return {
    phase: "ended",
    groups: MAIN_GROUPS.map((name) => ({ name, wanted: wanted.includes(name) })),
    current: null,
    checks: wanted.map((group) => ({ group, check: `${group} works` })),
    versions: { electron: "1.0.0" },
    ...change,
  };
}
const main = (change: Partial<Run> = {}): Run => ({
  run: "main",
  groups: MAIN_GROUPS,
  exitCode: 0,
  report: report(),
  seconds: 1,
  ...change,
});
/** The report of one where `gestures` is called no more. */
const without = (wanted: readonly string[]) => {
  const { groups } = report(wanted);
  return report(wanted, { groups: groups.filter(({ name }) => name !== "gestures") });
};
const problems = (...runs: Run[]) =>
  failuresOf(runs).map(({ scenario, phase, problem }) => `${scenario} (${phase}): ${problem}`);

describe("the runs of Electron", () => {
  test("pass when each group asked for ran, some groups alone included", () => {
    expect(problems(main())).toEqual([]);
    const groups = ["css", "close"];
    expect(problems(main({ groups, report: report(groups) }))).toEqual([]);
  });

  test("fail when a group no longer runs, even in a run of others", () => {
    const left = MAIN_GROUPS.filter((name) => name !== "gestures");
    expect(problems(main({ report: without(left) }))).toEqual([
      "main › gestures (completeness): This group did not run.",
    ]);
    const groups = ["css", "close"];
    expect(problems(main({ groups, report: without(groups) }))).toEqual([
      "main › gestures (completeness): `packages/desktop/tests/smoke/main.ts` no longer has this group.",
    ]);
  });

  test("fail when a group is not in the plan, ran twice, was left out or checked nothing", () => {
    const { groups, checks } = report();
    const added = [...groups, { name: "new", wanted: false }];
    expect(problems(main({ report: report(MAIN_GROUPS, { groups: added }) }))).toEqual([
      "main › new (completeness): This group is not in `scripts/smoke-plan.ts`.",
    ]);
    const twice = [...groups, { name: "css", wanted: true }];
    expect(problems(main({ report: report(MAIN_GROUPS, { groups: twice }) }))).toEqual([
      "main › css (completeness): This group ran twice.",
    ]);
    const skipped = report(MAIN_GROUPS.filter((name) => name !== "css"));
    expect(problems(main({ report: skipped }))).toEqual([
      "main › css (completeness): This group did not run.",
    ]);
    const empty = report(MAIN_GROUPS, { checks: checks.filter(({ group }) => group !== "css") });
    expect(problems(main({ report: empty }))).toEqual([
      "main › css (completeness): This group ran no check.",
    ]);
  });

  test("fail with no report, when one before failed, and when what is around them did", () => {
    expect(
      problems(
        main({ report: null }),
        main({ run: "remote-first", exitCode: null, report: null, error: "No server." }),
        main({ run: "remote-again", exitCode: null, report: null }),
        main({ exitCode: 3 }),
      ),
    ).toEqual([
      "main (report): It left no report, and exited 0.",
      "remote-first (setup): No server.",
      "remote-again (setup): It did not run: one before it failed.",
      "main (exit): Every check passed, and it exited 3.",
    ]);
  });

  test("start none on the font cache of a main run that did not fill it", () => {
    const checks = [{ group: "css", check: "a wide page", error: "No." }];
    expect(whyNotOffline([main()])).toBeUndefined();
    // It went to its end all the same.
    expect(
      whyNotOffline([main({ exitCode: 1, report: report(MAIN_GROUPS, { checks }) })]),
    ).toBeUndefined();
    const why =
      "It did not run: the main run, whose font cache it starts on, did not reach its end.";
    for (const change of [
      { exitCode: null, report: null },
      { exitCode: 139, report: null },
      { exitCode: 139, report: report(MAIN_GROUPS, { phase: "checks" }) },
    ] satisfies Partial<Run>[]) {
      expect(whyNotOffline([main(change)])).toBe(why);
    }
    const stopped = main({ exitCode: null, report: null, error: "No xvfb-run." });
    const offline = { run: "offline", groups: ["offline"], exitCode: null, report: null };
    expect(problems(stopped, { ...offline, seconds: 0, error: why })).toEqual([
      "main (setup): No xvfb-run.",
      `offline (setup): ${why}`,
    ]);
  });

  test("name the check a crash stopped, and not the groups after it", () => {
    const change: Partial<RunReport> = {
      phase: "checks",
      current: { group: "css", check: "a wide page" },
      checks: [],
    };
    expect(problems(main({ exitCode: 139, report: report(MAIN_GROUPS, change) }))).toEqual([
      "main › css › a wide page (checks): It exited 139 before its end.",
    ]);
    const thrown: Partial<RunReport> = { phase: "starting", groups: [], checks: [], thrown: "No." };
    expect(problems(main({ exitCode: 1, report: report([], thrown) }))).toEqual([
      "main (starting): No.",
    ]);
  });

  test("tell a failed check with where the window was and what to type", () => {
    const front = { visible: true, focused: false, focusRefused: false };
    const processes = ["GPU (12), in 10.0 s: 0.0 s of CPU"];
    const checks = [
      { group: "css", check: "a wide page", error: "Error: 1 is not 2", front, processes },
    ];
    const groups = ["css", "close"];
    const failed = report(groups, { checks: [...checks, { group: "close", check: "closes" }] });
    expect(failuresOf([main({ groups, exitCode: 1, report: failed })])).toEqual([
      {
        scenario: "main › css › a wide page",
        phase: "check",
        problem: "Error: 1 is not 2",
        front,
        processes,
        reproduce: "bun run smoke --only=css",
      },
    ]);
  });
});

test("what a report has no business telling is left out of it", () => {
  // Made up, all of it.
  for (const [text, expected] of [
    [`at ${join(import.meta.dir, "smoke.ts")}:1:2`, "at ./scripts/smoke.ts:1:2"],
    [`${tmpdir()}/a/b and ${homedir()}/designs/a`, "<tmp>/a/b and ~/designs/a"],
    ['"authorization": "Bearer made-up-1"', '"authorization": "Bearer <redacted>"'],
    ["Authorization: Bearer made-up-1", "Authorization: Bearer <redacted>"],
    ["https://a.test/p?token=made-up&x=1", "https://a.test/p?token=<redacted>&x=1"],
    ["https://a.test/p?code=123-456", "https://a.test/p?code=<redacted>"],
    ['"cf-access-client-secret": "made-up"', '"cf-access-client-secret": "<redacted>"'],
    ["cookie: CF_Authorization=let-in", "cookie: <redacted>"],
    ["Set-Cookie: theme=a; sid=made-up-1\nnext: b", "Set-Cookie: <redacted>\nnext: b"],
    ['"cookie": "theme=a; sid=made-up-1", "b": 1', '"cookie": "<redacted>", "b": 1'],
    [String.raw`{\"token\":\"made-up\",\"b\":1}`, String.raw`{\"token\":\"<redacted>\",\"b\":1}`],
    [
      String.raw`{\"authorization\":\"Bearer made-up\"}`,
      String.raw`{\"authorization\":\"Bearer <redacted>\"}`,
    ],
    ["https://a.test/projects/1#code=K7QM-2F9X-WT3B", "https://a.test/projects/1#code=<redacted>"],
    ["the code K7QM-2F9X-WT3B, on a node-with-font", "the code <redacted>, on a node-with-font"],
    ["made.up@example.test wrote", "<redacted> wrote"],
    [`key ${"a1".repeat(20)}.`, "key <redacted>."],
    ["Expected: 12\nReceived: 13", "Expected: 12\nReceived: 13"],
    ["the exit code: 1", "the exit code: 1"],
  ] as const) {
    expect(redact(text)).toBe(expected);
  }
});

describe("the end of a smoke test", () => {
  let folder: string;
  let path: string;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "opendesign-report-"));
    path = join(folder, "out/smoke/smoke.json");
  });
  afterAll(() => rm(folder, { recursive: true }));

  test("leaves a small report of a failure, and none once all passes", async () => {
    const said: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((text: string) => void said.push(text));
    const problem = `Error: not equal ${homedir()}/a\n${"a long document ".repeat(10_000)}`;
    const failure = { scenario: "main › css › a", phase: "check", problem, reproduce: "again" };
    try {
      const failures = Array.from({ length: 50 }, () => failure);
      expect(await conclude(failures, { path, tools: { electron: "1.0.0" } })).toBe(1);
    } finally {
      spy.mockRestore();
    }
    const written = Bun.file(path);
    expect(written.size).toBeLessThan(100_000);
    const { first, others, ...rest } = await written.json();
    expect(first).toMatchObject({ scenario: "main › css › a", phase: "check", reproduce: "again" });
    expect(first.problem).toStartWith("Error: not equal ~/a\n");
    expect(others).toHaveLength(19);
    expect(rest).toMatchObject({
      failures: 50,
      revision: { commit: expect.stringMatching(/^[0-9a-f]{40}$/) },
      versions: { bun: Bun.version, electron: "1.0.0", system: expect.any(String) },
    });
    expect(said.join("\n")).toContain("First failure, of 50: main › css › a\n  phase: check\n");

    expect(await conclude([], { path })).toBe(0);
    expect(await Bun.file(path).exists()).toBe(false);
  }, 60_000);

  test("reads no report from a file that is absent or cut", async () => {
    expect(await readRunReport(join(folder, "none.json"))).toBeNull();
    await Bun.write(join(folder, "cut.json"), '{"phase": "che');
    expect(await readRunReport(join(folder, "cut.json"))).toBeNull();
  });
});
