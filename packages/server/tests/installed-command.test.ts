// The command of an installed server (`installed-command.ts`), on a machine made up: what it asks of
// systemd and Tailscale, and what it says. `scripts/smoke-install.sh` has the real ones.

import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAccessStore } from "../src/access-store.ts";
import { installedCommand } from "../src/installed-command.ts";
import type { InstalledSystem, Ran } from "../src/installed-system.ts";

const NAME = "box.tail1234.ts.net";
const TOKEN = /od_(?:person|agent)_[\w-]{43}/;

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

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "agentdesign-installed-")));
  const release = join(base, ".agentdesign/versions/0.1.0");
  await fs.mkdir(release, { recursive: true });
  await fs.writeFile(join(release, "VERSION"), "0.1.0\n");
  [said, changed, served, listening] = ["", [], new Map(), new Set()];
  tailscale = { state: "Running", certificates: true, installed: true, allowed: true };
  [running, starts, lingering] = [false, true, true];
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
    reaches: () => Promise.resolve(running && starts),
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
    if (args.at(-1) === "off") served.delete(port);
    else served.set(port, { "/": { Proxy: args.at(-1) } });
    return ok();
  }
  if (line === "systemctl --user is-active agentdesign.service") return running ? ok() : failed(3);
  if (line.startsWith("loginctl show-user")) return ok(`Linger=${lingering ? "yes" : "no"}\n`);
  if (line === "systemctl --user show-environment") return ok();
  if (command === "journalctl") return ok("why it did not start");
  changed.push(line);
  if (line === "systemctl --user restart agentdesign.service") running = true;
  if (line === "systemctl --user disable --now agentdesign.service") running = false;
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

test("`up` starts the server on the tailnet, and gives its owner one token that works", async () => {
  const { code, text } = await run("up");
  expect(text).toContain(`agentdesign runs at https://${NAME}\n`);
  expect(code).toBe(0);
  expect(served.get(443)).toEqual({ "/": { Proxy: "http://127.0.0.1:7431" } });
  expect(await unit()).toContain(
    `ExecStart=${system.home}/current/node ${system.home}/current/serve.mjs ` +
      `--remote ${system.home}/data --url https://${NAME} --port 7431\n`,
  );
  const token = TOKEN.exec(text)?.[0] ?? "";
  store((opened) => {
    const identity = opened.authenticate(token);
    expect(identity?.principal).toMatchObject({ kind: "person", name: "ann" });
    const [project] = opened.projects();
    expect(project?.folder).toBe(join(base, "designs"));
    expect(identity && opened.roleOf(identity, project?.id ?? "")).toBe("write");
  });
  expect((await run("status")).code).toBe(0);

  const again = await run("up");
  expect(again.code).toBe(0);
  expect(again.text).not.toMatch(TOKEN);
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

test("Tailscale refuses the user: the command that lets it is given, and no token is lost", async () => {
  tailscale.allowed = false;
  const refused = await run("up");
  expect(refused.code).toBe(1);
  expect(refused.text).toContain("sudo tailscale set --operator=ann");
  expect(refused.text).not.toMatch(TOKEN);
  tailscale.allowed = true;
  expect((await run("up")).text).toMatch(TOKEN);
});

test("an address of one's own needs no Tailscale, is kept, and can be left", async () => {
  tailscale.installed = false;
  expect((await run("up", "--url", "http://design.example.com")).code).toBe(2);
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
  expect(text).not.toMatch(TOKEN);
  expect([...served]).toEqual([]);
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

test("`invite` gives a person and an agent what they need, and a new token gives no new right", async () => {
  expect((await run("invite", "Ann")).text).toContain("agentdesign up");
  await run("up");
  const project = store((opened) => opened.projects())[0]?.id ?? "";
  const person = await run("invite", "Bob", "--read", "--days", "5");
  expect(person.text).toContain(`https://${NAME}/projects/${project}\n`);
  const agent = await run("invite", "claude", "--agent");
  const token = TOKEN.exec(agent.text)?.[0];
  expect(agent.text).toContain(
    `claude mcp add --transport http agentdesign https://${NAME}/projects/${project}/mcp ` +
      `--header "Authorization: Bearer ${token}"`,
  );
  const roles = () => {
    const identities = [person, again].map(({ text }) => TOKEN.exec(text)?.[0] ?? "");
    return store((opened) =>
      identities.map((each) => {
        const identity = opened.authenticate(each);
        return identity && opened.roleOf(identity, project);
      }),
    );
  };
  const again = await run("invite", "Bob");
  expect(roles()).toEqual(["read", "read"]);
  expect(store((opened) => opened.principals())).toHaveLength(3);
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
  const { code, text } = await run("uninstall");
  expect(code).toBe(0);
  expect(text).toContain(join(base, "designs"));
  expect([...served]).toEqual([]);
  expect(running).toBe(false);
  expect(await fs.readdir(system.home)).toEqual(["data"]);
  expect(await fs.readFile(launcher, "utf8")).toBe("mine");
  expect(await fs.readdir(base)).toContain("designs");
});

test("a mistyped command, option or setup is said", async () => {
  expect((await run("start")).code).toBe(2);
  expect((await run("up", "--nope")).code).toBe(2);
  expect((await run("status")).text).toContain("agentdesign up");
  await fs.writeFile(join(system.home, "setup.json"), `{"url":"nope"}`);
  expect((await run("status")).text).toContain("setup.json");
});
