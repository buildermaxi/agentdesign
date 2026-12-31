import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MAIN_GROUPS, OTHER_RUNS, planOf, reproduce, runsOf, SHARDS } from "./smoke-plan.ts";

/** Every group of every run of `args`, as `<run> <group>`. */
const parts = (...args: string[]) =>
  runsOf(planOf(args)).flatMap(({ run, groups }) => groups.map((group) => `${run} ${group}`));

describe("what the command line asks for", () => {
  test("is everything when it names nothing", () => {
    expect(planOf(["--no-build"])).toEqual({
      main: [...MAIN_GROUPS],
      others: ["offline", "port-taken", "other-version", "joined", "remote"],
    });
  });

  test("may be some groups, or some of the other runs, alone", () => {
    expect(parts("--only=tools,images")).toEqual(["main tools", "main images", "main close"]);
    expect(parts("--only=remote", "--port=1")).toEqual([
      "remote-first remote-first",
      "remote-again remote-again",
      "remote-last remote-last",
      "remote-added remote-added",
    ]);
    expect(parts("--only=css", "--only=joined")).toEqual([
      "main css",
      "main close",
      "joined joined",
    ]);
  });

  test("brings the groups that fill the font cache with the run that starts on it", () => {
    expect(parts("--only=offline")).toEqual([
      "main properties",
      "main fonts",
      "main close",
      "offline offline",
    ]);
  });

  test.each([
    "--only=editr",
    "--only=",
    "--shard=third",
    "--shard=rest --only=css",
    "--shard=rest --shard=editing",
    "--ony=css",
    "css",
  ])("is refused when it is not known: %s", (line) => {
    const args = line.split(" ");
    expect(() => planOf(args)).toThrow();
  });

  test("is told again for a failure", () => {
    expect(reproduce("main", "css")).toBe("bun run smoke --only=css");
    expect(reproduce("remote-again", "remote-again")).toBe("bun run smoke --only=remote");
    expect(reproduce("other-version", "port-taken")).toBe("bun run smoke --only=other-version");
    for (const { run, groups } of runsOf(planOf([]))) {
      for (const group of groups) {
        const args = reproduce(run, group).split(" ").slice(3);
        expect(parts(...args)).toContain(`${run} ${group}`);
      }
    }
  });
});

describe("the shards", () => {
  const all = SHARDS.map((shard) => parts(`--shard=${shard}`));

  test("have each group once between them, but for the one that closes the app", () => {
    expect(
      all
        .flat()
        .filter((part) => part !== "main close")
        .toSorted(),
    ).toEqual(
      parts()
        .filter((part) => part !== "main close")
        .toSorted(),
    );
    for (const shard of all) {
      const inMain = shard.filter((part) => part.startsWith("main "));
      if (inMain.length > 0) expect(inMain).toContain("main close");
    }
  });

  test("keep together the runs that depend on one another", () => {
    const together = [
      ["main properties", "main fonts", "offline offline"],
      OTHER_RUNS.remote.map(({ run, group }) => `${run} ${group}`),
    ];
    for (const parted of together) {
      expect(all.some((shard) => parted.every((part) => shard.includes(part)))).toBe(true);
    }
  });

  test("are each a job of CI that `check` needs, and macOS runs it all", async () => {
    type Matrix = { strategy: { matrix: { run: string[] } }; needs?: string[] };
    const file = Bun.file(join(import.meta.dir, "../.github/workflows/ci.yml"));
    const { jobs } = Bun.YAML.parse(await file.text()) as { jobs: Record<string, Matrix> };
    const smokes = (job: string) =>
      jobs[job]!.strategy.matrix.run.filter((run) => /^smoke(?!:)/.test(run));
    expect(smokes("browser")).toEqual(SHARDS.map((shard) => `smoke --shard=${shard}`));
    expect(jobs.check!.needs).toContain("browser");
    expect(smokes("macos")).toEqual(["smoke"]);
  });
});
