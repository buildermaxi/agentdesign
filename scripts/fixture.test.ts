import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureEnv, readFixtureArgs, replayPassed } from "./fixture.ts";

describe("bun run dev:fixture", () => {
  const plain = { file: null, replay: false, pause: false, remote: false, keep: false };

  test("reads what it is asked, a file being the caller's", () => {
    expect(readFixtureArgs([], "/x")).toEqual(plain);
    expect(readFixtureArgs(["--", "--remote", "--keep"], "/x")).toEqual({
      ...plain,
      remote: true,
      keep: true,
    });
    // A pause is one of a replay.
    expect(readFixtureArgs(["--pause"], "/x")).toEqual({ ...plain, replay: true, pause: true });
    const { file } = { file: join(import.meta.dir, "fixture.ts") };
    expect(readFixtureArgs(["fixture.ts"], import.meta.dir)).toEqual({ ...plain, file });
  });

  test("refuses what it would leave out", () => {
    expect(readFixtureArgs(["--reply"], "/x")).toBe("--reply is no option.");
    expect(readFixtureArgs(["a", "b"], "/x")).toBe("Give one file.");
    expect(readFixtureArgs(["none.opendesign"], "/x")).toBe("/x/none.opendesign is not there.");
    expect(readFixtureArgs(["fixture.ts", "--replay"], import.meta.dir)).toContain("give no file");
  });

  test("refuses a bundle on the remote server, which opens none", async () => {
    const folder = await mkdtemp(join(tmpdir(), "agentdesign-args-"));
    try {
      await writeFile(join(folder, "b.zip"), "");
      expect(readFixtureArgs(["b.zip"], folder)).toMatchObject({ file: join(folder, "b.zip") });
      expect(readFixtureArgs(["b.zip", "--remote"], folder)).toContain("bundle");
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  test("counts a replay as passed when all of it was played, whatever the app's exit says", async () => {
    const folder = await mkdtemp(join(tmpdir(), "agentdesign-results-"));
    const passed = async (results: object[]) => {
      await writeFile(join(folder, "replay.json"), JSON.stringify(results));
      return replayPassed(folder);
    };
    try {
      expect(await replayPassed(folder)).toBe(false);
      expect(await passed([])).toBe(false);
      expect(await passed([{ about: "a" }, { about: "b", problem: "no" }])).toBe(false);
      expect(await passed([{ about: "a" }, { about: "b" }])).toBe(true);
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  test("gives the app no folder of the person's but the browser it reads", () => {
    const theirs = { HOME: "/home/ann", XDG_CONFIG_HOME: "/home/ann/.config", PATH: "/bin" };
    const env = fixtureEnv("/run", { ...theirs, XDG_CACHE_HOME: "/home/ann/.cache" });
    expect(env.PATH).toBe("/bin");
    for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "TMPDIR"]) {
      expect(env[name]).toStartWith("/run/");
    }
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toEndWith("/ms-playwright");
    expect(fixtureEnv("/run", { PLAYWRIGHT_BROWSERS_PATH: "/b" }).PLAYWRIGHT_BROWSERS_PATH).toBe(
      "/b",
    );
  });
});
