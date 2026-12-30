import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { isInFront } from "@opendesign/core";
import { checkChromium } from "./chromium.ts";
import { errorMessage } from "./atomic-write.ts";

/** What a command said. `code` is 127 when there is no such command. */
export type Ran = { code: number; out: string; err: string };
export type Run = (
  command: string,
  args: readonly string[],
  /** `show`: the person sees it and answers it. `input`: its standard input. */
  options?: { show?: boolean; input?: string },
) => Promise<Ran>;

/** The machine an installed agentdesign runs on (`installed-command.ts`): the tests have their own. */
export type InstalledSystem = {
  /** Where all of it is, `~/.agentdesign`: `install.sh` made it. */
  home: string;
  /** The folder of the version that runs. */
  release: string;
  user: { name: string; home: string; root: boolean };
  /** Where systemd looks for the units of the person. */
  units: string;
  run: Run;
  say(text: string): void;
  fail(text: string): void;
  /** Why the browser of the screenshots does not start, or `undefined` when it does. */
  checkBrowser(): Promise<string | undefined>;
  /** Whether Ubuntu's AppArmor keeps Chromium's sandbox from starting. */
  sandboxRestricted(): boolean;
  /** Whether something listens at `ip:port`. */
  listens(ip: string, port: number): Promise<boolean>;
  /** Whether the server at `port` of this machine answers for `url`, within `ms`. */
  serves(port: number, url: string, ms: number): Promise<boolean>;
  /** What answers at `url` from here, within `ms`. */
  reaches(url: string, ms: number): Promise<Reached>;
};

/**
 * `yes`: the server. `guarded`: another sign-in page is in front of it, and what is behind cannot be
 * seen. `no`: nothing, or something else.
 */
export type Reached = "yes" | "guarded" | "no";

const RETRY_MS = 500;
const LOOK_MS = 10_000;
/** What the page has and another site has not (`packages/ui/src/index.html`). */
const PAGE_TITLE = "<title>agentdesign</title>";
const APPARMOR_SETTING = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

/** The real one. `release`: the folder this program was started from. */
export function createInstalledSystem(release: string): InstalledSystem {
  const { username, uid } = userInfo();
  const home = process.env.AGENTDESIGN_HOME ?? join(release, "../..");
  return {
    home: fs.realpathSync(home),
    release,
    user: { name: username, home: homedir(), root: uid === 0 },
    units: join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd/user"),
    run: createRun(uid),
    say: (text) => console.log(text),
    fail: (text) => console.error(text),
    checkBrowser: checkChromium,
    sandboxRestricted() {
      try {
        return fs.readFileSync(APPARMOR_SETTING, "utf8").trim() === "1";
      } catch {
        return false;
      }
    },
    listens: (ip, port) =>
      new Promise((resolve) => {
        const socket = connect({ host: ip, port, timeout: 1000 });
        const end = (found: boolean) => {
          socket.destroy();
          resolve(found);
        };
        socket.once("connect", () => end(true));
        socket.once("timeout", () => end(false));
        socket.once("error", () => end(false));
      }),
    serves: (port, url, ms) => until(ms, () => asks(port, new URL(url).host)),
    async reaches(url, ms) {
      let reached: Reached = "no";
      await until(ms, async () => {
        reached = await look(url);
        return reached !== "no";
      });
      return reached;
    },
  };
}

async function look(url: string): Promise<Reached> {
  const signal = AbortSignal.timeout(LOOK_MS);
  const response = await fetch(url, { redirect: "manual", signal });
  const text = await response.text();
  if (response.status === 200 && text.includes(PAGE_TITLE)) return "yes";
  const elsewhere = response.headers.get("location");
  // A sign-in on another host. A plain redirect is another site's.
  const guarded =
    response.status === 401 ||
    (response.status === 403 && isInFront(403, text)) ||
    (elsewhere !== null && /access|auth|login|sign-?in|sso/i.test(new URL(elsewhere, url).href));
  return guarded ? "guarded" : "no";
}

function createRun(uid: number): Run {
  // `su` and `sudo -u` leave it out, and `systemctl --user` then finds no systemd.
  const runtime = `/run/user/${uid}`;
  const env = { ...process.env };
  if (!env.XDG_RUNTIME_DIR && fs.existsSync(runtime)) env.XDG_RUNTIME_DIR = runtime;
  return (command, args, { show = false, input } = {}) =>
    new Promise((resolve) => {
      const said = show ? "inherit" : "pipe";
      const child = spawn(command, args, {
        env,
        stdio: [input === undefined ? (show ? "inherit" : "ignore") : "pipe", said, said],
      });
      let [out, err] = ["", ""];
      child.stdout?.setEncoding("utf8").on("data", (text: string) => (out += text));
      child.stderr?.setEncoding("utf8").on("data", (text: string) => (err += text));
      // It may end before it has read all.
      child.stdin?.on("error", () => undefined).end(input);
      child.once("error", (error: NodeJS.ErrnoException) =>
        resolve({ code: error.code === "ENOENT" ? 127 : 1, out, err: errorMessage(error) }),
      );
      child.once("close", (code) => resolve({ code: code ?? 1, out, err }));
    });
}

/** Asks for the page as the proxy does: the server refuses any other `Host`. */
function asks(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const asked = request({ host: "127.0.0.1", port, headers: { host }, timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    asked.once("timeout", () => asked.destroy(new Error("No answer.")));
    asked.once("error", reject);
    asked.end();
  });
}

/** Whether `check` holds, tried again for `ms`. One that throws does not hold yet. */
async function until(ms: number, check: () => Promise<boolean>): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one try after the other
    if (await check().catch(() => false)) return true;
    if (Date.now() + RETRY_MS > end) return false;
    // oxlint-disable-next-line no-await-in-loop -- the wait between two tries
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}
