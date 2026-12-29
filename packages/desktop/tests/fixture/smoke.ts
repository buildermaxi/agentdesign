// `bun run dev:fixture` as it is run: two at once, in the home folder of a person who has the app. Bun does
// not find it by its name: `bun run smoke:serve` runs it, on Linux with no window on the screen.

import { connectAgent } from "@opendesign/mcp/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../../..");
const DESIGN = join(import.meta.dir, "../fixtures/sample.opendesign");
/** What a person has, that no run may read or change. */
const THEIRS = {
  ".config/agentdesign/settings.json": `{"appearance":"dark"}`,
  ".config/agentdesign/projects.json": `{"theirs":true}`,
  ".config/agentdesign/servers.json": "their credentials",
  ".config/OpenDesign/projects.json": `{"older":true}`,
  "Documents/agentdesign/card.opendesign": "their design",
};

let base: string;
let home: string;
beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "opendesign-fixture-test-")));
  home = join(base, "home");
  await mkdir(join(base, "tmp"));
  for (const [name, text] of Object.entries(THEIRS)) {
    // oxlint-disable-next-line no-await-in-loop -- a few small files
    await mkdir(join(home, name, ".."), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop -- see above
    await writeFile(join(home, name), text);
  }
});
afterAll(() => rm(base, { recursive: true, force: true }));

/** Every file below `folder`, with what it holds. */
async function filesOf(folder: string): Promise<Record<string, string>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => !entry.isDirectory());
  return Object.fromEntries(
    await Promise.all(
      files.map(async ({ parentPath, name }) => {
        const path = join(parentPath, name);
        return [path.slice(folder.length + 1), await readFile(path, "utf8")] as const;
      }),
    ),
  );
}

/** Starts a run in that home. */
function start(...args: string[]) {
  const child = spawn(process.execPath, [join(ROOT, "scripts/fixture.ts"), ...args], {
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: undefined,
      XDG_CACHE_HOME: undefined,
      // Bun's own, of whatever it runs.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      TMPDIR: join(base, "tmp"),
      PLAYWRIGHT_BROWSERS_PATH:
        process.env.PLAYWRIGHT_BROWSERS_PATH ??
        join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ms-playwright"),
      // A screen of its own (`xvfb-run`).
      ...(process.platform === "linux" ? { DISPLAY: undefined, WAYLAND_DISPLAY: undefined } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  child.stdout.on("data", (chunk) => (said += String(chunk)));
  child.stderr.on("data", (chunk) => (said += String(chunk)));
  const code = new Promise<number | null>((resolve) => child.once("close", resolve));
  return {
    child,
    code,
    said: () => said,
    /** What it says after `label`, once it did. */
    async told(label: string): Promise<string> {
      for (;;) {
        const found = new RegExp(`^${label} +(.+)$`, "m").exec(said)?.[1];
        if (found !== undefined) return found;
        if (child.exitCode !== null) throw new Error(`It ended first:\n${said}`);
        // oxlint-disable-next-line no-await-in-loop -- until it says it
        await Bun.sleep(50);
      }
    },
  };
}
const answers = (url: string) =>
  fetch(url).then(
    () => true,
    () => false,
  );
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** The process of the app that `run` started. A SIGTERM there quits it as a person does. */
const appOf = async (run: ReturnType<typeof start>) =>
  Number(/process (\d+)/.exec(await run.told("Editor"))?.[1]);
async function gone(pid: number): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- until it left
  while (alive(pid)) await Bun.sleep(50);
}

test("two at once replay their requests, and leave nothing", async () => {
  const runs = [start("--replay"), start("--replay", "--remote")];
  const folders = await Promise.all(runs.map((run) => run.told("Folder")));
  const urls = await Promise.all(runs.map((run) => run.told("MCP")));
  expect(new Set(folders).size).toBe(2);
  expect(new Set(urls.map((url) => new URL(url).port)).size).toBe(2);
  const codes = await Promise.all(runs.map((run) => run.code));
  const said = runs.map((run) => run.said());
  expect(codes, said.join("\n")).toEqual([0, 0]);
  expect(said[0]).toContain("8 of 8 went as they should.");
  expect(said[1]).toContain("10 of 10 went as they should.");
  expect(folders.filter((folder) => existsSync(folder))).toEqual([]);
  expect(await Promise.all(urls.map(answers))).toEqual([false, false]);
  expect(await filesOf(home)).toEqual(THEIRS);
}, 120_000);

test("a run on a copy of a design ends alone, and leaves the design and its neighbour as they were", async () => {
  const design = join(base, "theirs.opendesign");
  await cp(DESIGN, design);
  const before = await readFile(design, "utf8");
  const [run, other] = [start(design), start()];
  const [path, url, otherUrl] = await Promise.all([
    run.told("Design"),
    run.told("MCP"),
    other.told("MCP"),
  ]);
  const agent = await connectAgent(url, "tester");
  const written = await agent.call("create_page", { file: path, name: "From an agent" });
  expect(written.isError).not.toBe(true);
  await agent.close();
  run.child.kill("SIGINT");
  expect(await run.code).toBe(130);
  expect(await answers(url)).toBe(false);
  expect(await readFile(design, "utf8")).toBe(before);
  expect(await answers(otherUrl)).toBe(true);
  // Killed, it cleans nothing, and what it started ends all the same.
  const app = await appOf(other);
  other.child.kill("SIGKILL");
  await gone(app);
  expect(await answers(otherUrl)).toBe(false);
  await rm(await other.told("Folder"), { recursive: true });
  expect(await filesOf(home)).toEqual(THEIRS);
}, 120_000);

test("a replay whose app quits midway fails, keeps its scene and says where it is", async () => {
  const run = start("--replay");
  const [folder, app] = await Promise.all([run.told("Folder"), appOf(run)]);
  await run.told("✓ stale state, control:");
  process.kill(app, "SIGTERM");
  expect(await run.code).toBe(1);
  expect(run.said()).toContain("The app quit before the run ended.");
  expect(run.said()).toContain(`Kept in ${folder}`);
  const kept = await readdir(join(folder, "designs"));
  expect(kept).toContain("synthetic stale state control.opendesign");
  expect(existsSync(join(folder, "dist"))).toBe(false);
}, 120_000);

test("a copy says that the images of its design are not there, and ends well when its app is quit", async () => {
  const design = join(base, "photo.opendesign");
  const image = `"background-image":"url(asset://${"a".repeat(64)})"`;
  const text = (await readFile(DESIGN, "utf8")).replace(
    /"display": ?"flex"/,
    (own) => `${image},${own}`,
  );
  expect(text).toContain(image);
  await writeFile(design, text);
  const run = start(design);
  await run.told("Design");
  expect(await run.told("Images")).toContain("Export Bundle");
  process.kill(await appOf(run), "SIGTERM");
  expect(await run.code, run.said()).toBe(0);
  expect(existsSync(await run.told("Folder"))).toBe(false);
}, 120_000);
