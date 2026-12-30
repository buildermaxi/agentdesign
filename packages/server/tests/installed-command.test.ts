// The command of an installed server (`installed-command.ts`), on a machine made up: what it asks of
// systemd and Tailscale, and what it says. `scripts/smoke-install.sh` has the real ones.

import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCode } from "@opendesign/core";
import { type Identity, openAccessStore } from "../src/access-store.ts";
import { installedCommand } from "../src/installed-command.ts";
import { createInstalledSystem, type InstalledSystem, type Ran } from "../src/installed-system.ts";

const NAME = "box.tail1234.ts.net";
const TOKEN = /od_(?:person|agent)_[\w-]{43}/;
const CODE = /Code {2}([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})\n/;

let base: string;
let system: InstalledSystem;
/** What was said, and each command run that changes something. */
let said: string;
let changed: string[];
/** What Tailscale answers, and the ports it serves. */
let tailscale: { state: string; certificates: boolean; installed: boolean; allowed: boolean };
let served: Map<number, Record<string, unknown>>;
let listening: Set<string>;
let running: boolean;
let starts: boolean;
let lingering: boolean;
let enabled: boolean;
/** systemd refuses to stop the server. */
let stuck: boolean;
/** What `sudo` was asked. */
let asRoot: string[];

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "agentdesign-installed-")));
  const release = join(base, ".agentdesign/versions/0.1.0");
  await fs.mkdir(release, { recursive: true });
  await fs.writeFile(join(release, "VERSION"), "0.1.0\n");
  [said, changed, served, listening] = ["", [], new Map(), new Set()];
  tailscale = { state: "Running", certificates: true, installed: true, allowed: true };
  [running, starts, lingering, stuck, asRoot] = [false, true, true, false, []];
  enabled = false;
  system = {
    home: join(base, ".agentdesign"),
    release,
    user: { name: "ann", home: base, root: false },
    units: join(base, ".config/systemd/user"),
    run: (command, args) => Promise.resolve(answer(command, args)),
    say: (text) => void (said += `${text}\n`),
    fail: (text) => void (said += `${text}\n`),
    checkBrowser: () => Promise.resolve(undefined),
    sandboxRestricted: () => false,
    listens: (ip, port) => Promise.resolve(listening.has(`${ip}:${port}`)),
    serves: () => Promise.resolve(running && starts),
    reaches: () => Promise.resolve(running && starts ? "yes" : "no"),
  };
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
const failed = (code = 1): Ran => ({ code, out: "", err: "refused" });

function answer(command: string, args: readonly string[]): Ran {
  const line = [command, ...args].join(" ");
  if (command === "tailscale") {
    if (!tailscale.installed) return failed(127);
    if (line === "tailscale status --json") {
      const self = { DNSName: `${NAME}.`, TailscaleIPs: ["100.64.0.1"] };
      const CertDomains = tailscale.certificates ? [NAME] : null;
      return ok(JSON.stringify({ BackendState: tailscale.state, Self: self, CertDomains }));
    }
    if (line === "tailscale serve status --json") {
      const entries = [...served];
      return ok(
        JSON.stringify({
          TCP: Object.fromEntries(entries.map(([port]) => [port, { HTTPS: true }])),
          Web: Object.fromEntries(
            entries.map(([port, handlers]) => [`${NAME}:${port}`, { Handlers: handlers }]),
          ),
        }),
      );
    }
    changed.push(line);
    if (!tailscale.allowed) return failed();
    const port = Number(/--https=(\d+)/.exec(line)?.[1]);
    if (args.at(-1) === "off") return served.delete(port) ? ok() : failed();
    served.set(port, { "/": { Proxy: args.at(-1) } });
    return ok();
  }
  if (line === "systemctl --user is-active agentdesign.service") {
    return running ? ok("active\n") : { ...failed(3), out: "inactive\n" };
  }
  if (line === "systemctl --user is-enabled agentdesign.service") {
    return enabled ? ok("enabled\n") : { ...failed(1), out: "disabled\n" };
  }
  if (line.startsWith("loginctl show-user")) return ok(`Linger=${lingering ? "yes" : "no"}\n`);
  if (line === "systemctl --user show-environment") return ok();
  if (command === "journalctl") return ok("why it did not start");
  changed.push(line);
  if (line === "systemctl --user restart agentdesign.service") running = true;
  if (line === "systemctl --user enable agentdesign.service") enabled = true;
  if (line === "systemctl --user disable --now agentdesign.service") {
    if (stuck) return failed();
    running = false;
  }
  if (command === "sudo") asRoot.push(args.join(" "));
  if (line.includes("apparmor_parser")) return failed();
  return ok();
}

/** Runs a command line: its exit code, and what it said. */
async function run(...args: string[]): Promise<{ code: number; text: string }> {
  said = "";
  return { code: await installedCommand(args, system), text: said };
}

const unit = () => fs.readFile(join(system.units, "agentdesign.service"), "utf8");
function store<T>(use: (store: ReturnType<typeof openAccessStore>) => T): T {
  const opened = openAccessStore(join(system.home, "data"));
  try {
    return use(opened);
  } finally {
    opened.close();
  }
}

/** Signs in a device with the code in `text`. */
function signIn(text: string): Identity {
  const code = readCode(CODE.exec(text)?.[1] ?? "") ?? "";
  const accepted = store((opened) => opened.accept(code, null, "browser"));
  if (!accepted.ok) throw new Error(`The code is ${accepted.reason}: ${text}`);
  return accepted.identity;
}

test("`up` starts the server on the tailnet, and gives its owner one code that works", async () => {
  const { code, text } = await run("up");
  expect(text).toContain(`agentdesign runs at https://${NAME}\n`);
  expect(code).toBe(0);
  expect(served.get(443)).toEqual({ "/": { Proxy: "http://127.0.0.1:7431" } });
  expect(await unit()).toContain(
    `ExecStart=${system.home}/current/node ${system.home}/current/serve.mjs ` +
      `--remote ${system.home}/data --url https://${NAME} --port 7431\n`,
  );
  const [project] = store((opened) => opened.projects());
  const link = `https://${NAME}/projects/${project?.id}#code=${CODE.exec(text)?.[1]}`;
  expect(text).toContain(`Link  ${link}\n`);
  expect(text).not.toMatch(TOKEN);
  const identity = signIn(text);
  expect(identity.principal).toMatchObject({ kind: "person", name: "ann" });
  expect(project?.folder).toBe(join(base, "designs"));
  expect(store((opened) => opened.roleOf(identity, project?.id ?? ""))).toBe("write");
  expect((await run("status")).code).toBe(0);

  const again = await run("up");
  expect(again.code).toBe(0);
  expect(again.text).not.toMatch(CODE);
  expect(again.text).not.toContain("No one is signed in");
  expect(store((opened) => opened.credentials())).toHaveLength(1);
  expect([...served.keys()]).toEqual([443]);
});

test("an address of the tailnet that leads elsewhere is left alone", async () => {
  served.set(443, { "/": { Proxy: "http://127.0.0.1:3000" } });
  served.set(8443, { "/": { Proxy: "http://127.0.0.1:7431" }, "/other": { Text: "hi" } });
  const before = structuredClone([...served]);
  expect((await run("up")).text).toContain(`runs at https://${NAME}:10443\n`);
  expect([...served].slice(0, 2)).toEqual(before);
  expect((await run("uninstall")).code).toBe(0);
  expect([...served]).toEqual(before);
});

test("a web server of the machine keeps its port on the tailnet", async () => {
  listening.add("100.64.0.1:443");
  expect((await run("up")).text).toContain(`runs at https://${NAME}:8443\n`);
});

test.each([
  ["not installed", { installed: false }, "tailscale.com/download"],
  ["signed out", { state: "NeedsLogin" }, "sudo tailscale up"],
  ["with no certificates", { certificates: false }, "HTTPS Certificates"],
])("Tailscale %s: `up` says what to do, and changes nothing", async (_, state, advice) => {
  Object.assign(tailscale, state);
  const { code, text } = await run("up");
  expect(text).toContain(advice);
  expect(code).toBe(1);
  expect(changed).toEqual([]);
  expect(await fs.readdir(system.home)).toEqual(["versions"]);
});

test("Tailscale refuses the user: the command that lets it is given, and no code is lost", async () => {
  tailscale.allowed = false;
  const refused = await run("up");
  expect(refused.code).toBe(1);
  expect(refused.text).toContain("sudo tailscale set --operator=ann");
  expect(refused.text).not.toMatch(CODE);
  tailscale.allowed = true;
  expect((await run("up")).text).toMatch(CODE);
});

test("an address of one's own needs no Tailscale, is kept, and can be left", async () => {
  tailscale.installed = false;
  expect((await run("up", "--url", "http://design.example.com")).code).toBe(2);
  const link = "https://design.example.com/projects/0123abcd#code=4HN8-0VC5-RJ2D";
  for (const args of [["up", "--url", link], [link], ["access", "revoke", link]]) {
    // oxlint-disable-next-line no-await-in-loop -- one command after the other
    const { code, text } = await run(...args);
    expect(code).not.toBe(0);
    expect(text).not.toContain("4HN8");
  }
  expect((await run("up", "--url", "https://design.example.com/")).code).toBe(0);
  expect((await run("up")).text).toContain("runs at https://design.example.com\n");
  expect(await unit()).toContain("--url https://design.example.com ");
  tailscale.installed = true;
  expect((await run("up", "--tailscale")).text).toContain(`runs at https://${NAME}\n`);
  expect((await run("up", "--url", "https://design.example.com")).code).toBe(0);
  expect([...served]).toEqual([]);
});

test("the port changes behind the same address", async () => {
  await run("up");
  expect((await run("up", "--port", "7500")).text).toContain(`runs at https://${NAME}\n`);
  expect([...served]).toEqual([[443, { "/": { Proxy: "http://127.0.0.1:7500" } }]]);
  expect((await run("up", "--port", "80")).code).toBe(2);
});

test("a port another program has is said, before anything changes", async () => {
  listening.add("127.0.0.1:7431");
  const { code, text } = await run("up");
  expect(code).toBe(1);
  expect(text).toContain("--port");
  expect(changed).toEqual([]);
});

test("a server that does not start is said with its log, and no address leads to it", async () => {
  starts = false;
  const { code, text } = await run("up");
  expect(code).toBe(1);
  expect(text).toContain("why it did not start");
  expect(text).not.toMatch(CODE);
  expect([...served]).toEqual([]);
});

test("the visual checks are told apart from what opens and saves designs", async () => {
  system.checkBrowser = () => Promise.resolve("Executable doesn't exist at /somewhere");
  const checks =
    "screenshot, lint, get_computed_styles, get_accessibility_tree, render_modes, render_breakpoints";
  const { code, text } = await run("up");
  expect(code).toBe(0);
  // After the address, where it is read.
  expect(text.indexOf("Designs open and save, but")).toBeGreaterThan(text.indexOf("runs at"));
  for (const each of [text, (await run("status")).text, (await run("help")).text]) {
    expect(each).toContain("setup-browser");
    for (const check of checks.split(", ")) expect(each).toContain(check);
  }
  const blind = await run("status");
  expect(blind.code).toBe(1);
  expect(blind.text).toMatch(
    /ok {2}Server on .*\n.*\n.*\n {2}ok {2}Designs open and save\n {2}NO {2}Visual/,
  );

  system.checkBrowser = () => Promise.resolve(undefined);
  expect((await run("status")).code).toBe(0);
  await fs.rm(join(base, "designs"), { recursive: true });
  const unsaved = await run("status");
  expect(unsaved.code).toBe(1);
  expect(unsaved.text).toMatch(/NO {2}Designs open and save\n.*designs.*\n {2}ok {2}Visual checks/);
  system.checkBrowser = () => Promise.resolve("no browser");
  // Neither works: the one is not said to by what is said of the other.
  expect((await run("status")).text.match(/Designs open and save/g)).toHaveLength(1);
});

type Report = {
  version: string | null;
  at: string;
  result: string;
  checks: { check: string; result: string; reason?: string; repair?: string }[];
};
/** `status --json`: the result of each check, and nothing that says which machine it is. */
async function report() {
  const { code, text } = await run("status", "--json");
  const read = JSON.parse(text) as Report;
  const told = JSON.stringify({ ...read, at: "" });
  for (const own of [base, NAME, "example.com", "127.0.0.1", "7431"])
    expect(told).not.toContain(own);
  expect(told).not.toMatch(/\bann\b/);
  for (const { result, reason, repair } of read.checks) {
    expect([result, reason === undefined]).toEqual([result, result === "ok"]);
    if (result === "failed") expect(repair).toBeString();
  }
  const results = Object.fromEntries(read.checks.map(({ check, result }) => [check, result]));
  return { code, read, results };
}
const addressRepair = async () =>
  (await report()).read.checks.find(({ check }) => check === "address")?.repair;
const ALL_OK = {
  service: "ok",
  server: "ok",
  address: "ok",
  "starts-with-machine": "ok",
  saves: "ok",
  "visual-checks": "ok",
};

test("`status --json` gives each result, when, and nothing of the machine", async () => {
  const before = await report();
  expect([before.code, before.read.result]).toEqual([1, "failed"]);
  expect(before.results).toEqual({
    service: "failed",
    server: "skipped",
    address: "skipped",
    "starts-with-machine": "skipped",
    saves: "skipped",
    "visual-checks": "skipped",
  });
  await run("up");
  const start = Date.now();
  const { code, read, results } = await report();
  expect([code, read.result, read.version]).toEqual([0, "ok", "0.1.0"]);
  expect(Date.parse(read.at)).toBeGreaterThanOrEqual(start);
  expect(results).toEqual(ALL_OK);

  await fs.rm(join(base, "designs"), { recursive: true });
  system.checkBrowser = () => Promise.resolve(`Executable doesn't exist at ${base}/browsers`);
  const broken = await report();
  expect([broken.code, broken.read.result]).toEqual([1, "failed"]);
  expect(broken.results).toEqual({ ...ALL_OK, saves: "failed", "visual-checks": "failed" });
  expect((await run("status", "--jsn")).code).toBe(2);
});

test("what was not looked at, or not seen, is not said to have failed", async () => {
  await run("up", "--url", "https://design.example.com");
  // Nothing past the server is known while it does not answer.
  running = false;
  let looked = 0;
  system.reaches = () => (looked++, Promise.resolve("no"));
  const down = await report();
  expect(down.code).toBe(1);
  expect(down.results).toEqual({
    ...ALL_OK,
    service: "failed",
    server: "failed",
    address: "skipped",
    saves: "skipped",
    "visual-checks": "skipped",
  });
  expect(looked).toBe(0);
  const { text } = await run("status");
  expect(text).toMatch(/NO {2}Server .*\n.*agentdesign up/);
  expect(text).toMatch(/-- {2}Address .*\n.*the server does not answer/);
  expect(text.match(/NO {2}/g)).toHaveLength(2);

  // What fails by itself is said all the same.
  system.checkBrowser = () => Promise.resolve("no browser");
  expect((await report()).results["visual-checks"]).toBe("failed");
  system.checkBrowser = () => Promise.resolve(undefined);

  running = true;
  expect((await report()).results).toEqual({ ...ALL_OK, address: "failed" });
  system.reaches = () => Promise.resolve("guarded");
  const guarded = await report();
  expect([guarded.code, guarded.read.result]).toEqual([0, "unknown"]);
  expect(guarded.results).toEqual({ ...ALL_OK, address: "unknown" });
  expect((await run("status")).text).toMatch(/\?\? {2}Address .*\n.*asks for a sign-in of its own/);

  system.reaches = () => Promise.resolve("yes");
  const { run: ask } = system;
  system.run = (command, args) =>
    command === "loginctl" ? Promise.resolve(failed(127)) : ask(command, args);
  const silent = await report();
  expect([silent.code, silent.read.result]).toEqual([0, "unknown"]);
  expect(silent.results).toEqual({ ...ALL_OK, "starts-with-machine": "unknown" });
  // Of one with no session, it says on its other output that it does not linger.
  const err = "Failed to get user: User ID 1000 is not logged in or lingering\n";
  system.run = (command, args) =>
    command === "loginctl" ? Promise.resolve({ code: 1, out: "", err }) : ask(command, args);
  const { code, read, results } = await report();
  expect([code, results]).toEqual([1, { ...ALL_OK, "starts-with-machine": "failed" }]);
  expect(read.checks.find(({ check }) => check === "starts-with-machine")?.repair).toBe(
    "`sudo loginctl enable-linger $USER`",
  );
});

test("an address of the tailnet that does not answer has one repair, for what is wrong", async () => {
  await run("up");
  system.reaches = () => Promise.resolve("no");
  expect(await addressRepair()).toContain("agentdesign up");
  const { run: ask } = system;
  system.run = (command, args) =>
    command === "tailscale" ? Promise.resolve(failed(gone ? 127 : 1)) : ask(command, args);
  let gone = false;
  expect(await addressRepair()).toBe("`sudo tailscale up`");
  expect((await run("status")).text).toContain("`sudo tailscale up`");
  gone = true;
  expect(await addressRepair()).toStartWith("Install Tailscale");
  expect((await run("status")).text).toContain("Tailscale is not installed");
});

test("something that answers in the place of the service is not the service", async () => {
  await run("up");
  running = false;
  system.serves = () => Promise.resolve(true);
  system.reaches = () => Promise.resolve("yes");
  const stopped = await report();
  expect(stopped.code).toBe(1);
  expect(stopped.results).toEqual({ ...ALL_OK, service: "failed" });
  expect((await run("status")).text).toMatch(/NO {2}Service .*\n.*agentdesign up/);

  // It runs now, and would not after the machine starts again.
  [running, enabled] = [true, false];
  const { code, results, read } = await report();
  expect([code, results]).toEqual([1, { ...ALL_OK, "starts-with-machine": "failed" }]);
  expect(read.checks.find(({ check }) => check === "starts-with-machine")?.repair).toBe(
    "`agentdesign up`",
  );

  const { run: ask } = system;
  system.run = (command, args) =>
    command === "systemctl" ? Promise.resolve(failed()) : ask(command, args);
  const silent = await report();
  expect([silent.code, silent.read.result]).toEqual([0, "unknown"]);
  expect(silent.results).toEqual({
    ...ALL_OK,
    service: "unknown",
    "starts-with-machine": "unknown",
  });
});

test("a version that lost its number still says how it is", async () => {
  await run("up");
  await fs.rm(join(system.release, "VERSION"));
  const { code, read, results } = await report();
  expect([code, read.version, results]).toEqual([0, null, ALL_OK]);
  expect((await run("status")).text).toContain("agentdesign, of a version that is not known");
});

test("not as root", async () => {
  system.user.root = true;
  const { code, text } = await run("up");
  expect(code).toBe(1);
  expect(text).toContain("adduser");
  expect(changed).toEqual([]);
});

test("a server that would stop at the sign-out is said", async () => {
  lingering = false;
  expect((await run("up")).text).toContain("sudo loginctl enable-linger ann");
  expect((await run("status")).code).toBe(1);
});

test("`invite` gives a person and an agent what they need, and a new code gives no new right", async () => {
  expect((await run("invite", "Ann")).text).toContain("agentdesign up");
  await run("up");
  const project = store((opened) => opened.projects())[0]?.id ?? "";
  const person = await run("invite", "Bob", "--read", "--days", "5", "--expires", "24h");
  expect(person.text).toContain(`Link  https://${NAME}/projects/${project}#code=`);
  expect(person.text).toContain("Bob may read the project Designs");
  expect(person.text).toContain("signed in for 5 days");
  const agent = await run("invite", "claude", "--agent");
  const token = TOKEN.exec(agent.text)?.[0];
  expect(agent.text).not.toMatch(CODE);
  expect(agent.text).toContain(
    `claude mcp add --transport http agentdesign https://${NAME}/projects/${project}/mcp ` +
      "--header 'Authorization: Bearer ${AGENTDESIGN_TOKEN}'",
  );
  // Once, on a line of its own: what is around it can be shown.
  expect(agent.text.split("\n").filter((line) => line.includes(token!))).toEqual([`  ${token}`]);
  const again = await run("invite", "Bob");
  const [first, second] = [signIn(person.text), signIn(again.text)];
  store((opened) => {
    expect([first, second].map((each) => opened.roleOf(each, project))).toEqual(["read", "read"]);
    expect(opened.principals()).toHaveLength(3);
    // Each device ends alone.
    opened.revoke(first.credentialId);
    expect([first, second].map((each) => opened.roleOf(each, project))).toEqual([null, "read"]);
  });
});

test("`invite` says what is wrong with how long it is asked for, and gives nothing", async () => {
  await run("up");
  const before = store((opened) => opened.invitations());
  for (const wrong of [
    ["--expires", "8d"],
    ["--expires", "soon"],
    ["--days", "0"],
    ["--agent", "--expires", "5m"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other: `said` is one
    const { code, text } = await run("invite", "Bob", ...wrong);
    expect(code).toBe(2);
    expect(text).toContain(wrong.includes("--days") ? "--days" : "--expires");
  }
  expect(store((opened) => opened.invitations())).toEqual(before);
  expect(store((opened) => opened.principals())).toHaveLength(1);
});

test("`invite` asks which project when there are several", async () => {
  await run("up");
  await fs.mkdir(join(base, "shop"));
  expect((await run("access", "project", "add", "Shop", join(base, "shop"))).code).toBe(0);
  const { code, text } = await run("invite", "Ann");
  expect(code).toBe(2);
  expect(text).toContain("--project");
  expect((await run("invite", "Ann", "--project", "Shop")).text).toContain("project Shop");
});

test("`uninstall` leaves the designs, the accesses, and a command that is not its own", async () => {
  await run("up");
  const launcher = join(base, ".local/bin/agentdesign");
  await fs.mkdir(join(base, ".local/bin"), { recursive: true });
  await fs.writeFile(launcher, "mine");
  await fs.writeFile(join(system.home, "command"), `${launcher}\n`);
  const { code, text } = await run("uninstall");
  expect(code).toBe(0);
  expect(text).toContain(join(base, "designs"));
  expect([...served]).toEqual([]);
  expect(running).toBe(false);
  expect(await fs.readdir(system.home)).toEqual(["data"]);
  expect(await fs.readFile(launcher, "utf8")).toBe("mine");
  expect(await fs.readdir(base)).toContain("designs");
});

test("an access that ended stays ended: `up` gives one the first time alone", async () => {
  signIn((await run("up")).text);
  await fs.mkdir(join(base, "accounts"));
  await run("access", "project", "add", "Accounts", join(base, "accounts"));
  const revoke = () =>
    store((opened) => opened.credentials().forEach(({ id }) => void opened.revoke(id)));
  revoke();
  const before = (await run("access", "list")).text;
  const { code, text } = await run("up");
  expect(code).toBe(0);
  expect(text).not.toMatch(CODE);
  expect(text).toContain("agentdesign invite ann");
  expect((await run("access", "list")).text).toBe(before);
  await run("access", "remove", "ann");
  expect((await run("up")).text).not.toMatch(CODE);
  expect(store((opened) => opened.principals())).toEqual([]);
});

test("the port changes at the second try: the address stays, and no other leads anywhere", async () => {
  await run("up");
  tailscale.allowed = false;
  expect((await run("up", "--port", "7500")).code).toBe(1);
  tailscale.allowed = true;
  expect((await run("up")).text).toContain(`runs at https://${NAME}\n`);
  expect([...served]).toEqual([[443, { "/": { Proxy: "http://127.0.0.1:7500" } }]]);
});

test("the server does not start on another port: the next `up` still has its address", async () => {
  await run("up");
  starts = false;
  expect((await run("up", "--port", "7500")).code).toBe(1);
  starts = true;
  expect((await run("up")).text).toContain(`runs at https://${NAME}\n`);
  expect([...served.keys()]).toEqual([443]);
  await run("uninstall");
  expect([...served]).toEqual([]);
});

test("an address of the tailnet that could not end is said, and ends the next time", async () => {
  await run("up");
  tailscale.allowed = false;
  expect((await run("up", "--url", "https://design.example.com")).text).toContain(
    "--https=443 off",
  );
  tailscale.allowed = true;
  expect((await run("up")).code).toBe(0);
  expect([...served]).toEqual([]);
});

test.each([
  ["gone", undefined],
  ["cut short", `{"url":"https://bo`],
])("a setup file that is %s is made again from the service", async (_, text) => {
  await run("up", "--port", "7500");
  listening.add("127.0.0.1:7500");
  const file = join(system.home, "setup.json");
  await (text === undefined ? fs.rm(file) : fs.writeFile(file, text));
  const again = await run("up");
  expect(again.text).toContain(`runs at https://${NAME}\n`);
  expect(again.text).not.toMatch(CODE);
  expect([...served]).toEqual([[443, { "/": { Proxy: "http://127.0.0.1:7500" } }]]);
  await (text === undefined ? fs.rm(file) : fs.writeFile(file, text));
  expect((await run("uninstall")).code).toBe(0);
  expect([running, [...served]]).toEqual([false, []]);
});

test.each([
  ["systemd does not stop it", () => (stuck = true), () => (stuck = false)],
  [
    "Tailscale keeps its address",
    () => (tailscale.allowed = false),
    () => (tailscale.allowed = true),
  ],
])("`uninstall` when %s: it says so, and can be run again", async (_, breaks, mends) => {
  await run("up");
  breaks();
  const { code, text } = await run("uninstall");
  expect(code).toBe(1);
  expect(text).not.toContain("agentdesign is removed");
  expect(await fs.readdir(system.home)).toContain("versions");
  mends();
  expect((await run("uninstall")).code).toBe(0);
  expect([running, [...served]]).toEqual([false, []]);
  expect(await fs.readdir(system.home)).toEqual(["data"]);
});

test("a service of that name that is someone else's is left alone", async () => {
  await fs.mkdir(system.units, { recursive: true });
  const file = join(system.units, "agentdesign.service");
  await fs.writeFile(file, "mine");
  const { code, text } = await run("up");
  expect(code).toBe(1);
  expect(text).toContain(file);
  expect(changed).toEqual([]);
  expect((await run("uninstall")).code).toBe(0);
  expect(await fs.readFile(file, "utf8")).toBe("mine");
});

test("designs cannot go in the folder `update` and `uninstall` clean", async () => {
  const inside = join(system.home, "versions/designs");
  expect((await run("up", "--folder", inside)).code).toBe(1);
  await run("up");
  await fs.mkdir(inside, { recursive: true });
  expect((await run("access", "project", "add", "Inside", inside)).code).toBe(2);
  expect(store((opened) => opened.projects())).toHaveLength(1);
});

test("`up --folder` can be run again as it was", async () => {
  tailscale.allowed = false;
  const folder = join(base, "work");
  expect((await run("up", "--folder", folder)).code).toBe(1);
  tailscale.allowed = true;
  expect((await run("up", "--folder", folder)).text).toMatch(CODE);
  expect((await run("up", "--folder", join(base, "other"))).code).toBe(2);
});

test("`up` does not restart a server that is as it should be: its undo history stays", async () => {
  await run("up");
  changed = [];
  await run("up");
  expect(changed).not.toContain("systemctl --user restart agentdesign.service");
  await fs.writeFile(join(system.release, "VERSION"), "0.2.0\n");
  await run("up");
  expect(changed).toContain("systemctl --user restart agentdesign.service");
});

test("what is in front of the address is told from the server, and from another site", async () => {
  const refusal = { jsonrpc: "2.0", error: { code: -32000, message: "invalid Host header" } };
  let page = new Response("<title>agentdesign</title>");
  const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => page });
  try {
    const { reaches } = createInstalledSystem(system.release);
    const look = () => reaches(`http://127.0.0.1:${site.port}`, 0);
    expect(await look()).toBe("yes");
    for (const [next, reached] of [
      [new Response("<h1>Just a moment...</h1>", { status: 403 }), "guarded"],
      [new Response("<h1>Sign in</h1>", { status: 401 }), "guarded"],
      [new Response(null, { status: 302, headers: { location: "/login" } }), "guarded"],
      // The server's own: the `Host` was changed on the way.
      [Response.json(refusal, { status: 403 }), "no"],
      [new Response("<h1>Welcome</h1>"), "no"],
    ] as const) {
      page = next;
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other
      expect(await look()).toBe(reached);
    }
  } finally {
    await site.stop(true);
  }
});

test("another site at the address is not taken for the server, nor a sign-in before it", async () => {
  system.reaches = () => Promise.resolve("no");
  const url = ["--url", "https://design.example.com"];
  expect((await run("up", ...url)).text).toContain("http://127.0.0.1:7431");
  expect((await run("status")).code).toBe(1);
  system.reaches = () => Promise.resolve("guarded");
  expect((await run("status")).text).toContain("asks for a sign-in of its own");
});

const isGood = (token: string) => store((opened) => opened.authenticate(token) !== null);

test("a second token of an agent says which other works, and no output repeats a token", async () => {
  await run("up");
  const first = TOKEN.exec((await run("invite", "claude", "--agent")).text)![0];
  const again = await run("invite", "claude", "--agent", "--days", "5");
  const second = TOKEN.exec(again.text)![0];
  expect(second).not.toBe(first);
  expect(again.text).not.toContain(first);
  const former = /agentdesign access revoke ([0-9a-f]{16})/.exec(again.text)?.[1] ?? "";
  expect([first, second].map(isGood)).toEqual([true, true]);
  // One by one, the same.
  const third = await run("access", "token", "claude");
  expect(third.text).toContain("claude may now: write Designs");
  expect(third.text.match(/`revoke [0-9a-f]{16}`/g)).toHaveLength(2);
  // Rotated: the former ends, and is told no more.
  await run("access", "revoke", former);
  expect([first, second].map(isGood)).toEqual([false, true]);
  const last = await run("invite", "claude", "--agent", "--read");
  expect(last.text).not.toContain(former);
  expect(last.text).toContain("claude may read the project Designs");
  const others = [await run("access", "list"), await run("status"), await run("access", "token")];
  for (const { text } of others) expect(text).not.toMatch(TOKEN);
});

test("`invite` to a second project says what the tokens of that name reach", async () => {
  await run("up");
  await run("invite", "claude", "--agent");
  await fs.mkdir(join(base, "shop"));
  await run("access", "project", "add", "Shop", join(base, "shop"));
  const { text } = await run("invite", "claude", "--agent", "--read", "--project", "Shop");
  expect(text).toContain("write Designs");
  expect(text).toContain("read Shop");
});

test("`setup-browser` writes no profile it cannot trust, and leaves none that does not load", async () => {
  system.sandboxRestricted = () => true;
  expect((await run("setup-browser")).code).toBe(1);
  expect(asRoot.at(-1)).toStartWith("rm -f /etc/apparmor.d/agentdesign-chromium");
  asRoot = [];
  system.home = join(base, "a{b,c}");
  expect((await run("setup-browser")).code).toBe(1);
  expect(asRoot).toEqual([]);
});

/** Installs `version` beside the one that runs, as `install.sh` does; `works`: whether its `up` does. */
async function released(version: string, works: boolean): Promise<void> {
  const release = join(system.home, "versions", version);
  await fs.mkdir(release, { recursive: true });
  await fs.writeFile(join(release, "VERSION"), `${version}\n`);
  const { run: real } = system;
  system.run = async (command, args, options) => {
    if (args[0] === "check-data") return ok(JSON.stringify({ newer: [] }));
    if (command !== join(system.home, "current/agentdesign")) return real(command, args, options);
    const now = await fs.readlink(join(system.home, "current"));
    changed.push(`up of ${now}`);
    return { code: now.endsWith(version) && !works ? 1 : 0, out: "", err: "" };
  };
}
const current = () => fs.readlink(join(system.home, "current"));

test("`update` to a version on the disk needs no network, and keeps what is no version", async () => {
  await fs.symlink("versions/0.1.0", join(system.home, "current"));
  await run("up");
  await released("0.0.9", true);
  await fs.mkdir(join(system.home, "versions/mine"));
  await fs.mkdir(join(system.home, "versions/0.0.8"));
  await fs.writeFile(join(system.home, "versions/0.0.8/VERSION"), "0.0.8\n");
  expect((await run("update", "0.0.9")).code).toBe(0);
  expect(await current()).toBe("versions/0.0.9");
  expect((await fs.readdir(join(system.home, "versions"))).toSorted()).toEqual([
    "0.0.9",
    "0.1.0",
    "mine",
  ]);
});

test("`update` to a version that does not start goes back by itself", async () => {
  await fs.symlink("versions/0.1.0", join(system.home, "current"));
  await run("up");
  await released("0.2.0", false);
  const { code, text } = await run("update", "0.2.0");
  expect(code).toBe(1);
  expect(text).toContain("0.1.0 runs again");
  expect(await current()).toBe("versions/0.1.0");
  // Stopped in between: what does not start is not left to try again as its files are looked at.
  expect(changed.slice(-3)).toEqual([
    "up of versions/0.2.0",
    "systemctl --user stop agentdesign.service",
    "up of versions/0.1.0",
  ]);
});

test("a mistyped command or option is said", async () => {
  expect((await run("start")).code).toBe(2);
  expect((await run("up", "--nope")).code).toBe(2);
  expect((await run("status")).text).toContain("agentdesign up");
});
