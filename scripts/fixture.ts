// `bun run dev:fixture [<file>] [--replay] [--pause] [--remote] [--keep]`: the app built from this checkout,
// on a synthetic design or a copy of `<file>`, with all that it writes in a folder made for the run: its
// build, data, designs, images, fonts, thumbnails, and the settings of the system it would read. Its ports
// are those that were free. So several may run at once, beside the app someone works in.
//
// `--replay` has an agent, with no model, do a request on it in each way it can go right or wrong
// (`packages/mcp/src/testing/request-replay.ts`), and ends; `--pause` waits for a person to make the
// edits, or to take the agent's access; `--remote` is on a project of a remote server of its own.
//
// It ends what it started and deletes that folder. A replay that failed asks first, and keeps it when
// no one can answer; `--keep` keeps it.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { build } from "./build.ts";
import { electronCommand } from "./electron.ts";

const USAGE = "Usage: bun run dev:fixture [<file>] [--replay] [--pause] [--remote] [--keep]";

export type FixtureArgs = {
  /** The design or bundle to open a copy of; `null`: a synthetic one. */
  file: string | null;
  replay: boolean;
  pause: boolean;
  remote: boolean;
  keep: boolean;
};

/** What `args` asks for, or why it is refused. A relative path is one of `cwd`. */
export function readFixtureArgs(args: readonly string[], cwd: string): FixtureArgs | string {
  const asked: FixtureArgs = {
    file: null,
    replay: false,
    pause: false,
    remote: false,
    keep: false,
  };
  for (const arg of args) {
    if (arg === "--") continue;
    if (arg === "--replay" || arg === "--pause" || arg === "--remote" || arg === "--keep") {
      asked[arg.slice(2) as "replay" | "pause" | "remote" | "keep"] = true;
    } else if (arg.startsWith("-")) return `${arg} is no option.`;
    else if (asked.file !== null) return "Give one file.";
    else asked.file = resolve(cwd, arg);
  }
  if (asked.pause) asked.replay = true;
  if (asked.replay && asked.file !== null) return "A replay is on synthetic designs: give no file.";
  if (asked.remote && asked.file !== null && /\.zip$/i.test(asked.file)) {
    return "The remote server opens no bundle: give the design, or leave --remote out.";
  }
  if (asked.file !== null && !existsSync(asked.file)) return `${asked.file} is not there.`;
  return asked;
}

/** What the app of a run in `folder` is started with, over what this process has. */
export function fixtureEnv(folder: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const caches =
    process.platform === "darwin"
      ? join(homedir(), "Library/Caches")
      : (env.XDG_CACHE_HOME ?? join(homedir(), ".cache"));
  return {
    ...env,
    XDG_CONFIG_HOME: join(folder, "config"),
    XDG_DATA_HOME: join(folder, "share"),
    XDG_CACHE_HOME: join(folder, "cache"),
    TMPDIR: join(folder, "tmp"),
    // Read only: the Chromium of `bun run install-browser`, wherever the rest is.
    PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH ?? join(caches, "ms-playwright"),
  };
}

/** How long the app may take to leave once it is asked to. */
const LEAVE_MS = 10_000;

/** Signals the processes of the group that `leader` led, whatever is left of it. */
function signalGroup(leader: number, signal: "SIGTERM" | "SIGKILL" | 0): boolean {
  try {
    return process.kill(-leader, signal);
  } catch {
    return false;
  }
}

/** Runs the app on `folder` until it ends or `stop` is called, and leaves no process of its own. */
async function startApp(folder: string, switches: readonly string[]) {
  const entry = join(folder, "dist", "fixture.mjs");
  // Never the system's keeper of secrets.
  const own = [`--user-data-dir=${join(folder, "data")}`, "--password-store=basic"];
  const [program = "", ...args] = await electronCommand([
    ...own,
    "--use-mock-keychain",
    entry,
    ...switches,
  ]);
  // A group of its own: Ctrl+C reaches this process alone, and what it leaves behind is known by it.
  // Its input ends with this process, however that ends.
  const child = spawn(program, args, {
    env: fixtureEnv(folder, process.env),
    stdio: ["pipe", "inherit", "inherit"],
    detached: true,
  });
  child.stdin.on("error", () => {});
  let late: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<number>((done, fail) => {
    child.once("error", fail);
    child.once("exit", (code) => done(code ?? 1));
  }).finally(async () => {
    clearTimeout(late);
    const group = child.pid;
    if (group === undefined || !signalGroup(group, "SIGTERM")) return;
    for (let waited = 0; waited < 3000 && signalGroup(group, 0); waited += 50) {
      // oxlint-disable-next-line no-await-in-loop -- until they left
      await Bun.sleep(50);
    }
    signalGroup(group, "SIGKILL");
  });
  return {
    ended,
    stop() {
      child.stdin.end();
      late ??= setTimeout(
        () => child.pid !== undefined && signalGroup(child.pid, "SIGKILL"),
        LEAVE_MS,
      );
    },
  };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

/** Asks whether to keep the scene; kept when no one can answer. */
async function askToKeep(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return true;
  const asking = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await Promise.race([
      asking.question("\nKeep its designs and data to look at? [Y/n] "),
      // Ctrl+C is no answer.
      new Promise<string>((done) => asking.once("close", () => done(""))),
    ]);
    return !/^\s*n/i.test(answer);
  } finally {
    asking.close();
  }
}

/**
 * Whether the replay of `folder` was played to its end and every case went as it should. The app's exit
 * code does not say it: a window that is closed midway is an app that ends well.
 */
export async function replayPassed(folder: string): Promise<boolean> {
  const text = await readFile(join(folder, "replay.json"), "utf8").catch(() => "[]");
  const results = JSON.parse(text) as { problem?: string }[];
  return results.length > 0 && results.every(({ problem }) => problem === undefined);
}

/** Runs the fixture and gives its exit code. */
async function runFixture(asked: FixtureArgs): Promise<number> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "agentdesign-fixture-")));
  let keep = asked.keep;
  let code = 1;
  try {
    let stopped = false;
    let app: Awaited<ReturnType<typeof startApp>> | undefined;
    const stop = () => {
      stopped = true;
      app?.stop();
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
    await Promise.all(
      ["config", "share", "cache", "tmp", "data"].map((name) => mkdir(join(folder, name))),
    );
    if (!(await build({ smoke: false, fixture: true, into: join(folder, "dist") }))) return 1;
    const switches = [`--folder=${folder}`];
    if (asked.remote) switches.push(`--port=${await freePort()}`);
    if (asked.file !== null) switches.push(`--file=${asked.file}`);
    if (asked.replay) switches.push("--replay");
    if (asked.pause) switches.push("--pause");
    if (stopped) return 130;
    app = await startApp(folder, switches);
    // Asked while it started.
    if (stopped) app.stop();
    code = await app.ended;
    if (stopped) return 130;
    if (asked.replay && code === 0 && !(await replayPassed(folder))) {
      console.error("\nThe replay did not go to its end.");
      code = 1;
    }
    if (code !== 0) keep ||= await askToKeep();
    return code;
  } finally {
    if (keep) {
      // What `bun run dev:fixture` makes again.
      await Promise.all(
        ["dist", "tmp", "cache"].map((name) =>
          rm(join(folder, name), { recursive: true, force: true }),
        ),
      );
      console.log(`\nKept in ${folder}`);
      console.log(`  bun run dev:fixture <a design of its designs/> opens a copy of one.`);
      console.log(`  rm -r '${folder}' deletes it.`);
    } else await rm(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  // `bun run` starts scripts at the repository root: a relative path is the caller's.
  const asked = readFixtureArgs(process.argv.slice(2), process.env.INIT_CWD ?? process.cwd());
  if (typeof asked === "string") {
    console.error(`${asked}\n${USAGE}`);
    process.exit(2);
  }
  process.exit(await runFixture(asked));
}
