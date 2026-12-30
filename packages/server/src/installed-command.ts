import { connectSnippet, TOKEN_VARIABLE, withoutCodes } from "@opendesign/core";
import { DEFAULT_PORT, VISUAL_CHECKS } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  accessCommand,
  invite as inviteDevice,
  otherTokens,
  readDays,
  readLife,
  rightsOf,
} from "./access-command.ts";
import {
  ACCESS_FILE,
  type AccessStore,
  authorOf,
  checkPrincipalName,
  DEFAULT_CREDENTIAL_DAYS,
  INVITATION_MS,
  lookAtAccess,
  openAccessStore,
  type Principal,
  type Project,
  type Role,
} from "./access-store.ts";
import { errorMessage } from "./atomic-write.ts";
import {
  readSetup,
  readUnit,
  type Setup,
  UNIT,
  unitText,
  writeSetup,
  writeUnit,
} from "./installed-setup.ts";
import type { InstalledSystem, Reached } from "./installed-system.ts";
import { newerData } from "./newer-data.ts";
import { catalogueProject, checkProjectFolder } from "./project-folder.ts";
import { readPublicUrl } from "./public-url.ts";
import { closeRoutes, findRoute, openRoute } from "./tailscale.ts";

const RELEASES = "https://github.com/buildermaxi/agentdesign/releases";
const GUIDE = "https://github.com/buildermaxi/agentdesign/blob/main/docs/remote-access.md";
const AGENT_GUIDE =
  "https://github.com/buildermaxi/agentdesign/blob/main/docs/connect-an-agent.md#the-token-of-a-remote-project";

const USAGE = `Usage: agentdesign <command>

  up [--url <https URL>] [--port <port>] [--folder <folder>]
                    Starts the server in the background, now and with the machine, and gives it an
                    address. Again, it repairs or changes that. Without --url: a private address of
                    your tailnet, through Tailscale. With it: a public address of yours,
                    through Cloudflare Tunnel.
                    --folder is where the first designs go (default ~/designs).
                    --tailscale goes back from --url to Tailscale.
  status [--json]   Whether it runs, where, whether it can save, whether visual checks can run, and
                    what repairs each. --json: the same for a program, without your addresses,
                    folders and names, so it can be shared.
  invite <name> [--read] [--project <project>] [--expires <5m, 24h, 3d>] [--days <days>]
                    A link and a code that sign in one device of a person, once, within 5 minutes or
                    --expires. The device stays signed in for --days (default ${DEFAULT_CREDENTIAL_DAYS}). Again for
                    another device.
  invite <name> --agent [--read] [--project <project>] [--days <days>]
                    How to connect an agent, and its token, shown once. Again, one more token.
  access <command>  Projects, people, agents, devices and tokens, one by one (\`agentdesign access --help\`).
  setup-browser     Installs what the visual checks need: ${VISUAL_CHECKS.slice(0, 3).join(", ")},
                    ${VISUAL_CHECKS.slice(3).join(", ")}. Asks for your password.
                    Without it, designs still open, change and save.
  update [<version>]
                    Installs the latest release, or that one, and restarts the server. One that does
                    not start is left for the one before, unless that one cannot read what it wrote.
  uninstall         Removes the server and this command. Your designs and accesses stay.
  serve <folder>    The server for the programs of this machine alone, in this terminal.
  mcp               The bridge of an agent that only speaks stdio.

${GUIDE}`;

/** Asks a version which files of the data there is are of a newer one, that it cannot read. */
const CHECK_DATA = "check-data";

/** How long a server may take to answer once started. */
const START_MS = 20_000;
/** How long its address may take: Tailscale asks for the certificate at the first request. */
const REACH_MS = 45_000;
/** What systemd, AppArmor and a shell all read as it is. */
const PLAIN_PATH = /^\/[\p{L}\p{N}_/.@+-]+$/u;

/** What was asked cannot be, or did not work: told as it is, with no stack. */
class Stop extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

/** Runs one command line of an installed agentdesign, and gives the exit code. */
export async function installedCommand(
  args: readonly string[],
  system: InstalledSystem,
): Promise<number> {
  const [command = "help", ...rest] = args;
  try {
    switch (command) {
      case "up":
        await up(system, rest);
        return 0;
      case "status":
        return await status(system, options(rest, { json: { type: "boolean" } }, 0).values);
      case "invite":
        await invite(system, rest);
        return 0;
      case "access":
        return await accessCommand(
          rest.includes("--help") || rest.includes("-h") ? ["--help"] : [dataOf(system), ...rest],
          system,
          system.home,
        );
      case "setup-browser":
        options(rest, {}, 0);
        await setupBrowser(system);
        return 0;
      case "update":
        await update(system, options(rest, {}, 1).positionals[0]);
        return 0;
      case CHECK_DATA:
        // For the `update` of another version: not a command of a person.
        options(rest, {}, 0);
        system.say(JSON.stringify({ newer: await newerData(dataOf(system)) }));
        return 0;
      case "uninstall":
        options(rest, {}, 0);
        await uninstall(system);
        return 0;
      case "--version":
      case "version":
        system.say(await versionOf(system));
        return 0;
      case "help":
      case "--help":
      case "-h":
        system.say(USAGE);
        return 0;
      default:
        throw new Stop(`Unknown command \`${command}\`.\n${USAGE}`, 2);
    }
  } catch (error) {
    system.fail(withoutCodes(`agentdesign ${command}: ${errorMessage(error)}`));
    return error instanceof Stop ? error.code : 1;
  }
}

async function up(system: InstalledSystem, args: readonly string[]): Promise<void> {
  const { values } = options(
    args,
    {
      url: { type: "string" },
      port: { type: "string" },
      folder: { type: "string" },
      tailscale: { type: "boolean" },
    },
    0,
  );
  const { home, user, run, say } = system;
  checkPlace(system);
  if (values.url !== undefined && values.tailscale === true) {
    throw new Stop("Give `--url` or `--tailscale`, not both.", 2);
  }
  if ((await run("systemctl", ["--user", "show-environment"])).code !== 0) {
    throw new Stop(
      "The server runs under systemd, and `systemctl --user` does not answer. Sign in to the machine as " +
        `${user.name} itself (over SSH, not with \`sudo\`), or see ${GUIDE}#other-machines.`,
    );
  }
  const unit = await readUnit(system);
  if (unit?.ours === false) {
    throw new Stop(`${unit.path} is there and is not agentdesign's: move it, or remove it.`);
  }
  const before = await readSetup(system);
  const port = portOf(values.port) ?? before?.port ?? DEFAULT_PORT;

  // Asked before anything changes: what is missing is said on a machine left as it was.
  const active = (await run("systemctl", ["--user", "is-active", UNIT])).code === 0;
  if (!(active && before?.port === port) && (await system.listens("127.0.0.1", port))) {
    throw new Stop(
      `Another program uses the port ${port} (the agentdesign app, perhaps): close it, or give another ` +
        "with `--port`.",
    );
  }
  const { url, httpsPort } = await addressOf(system, values, before, port);

  const project = await firstProject(system, values.folder);
  const sees = await installBrowser(system);

  const version = await versionOf(system);
  const known = before?.ports ?? [];
  const setup: Setup = {
    url,
    port,
    httpsPort,
    // Those of before too, until their addresses ended: cut short, the next `up` still knows them.
    ports: httpsPort === null ? known : [...new Set([...known, port])],
    started: null,
    welcomed: before?.welcomed ?? false,
  };
  const text = unitText(home, setup);
  // Restarted, it loses the undo history and what agents have not committed: only if it must be.
  const asItShould =
    active &&
    unit?.text === text &&
    before?.started === version &&
    before.url === url &&
    (await system.serves(port, url, 0));
  if (asItShould) setup.started = version;
  await writeSetup(system, setup);
  await writeUnit(system, text);
  await systemctl(system, "daemon-reload");
  await systemctl(system, "enable", UNIT);
  if (!asItShould) {
    say(`Starting the server for ${url}`);
    await systemctl(system, "restart", UNIT);
  }
  await linger(system);
  if (!(await system.serves(port, url, START_MS))) {
    const log = await run("journalctl", ["--user", "-u", UNIT, "-n", "15", "--no-pager"]);
    throw new Stop(`The server did not start. Its log:\n${log.out}`);
  }
  setup.started = version;
  await writeSetup(system, setup);
  if (httpsPort !== null && !(await openRoute(run, port, httpsPort))) {
    throw new Stop(
      "Tailscale did not take the address. If it says access is denied, let your user change it, once: " +
        `\`sudo tailscale set --operator=${user.name}\`. Then run \`agentdesign up\` again.`,
    );
  }
  const left = await closeRoutes(run, setup.ports, httpsPort);
  if (left === undefined) {
    setup.ports = httpsPort === null ? [] : [port];
    await writeSetup(system, setup);
  }
  const reached = await system.reaches(url, REACH_MS);

  say(`\nagentdesign runs at ${url}`);
  if (left !== undefined) say(left);
  if (reached !== "yes") say(notReached(setup, reached));
  if (!sees) say(`Designs open and save, but the visual checks ${BLIND}`);
  const place = httpsPort === null ? "any device" : "any device of your tailnet";
  const first = setup.welcomed ? undefined : firstInvitation(system, project, url);
  if (first === undefined) {
    say("\nThe accesses are as they were. Another: `agentdesign invite <name>`.");
    if (!withStore(system, someoneSignsIn)) {
      say(`No one is signed in: \`agentdesign invite ${ownerOf(system)}\` gives a code.`);
    }
  } else {
    say(`Sign in from ${place}.\n\n${first}\n`);
    say(`Too late, or another device: \`agentdesign invite ${ownerOf(system)}\`.`);
    say("Then connect an agent: `agentdesign invite claude --agent`.");
  }
  if (!setup.welcomed) await writeSetup(system, { ...setup, welcomed: true });
}

/** Refuses root, and a folder whose name systemd or AppArmor would read as something else. */
function checkPlace({ home, user }: InstalledSystem): void {
  if (user.root) throw new Stop(ROOT);
  if (PLAIN_PATH.test(home)) return;
  throw new Stop(`${home} has a character systemd reads otherwise: install it in another folder.`);
}

const ownerOf = ({ user }: InstalledSystem) =>
  checkPrincipalName(user.name) === undefined ? user.name : "Owner";

/** Invites the first person, unless someone was given an access already. */
function firstInvitation(system: InstalledSystem, project: Project, url: string) {
  return withStore(system, (store) => {
    if (store.principals().length > 0) return undefined;
    const owner = principal(store, "person", ownerOf(system));
    giveRole(store, owner, project, undefined);
    const lasts = { lifeMs: INVITATION_MS, days: DEFAULT_CREDENTIAL_DAYS };
    return inviteDevice(store, owner, project, url, lasts);
  });
}

/** The address the server will have: the one asked, the one it had, or one of the tailnet. */
async function addressOf(
  { run, listens }: InstalledSystem,
  asked: { url?: string; tailscale?: boolean },
  before: Setup | undefined,
  port: number,
): Promise<Pick<Setup, "url" | "httpsPort">> {
  const own = asked.url ?? (before?.httpsPort === null ? before.url : undefined);
  if (own !== undefined && asked.tailscale !== true) {
    const url = readPublicUrl(own);
    if (typeof url === "string") throw new Stop(url, 2);
    return { url: url.origin, httpsPort: null };
  }
  // One that was given is kept, whatever port the server listens on now: people have its address.
  const route = await findRoute(run, [...(before?.ports ?? []), port], listens);
  if (!route.ok) throw new Stop(route.message);
  return { url: route.url, httpsPort: route.httpsPort };
}

const ROOT =
  "Not as root: Chromium's sandbox refuses it, and the server needs no such right. Make a user for it, " +
  "then install and run agentdesign as that user:\n\n" +
  "  adduser design && usermod -aG sudo design && loginctl enable-linger design && su - design\n";

function notReached({ url, port, httpsPort }: Setup, reached: Exclude<Reached, "yes">): string {
  if (reached === "guarded") {
    return (
      "Something in front of it asks for a sign-in of its own, which the app and agents cannot pass: " +
      "remove it, as agentdesign signs people in itself."
    );
  }
  return httpsPort === null
    ? `It does not answer there yet, or something else does: lead ${url} to http://127.0.0.1:${port} in ` +
        `your tunnel, with the \`Host\` left as it is (${GUIDE}#cloudflare-tunnel).`
    : "It does not answer there yet. A first certificate can take a minute: `agentdesign status` says when it does.";
}

/** The project a first `up` makes, or the one there is. */
async function firstProject(system: InstalledSystem, asked: string | undefined): Promise<Project> {
  const data = dataOf(system);
  const store = openAccessStore(data, { create: true });
  try {
    const known = store.projects();
    if (known[0] !== undefined) {
      if (asked === undefined) return known[0];
      const there = await fs.realpath(asked).catch(() => undefined);
      const same = known.find((project) => project.folder === there);
      if (same !== undefined) return same;
      throw new Stop(
        "`--folder` is for the first time. Another folder is another project: " +
          `\`agentdesign access project add <name> ${asked}\`.`,
        2,
      );
    }
    const folder = asked === undefined ? join(system.user.home, "designs") : resolve(asked);
    await fs.mkdir(folder, { recursive: true });
    const checked = await checkProjectFolder(folder, system.home, []);
    if (!checked.ok) throw new Stop(checked.message);
    const project = store.addProject("Designs", checked.folder);
    await catalogueProject(store, project);
    system.say(`The designs are in ${checked.folder}`);
    return project;
  } finally {
    store.close();
  }
}

/** What the visual checks need, when the browser does not start. */
const BLIND =
  `do not run (${VISUAL_CHECKS.join(", ")}): ` +
  "`agentdesign setup-browser` installs what they need, and asks for your password.";

/** The browser of the visual checks, and whether it starts. Without it all the rest works. */
async function installBrowser(system: InstalledSystem): Promise<boolean> {
  const { run, release, say } = system;
  if ((await system.checkBrowser()) === undefined) return true;
  say("Installing the browser of the visual checks");
  const cli = join(release, "node_modules/playwright-core/cli.js");
  const args = [cli, "install", "--only-shell", "chromium"];
  const installed = await run(join(release, "node"), args, { show: true });
  return installed.code === 0 && (await system.checkBrowser()) === undefined;
}

async function setupBrowser(system: InstalledSystem): Promise<void> {
  const { run, release, home, say } = system;
  checkPlace(system);
  const node = join(release, "node");
  const cli = join(release, "node_modules/playwright-core/cli.js");
  const install = await run(node, [cli, "install", "--only-shell", "chromium"], { show: true });
  if (install.code !== 0) throw new Stop("The browser was not downloaded.");
  if (system.sandboxRestricted()) {
    say("Letting the programs of agentdesign's browser folder make the sandbox Ubuntu restricts");
    const profile = profileOf(system);
    // What `sudo` runs is fixed: the profile goes through its input, never through a shell.
    const input = apparmorText(home, basename(profile));
    const wrote = await run("sudo", ["tee", profile], { show: true, input });
    const loaded =
      wrote.code === 0 &&
      (await run("sudo", ["apparmor_parser", "-r", profile], { show: true })).code === 0;
    if (!loaded) {
      // Left there, the machine would try it again each time it starts.
      await run("sudo", ["rm", "-f", profile], { show: true });
      throw new Stop(`AppArmor did not take the profile ${profile}: it is removed.`);
    }
  }
  if ((await system.checkBrowser()) !== undefined) {
    say("Installing the system libraries the browser needs");
    // It asks for the password itself. On a system it does not know, it says so.
    await run(node, [cli, "install-deps", "chromium-headless-shell"], { show: true });
  }
  const missing = await system.checkBrowser();
  if (missing !== undefined) throw new Stop(`The browser still does not start: ${missing}`);
  say(`The browser starts: the visual checks run (${VISUAL_CHECKS.join(", ")}).`);
}

/** One for each user: their browsers are not in the same folder. */
const profileOf = ({ user }: InstalledSystem) =>
  `/etc/apparmor.d/agentdesign-chromium-${user.name.replaceAll(/[^\w-]/g, "_")}`;

const apparmorText = (
  home: string,
  name: string,
) => `# Lets the browser of agentdesign's screenshots make its sandbox. Written by \`agentdesign setup-browser\`.
abi <abi/4.0>,
include <tunables/global>

profile ${name} ${home}/browsers/**/{chrome-headless-shell,headless_shell} flags=(unconfined) {
  userns,
}
`;

/** Has the server start with the machine and stay once the person signs out. */
async function linger({ run, user, say }: InstalledSystem): Promise<void> {
  if ((await lingers({ run, user })) === true) return;
  await run("loginctl", ["--no-ask-password", "enable-linger"]);
  if ((await lingers({ run, user })) === true) return;
  say(
    "The server stops when you sign out of this machine. To keep it, once: " +
      `\`sudo loginctl enable-linger ${user.name}\`.`,
  );
}

/** Whether the server starts with the machine, or `undefined` when the machine does not say. */
async function lingers({
  run,
  user,
}: Pick<InstalledSystem, "run" | "user">): Promise<boolean | undefined> {
  const { out, err } = await run("loginctl", ["show-user", user.name, "--property=Linger"]);
  // With no session of theirs, as in a shell of `su`, it fails, and says so.
  if (err.includes("not logged in or lingering")) return false;
  const said = /^Linger=(yes|no)$/.exec(out.trim())?.[1];
  return said === undefined ? undefined : said === "yes";
}

/** What systemd says of the service: whether it `is-active` or `is-enabled`; `undefined` when nothing. */
async function serviceIs(
  { run }: InstalledSystem,
  asked: "is-active" | "is-enabled",
): Promise<boolean | undefined> {
  const { code, out } = await run("systemctl", ["--user", asked, UNIT]);
  if (code === 0) return true;
  return out.trim() === "" ? undefined : false;
}

/**
 * What a look at one thing found. `failed`: it was seen not to work. `unknown`: it was looked at, and
 * what is there cannot be seen from here. `skipped`: what it needs failed, so nothing is said of it.
 */
type Result = "ok" | "failed" | "unknown" | "skipped";
/** How each is shown to a person. */
const MARKS: Readonly<Record<Result, string>> = {
  ok: "ok",
  failed: "NO",
  unknown: "??",
  skipped: "--",
};

type Check = {
  /** Its name in `--json`: programs may rely on it. */
  check: "service" | "server" | "address" | "starts-with-machine" | "saves" | "visual-checks";
  /** For the person at the machine alone: it may hold an address or a folder. */
  label: string;
  detail?: string;
  result: Result;
  /** Why it is not `ok` and the one thing to do. They are shared: nothing that says which machine it is. */
  reason?: string;
  repair?: string;
};

const NEEDS_SERVER = "Nothing to see while the server does not answer.";

/** Says how the server is, and gives the exit code: 1 when something failed. */
async function status(
  system: InstalledSystem,
  { json = false }: { json?: boolean },
): Promise<number> {
  const { say } = system;
  // A version that lost its number is one to look at all the same.
  const version = await versionOf(system).catch(() => null);
  const setup = await readSetup(system);
  const checks = setup === undefined ? NOT_SET_UP : await lookAtAll(system, setup);
  const has = (result: Result) => checks.some((each) => each.result === result);
  const result = has("failed") ? "failed" : has("unknown") ? "unknown" : "ok";
  if (json) {
    const at = new Date().toISOString();
    const shared = checks.map(({ check, result: found, reason, repair }) => ({
      check,
      result: found,
      reason,
      repair,
    }));
    say(JSON.stringify({ version, at, result, checks: shared }, null, 2));
  } else {
    say(`agentdesign${version === null ? ", of a version that is not known" : ` ${version}`}`);
    if (setup === undefined) say("Not set up yet: `agentdesign up`.");
    else {
      for (const { label, detail, result: found, reason, repair } of checks) {
        const more = detail ?? [reason, repair].filter((text) => text !== undefined).join(" ");
        say(`  ${MARKS[found]}  ${label}${more === "" ? "" : `\n      ${more}`}`);
      }
    }
  }
  return result === "failed" ? 1 : 0;
}

const NOT_SET_UP: readonly Check[] = [
  {
    check: "service",
    label: "Service",
    result: "failed",
    reason: "It is not set up yet.",
    repair: "`agentdesign up`",
  },
  ...(["server", "address", "starts-with-machine", "saves", "visual-checks"] as const).map(
    (check): Check => ({
      check,
      label: check,
      result: "skipped",
      reason: "Not looked at: nothing is set up yet.",
    }),
  ),
];

/** Each thing that must work, in the order one needs the other: the first that failed is to repair first. */
async function lookAtAll(system: InstalledSystem, setup: Setup): Promise<Check[]> {
  const { url, port } = setup;
  const serves = await system.serves(port, url, 0);
  /** What works by itself, and still does nothing for anyone with no server. */
  const served = serves
    ? ({ result: "ok" } as const)
    : ({ result: "skipped", reason: NEEDS_SERVER } as const);
  const [active, address, starts, unsaved, blind] = await Promise.all([
    serviceIs(system, "is-active"),
    serves ? lookAtAddress(system, setup) : served,
    lookAtStart(system),
    whyUnsaved(system),
    system.checkBrowser(),
  ]);
  return [
    {
      check: "service",
      label: `Service ${UNIT}`,
      ...(active === true
        ? { result: "ok" }
        : active === undefined
          ? { result: "unknown", reason: NO_SYSTEMD }
          : { result: "failed", reason: "It does not run.", repair: "`agentdesign up`" }),
    },
    {
      check: "server",
      label: `Server on 127.0.0.1:${port}`,
      ...(serves
        ? { result: "ok" }
        : {
            result: "failed",
            reason: "It does not answer on this machine.",
            repair: "`agentdesign up`",
            detail: `\`agentdesign up\` starts it. Its log: \`journalctl --user -u ${UNIT}\`.`,
          }),
    },
    {
      check: "address",
      label: `Address ${url}`,
      ...address,
    },
    {
      check: "starts-with-machine",
      label: "Starts with the machine",
      ...starts,
    },
    {
      check: "saves",
      label: "Designs open and save",
      ...(unsaved === undefined
        ? served
        : {
            result: "failed",
            reason: "The server cannot read and write all that it needs.",
            repair: "`agentdesign status`, on the machine, names what to repair.",
            detail: unsaved,
          }),
    },
    {
      check: "visual-checks",
      label: "Visual checks",
      ...(blind === undefined
        ? served
        : {
            result: "failed",
            reason: "Their browser does not start.",
            repair: "`agentdesign setup-browser`",
            detail: `They ${BLIND}`,
          }),
    },
  ];
}

type Found = Omit<Check, "check" | "label">;

const NO_SYSTEMD = "`systemctl --user` does not say.";

/** Started with the machine, and kept once its user signs out: it takes both. */
async function lookAtStart(system: InstalledSystem): Promise<Found> {
  const [enabled, kept] = await Promise.all([serviceIs(system, "is-enabled"), lingers(system)]);
  if (enabled === false) {
    return {
      result: "failed",
      reason: "The service is not to start with the machine.",
      repair: "`agentdesign up`",
    };
  }
  if (kept === false) {
    return {
      result: "failed",
      reason: "It stops when its user signs out.",
      repair: "`sudo loginctl enable-linger $USER`",
      detail: `\`sudo loginctl enable-linger ${system.user.name}\`.`,
    };
  }
  if (enabled === undefined) return { result: "unknown", reason: NO_SYSTEMD };
  return kept === undefined
    ? { result: "unknown", reason: "`loginctl` does not say." }
    : { result: "ok" };
}

async function lookAtAddress(system: InstalledSystem, setup: Setup): Promise<Found> {
  const reached = await system.reaches(setup.url, 5000);
  if (reached === "yes") return { result: "ok" };
  if (reached === "guarded") {
    return {
      result: "unknown",
      reason: "Something in front of it asks for its own sign-in, so the server was not seen.",
      repair: "Remove the sign-in that is in front of the address.",
      detail: notReached(setup, reached),
    };
  }
  const failed = { result: "failed", reason: "It does not lead to the server." } as const;
  const detail = notReached(setup, reached);
  if (setup.httpsPort === null) {
    return { ...failed, repair: "Lead it to the server in your tunnel, with its `Host`.", detail };
  }
  const { code } = await system.run("tailscale", ["status"]);
  if (code !== 0) {
    const [reason, repair] =
      code === 127
        ? ["Tailscale is not installed.", "Install Tailscale, then `agentdesign up`."]
        : ["Tailscale is not connected.", "`sudo tailscale up`"];
    return { ...failed, reason, repair };
  }
  return { ...failed, repair: "Wait a minute for its certificate, then `agentdesign up`.", detail };
}

/** Why the designs of a project cannot be written, or `undefined`. It is the server's user who asks. */
async function whyUnsaved(system: InstalledSystem): Promise<string | undefined> {
  let projects: Project[];
  try {
    projects = withStore(system, (store) => store.projects());
  } catch (error) {
    return errorMessage(error);
  }
  const { R_OK, W_OK, X_OK } = fs.constants;
  const folders = [dataOf(system), ...projects.map(({ folder }) => folder)];
  const refused = await Promise.all(
    folders.map((folder) =>
      fs.access(folder, R_OK | W_OK | X_OK).then(
        () => [],
        (error: unknown) => [errorMessage(error)],
      ),
    ),
  );
  const why = refused.flat();
  return why.length === 0 ? undefined : `This user must be able to write there: ${why.join("; ")}`;
}

async function invite(system: InstalledSystem, args: readonly string[]): Promise<void> {
  const { values, positionals } = options(
    args,
    {
      agent: { type: "boolean" },
      read: { type: "boolean" },
      project: { type: "string" },
      days: { type: "string" },
      expires: { type: "string" },
    },
    1,
  );
  const [name] = positionals;
  if (name === undefined) throw new Stop("Say who: `agentdesign invite <name>`.", 2);
  const refused = checkPrincipalName(name);
  if (refused !== undefined) throw new Stop(refused, 2);
  const days = readDays(values.days);
  if (typeof days === "string") throw new Stop(days, 2);
  if (values.agent === true && values.expires !== undefined) {
    throw new Stop("`--expires` is for the code of a person: an agent's token has `--days`.", 2);
  }
  const lifeMs = readLife(values.expires);
  if (typeof lifeMs === "string") throw new Stop(lifeMs, 2);
  const setup = await readSetup(system);
  if (setup === undefined) throw new Stop("There is no server yet: run `agentdesign up` first.");
  withStore(system, (store) => {
    const project = projectAsked(store, values.project);
    const kind = values.agent === true ? "agent" : "person";
    const who = principal(store, kind, name);
    const role = giveRole(store, who, project, values.read === true ? "read" : undefined);
    if (kind === "person") {
      const text = inviteDevice(store, who, project, setup.url, { lifeMs, days });
      return system.say(`${text}\n${rightsOf(store, who)}`);
    }
    const { id, token, expiresAt } = store.issue(who.id, days);
    const until = new Date(expiresAt).toISOString().slice(0, 10);
    const at = { url: `${setup.url}/projects/${project.id}/mcp`, bridge: "" };
    system.say(
      [
        `The agent ${name} may ${role} the project ${project.name}, until ${until}. Its changes are signed ` +
          `\`${authorOf(who)}\`.`,
        rightsOf(store, who),
        "",
        "Where the agent runs, for Claude Code:",
        "",
        `  ${connectSnippet("claude-code", "http", at)}`,
        "",
        "For Codex:",
        "",
        `  ${connectSnippet("codex", "http", at)}`,
        "",
        `For any other: the MCP server ${at.url}, with the header \`Authorization: Bearer <token>\`.`,
        `These have no secret. The token is read from the variable ${TOKEN_VARIABLE}, there: ${AGENT_GUIDE}`,
        "",
        `The token ${id}, to give apart from the rest, as a password. It is not shown again:`,
        "",
        `  ${token}`,
        "",
        ...otherTokens(store, who, id, "agentdesign access revoke"),
      ]
        .join("\n")
        .trimEnd(),
    );
  });
}

function projectAsked(store: AccessStore, asked: string | undefined): Project {
  const all = store.projects();
  const found = all.filter(({ id, name }) => asked === undefined || id === asked || name === asked);
  const [only] = found;
  if (only !== undefined && found.length === 1) return only;
  const names = all.map(({ id, name }) => `${name} (${id})`).join(", ");
  throw new Stop(
    all.length === 0
      ? "There is no project: `agentdesign access project add <name> <folder>`."
      : `Say which project, with \`--project\`: ${names}.`,
    2,
  );
}

/** The one of that name, or a new one. */
function principal(store: AccessStore, kind: Principal["kind"], name: string): Principal {
  const known = store.principals().filter((each) => each.kind === kind && each.name === name);
  if (known.length > 1) {
    const by = kind === "agent" ? "token <ID>" : "invite <ID> <project>";
    throw new Stop(`Several have the name ${name}: use \`agentdesign access ${by}\`.`);
  }
  return known[0] ?? store.addPrincipal(kind, name);
}

/**
 * Lets `who` reach `project`, and says how. With no role `asked`, what they could do there stays: one
 * invited again can do no more than before. Else they can write.
 */
function giveRole(
  store: AccessStore,
  who: Principal,
  project: Project,
  asked: Role | undefined,
): Role {
  const had = store
    .grants()
    .find((g) => g.principalId === who.id && g.projectId === project.id)?.role;
  const role = asked ?? had ?? "write";
  if (role !== had) store.grant(who.id, project.id, role);
  return role;
}

/** Whether a person has a device, or a token, that is still valid. */
function someoneSignsIn(store: AccessStore): boolean {
  const people = new Set(
    store.principals().flatMap(({ id, kind }) => (kind === "person" ? [id] : [])),
  );
  return store
    .credentials()
    .some((c) => people.has(c.principalId) && c.revokedAt === null && c.expiresAt > Date.now());
}

async function update(system: InstalledSystem, version: string | undefined): Promise<void> {
  const { home, release, run, say } = system;
  if (version !== undefined && !/^\d+\.\d+\.\d+[\w.-]*$/.test(version)) {
    throw new Stop(`\`${version}\` is not a version, such as 0.2.0.`, 2);
  }
  const versions = join(home, "versions");
  const current = () => fs.realpath(join(home, "current")).catch(() => release);
  const was = await current();
  mustSeeAccess(dataOf(system));
  // What the version that ran did not read either is no reason to stay with it.
  const known = new Set((await newerThan(system, was)) ?? []);
  if (version !== undefined && (await isVersion(join(versions, version)))) {
    await switchTo(home, version);
  } else {
    await download(system, version);
  }
  const now = await current();
  const former = basename(release);
  if ((await readSetup(system)) !== undefined) {
    const lost =
      now === was ? [] : (await newerThan(system, now))?.filter((path) => !known.has(path));
    if (lost === undefined || lost.length > 0) {
      await switchTo(home, basename(was));
      const why =
        lost === undefined
          ? `${basename(now)} does not say whether it reads the designs and accesses there are.`
          : `${basename(now)} does not read what a newer version wrote:\n${listed(lost)}`;
      throw new Stop(`${why}\nNothing changed: ${basename(was)} stays. ${GO_BACK}`);
    }
    // The new version sets itself up: its browser and its service may differ.
    const start = async () =>
      (await run(join(home, "current/agentdesign"), ["up"], { show: true })).code === 0;
    if (!(await start())) {
      if (now === release) throw new Stop(`${former} did not start.`);
      await goBack(system, basename(now), known, start);
    }
  }
  const old = (await fs.readdir(versions))
    .map((name) => join(versions, name))
    .filter((path) => path !== now && path !== release);
  // What has no `VERSION` was not put there by an install.
  await Promise.all(
    old.map(async (path) => {
      if (await isVersion(path)) await fs.rm(path, { recursive: true, force: true });
    }),
  );
  if (now !== release) say(`${former} is kept, to go back: \`agentdesign update ${former}\`.`);
}

/**
 * Stops an update while the accesses cannot be looked at. A server that runs has them open and goes on, but
 * none could start again, of any version: what cannot be known is no reason to try.
 */
function mustSeeAccess(data: string): void {
  try {
    lookAtAccess(data);
  } catch (error) {
    const file = join(data, ACCESS_FILE);
    throw new Stop(
      `${file} cannot be looked at (${errorMessage(error)}), and no version starts without it.\n` +
        "Nothing was downloaded or changed: a server that runs goes on. Make it your user's to read and write, " +
        `then update again: \`chmod 700 ${data} && chmod 600 ${file}*\`, after \`sudo chown -R $USER ${data}\` ` +
        `if it is another's. If it is damaged, put a backup back: ${GUIDE}#put-a-backup-back.`,
    );
  }
}

/**
 * Goes back to the version that runs this from `failed`, which did not start, and always throws, to say how it
 * went. What `failed` wrote meanwhile may be of a newer format: this version then does not run on it,
 * where some designs would be missing, or all accesses. `known`: what it did not read before.
 */
async function goBack(
  system: InstalledSystem,
  failed: string,
  known: ReadonlySet<string>,
  start: () => Promise<boolean>,
): Promise<never> {
  const { home, release, run, say } = system;
  const former = basename(release);
  // systemd starts it again and again, and it may write each time: not while its files are looked at.
  const { code } = await run("systemctl", ["--user", "stop", UNIT]);
  const newer = await newerData(dataOf(system));
  const lost = newer.filter((path) => !known.has(path));
  if (lost.length > 0) {
    const own = join(release, "agentdesign");
    throw new Stop(
      `${failed} did not start, and ${former} does not read what it wrote:\n${listed(lost)}\n` +
        `${code === 0 ? "The server is stopped" : `Stop the server: \`systemctl --user stop ${UNIT}\``}, and ` +
        `nothing was removed. When there is a version that repairs it: \`${own} update\`. ${GO_BACK} ` +
        `Then: \`${own} update ${former}\`.`,
    );
  }
  say(`${failed} did not start. Going back to ${former}.`);
  await switchTo(home, former);
  throw new Stop(
    (await start())
      ? `${former} runs again. ${failed} stays on the disk: \`agentdesign update ${failed}\` tries it again.`
      : `${former} did not start either: what it says is above.`,
  );
}

const GO_BACK = `To go back, put back the backup made before the update: ${GUIDE}#put-a-backup-back.`;
const listed = (paths: readonly string[]) => paths.map((path) => `  ${path}`).join("\n");

/** What `newerData` gives in the version at `path`, or `undefined` when it does not say. */
async function newerThan(system: InstalledSystem, path: string): Promise<string[] | undefined> {
  if (path === system.release) return newerData(dataOf(system));
  const { code, out } = await system.run(join(path, "agentdesign"), [CHECK_DATA]);
  if (code !== 0) return undefined;
  try {
    const { newer } = JSON.parse(out) as { newer?: unknown };
    return Array.isArray(newer) && newer.every((each) => typeof each === "string")
      ? newer
      : undefined;
  } catch {
    return undefined;
  }
}

const isVersion = (release: string) =>
  fs.access(join(release, "VERSION")).then(
    () => true,
    () => false,
  );

/** Has `current` lead to `version`, which is on the disk. There is always one it leads to. */
async function switchTo(home: string, version: string): Promise<void> {
  const link = join(home, `.current-${process.pid}`);
  await fs.rm(link, { force: true });
  await fs.symlink(`versions/${version}`, link);
  await fs.rename(link, join(home, "current"));
}

/** Installs a release as its own `install.sh` does. */
async function download({ home, run }: InstalledSystem, version: string | undefined) {
  const releases = process.env.AGENTDESIGN_RELEASES_URL ?? RELEASES;
  const from =
    version === undefined ? `${releases}/latest/download` : `${releases}/download/v${version}`;
  const response = await fetch(`${from}/install.sh`);
  if (!response.ok) throw new Stop(`${from}/install.sh answered ${response.status}.`);
  const folder = await fs.mkdtemp(join(tmpdir(), "agentdesign-update-"));
  try {
    const script = join(folder, "install.sh");
    await fs.writeFile(script, await response.text());
    const env = [`AGENTDESIGN_HOME=${home}`, `AGENTDESIGN_VERSION=${version ?? ""}`];
    const installed = await run("env", [...env, "sh", script], { show: true });
    if (installed.code !== 0) throw new Stop("Nothing changed: the former version still runs.");
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

/** Stops at the first thing that does not end, with the program still there to run it again. */
async function uninstall(system: InstalledSystem): Promise<void> {
  const { home, run, say } = system;
  const again = "Nothing is removed yet: run `agentdesign uninstall` again then.";
  const setup = await readSetup(system);
  const unit = await readUnit(system);
  if (unit?.ours === true) {
    const stopped = await run("systemctl", ["--user", "disable", "--now", UNIT]);
    if (stopped.code !== 0) {
      throw new Stop(`The server was not stopped: ${stopped.err.trim()}\n${again}`);
    }
  }
  const left = await closeRoutes(run, setup?.ports ?? []);
  if (left !== undefined) throw new Stop(`The server is stopped. ${left}\n${again}`);
  if (unit?.ours === true) {
    await fs.rm(unit.path);
    await run("systemctl", ["--user", "daemon-reload"]);
  }
  const projects = await fs
    .access(join(dataOf(system), "access.sqlite"))
    .then(() => withStore(system, (store) => store.projects()))
    .catch(() => []);
  // Where `install.sh` put the command.
  const launcher = (await fs.readFile(join(home, "command"), "utf8").catch(() => "")).trim();
  if (launcher !== "") {
    const target = await fs.readlink(launcher).catch(() => null);
    if (target === join(home, "current/agentdesign")) await fs.rm(launcher);
  }
  await Promise.all(
    ["versions", "current", "browsers", "command", "setup.json"].map((name) =>
      fs.rm(join(home, name), { recursive: true, force: true }),
    ),
  );
  say("agentdesign is removed. What stays, to delete by hand once you no longer need it:");
  say(`  ${dataOf(system)}: the accesses, and the images of the designs`);
  for (const { folder } of projects) say(`  ${folder}: designs`);
  if (system.sandboxRestricted()) say(`  ${profileOf(system)}, if you ran setup-browser`);
}

const dataOf = ({ home }: InstalledSystem) => join(home, "data");
const versionOf = async ({ release }: InstalledSystem) =>
  (await fs.readFile(join(release, "VERSION"), "utf8")).trim();

function withStore<T>(system: InstalledSystem, use: (store: AccessStore) => T): T {
  const store = openAccessStore(dataOf(system));
  try {
    return use(store);
  } finally {
    store.close();
  }
}

async function systemctl({ run }: InstalledSystem, ...args: string[]): Promise<void> {
  const { code, err } = await run("systemctl", ["--user", ...args]);
  if (code !== 0) throw new Stop(`\`systemctl --user ${args.join(" ")}\` failed: ${err.trim()}`);
}

function portOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const port = Number(given);
  if (/^\d{1,5}$/.test(given) && port >= 1024 && port <= 65_535) return port;
  throw new Stop(`\`--port\` is a number from 1024 to 65535; got ${given}.`, 2);
}

type OptionTypes = Record<string, { type: "string" | "boolean" }>;

/** The options of a command, and `most` words beside them at most. */
function options<const T extends OptionTypes>(args: readonly string[], types: T, most: number) {
  try {
    const read = parseArgs({
      args: [...args],
      options: types,
      allowPositionals: true,
      strict: true,
    });
    if (read.positionals.length <= most) return read;
  } catch (error) {
    throw new Stop(`${errorMessage(error)}\n${USAGE}`, 2);
  }
  throw new Stop(`Too many words.\n${USAGE}`, 2);
}
