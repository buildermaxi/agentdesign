import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fixtureEnv, readFixtureArgs } from "./fixture.ts";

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
