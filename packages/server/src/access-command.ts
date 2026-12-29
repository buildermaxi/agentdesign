import { formatCode, invitationLink, withoutCodes } from "@opendesign/core";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  type AccessStore,
  authorOf,
  checkPrincipalName,
  type Credential,
  DEFAULT_CREDENTIAL_DAYS,
  INVITATION_MS,
  MAX_CREDENTIAL_DAYS,
  type Grant,
  MAX_INVITATION_MS,
  openAccessStore,
  type Principal,
  type PrincipalKind,
  type Project,
} from "./access-store.ts";
import { errorMessage } from "./atomic-write.ts";
import { type Copied, copyResources } from "./project-files.ts";
import { catalogueProject, checkProjectFolder, projectData } from "./project-folder.ts";
import { readPublicUrl } from "./public-url.ts";

const USAGE = `Usage: agentdesign access <data folder> <command>

Says who may reach the projects that \`agentdesign serve --remote <data folder>\` serves. It takes effect
at once, in a server that runs too. <project> and <who> are an ID, or a name only one has.

  list                              The projects, who has an access, and the IDs of their devices,
                                    tokens and invitations.
  project add <name> <folder>       Serves the designs of <folder>. No one has access to it yet.
  project remove <project>          Its files stay.
  project import <project> [--assets <folder>] [--fonts <folder>]
                                    Copies there the images and downloaded fonts its designs use,
                                    from folders of the app or of another server.
  project export <project> [--assets <folder>] [--fonts <folder>]
                                    The same the other way, to go back.
  agent add <name>                  An agent: calls the MCP.
  person add <name>                 A person: opens views in a browser.
  remove <who>                      Takes back everything they have.
  grant <who> <project> read|write
  deny <who> <project>
  invite <person> <project> [--url <address>] [--expires <5m, 24h, 3d>] [--days <days>]
                                    A code that signs in one device of theirs, once, within 5
                                    minutes or \`--expires\` (at most 7d), for \`--days\`. With the
                                    address of the server, a link too.
  token <who> [--days <days>]       A new token, shown once (default ${DEFAULT_CREDENTIAL_DAYS} days, at most ${MAX_CREDENTIAL_DAYS}). For an
                                    agent, or an app of before the codes.
  revoke <ID>                       Ends a device, a token or an invitation, and no other.
  rebuild                           Finds the designs of every project again. No access changes.`;

/** What `add` adds. */
const KINDS: ReadonlySet<string> = new Set(["project", "agent", "person"]);

/** What copies the files its designs use. */
const COPIES: ReadonlySet<string> = new Set(["import", "export"]);

/** What was asked cannot be: told as it is, with no stack. */
class Mistake extends Error {}

const ID = /^[0-9a-f]{16}$/;

/** Runs one command line, and gives the exit code. */
export async function accessCommand(
  args: readonly string[],
  out: { say(text: string): void; fail(text: string): void },
  /** The folder no project may be in, with the server's own files. Default: the data folder. */
  apart?: string,
): Promise<number> {
  let store: AccessStore | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: {
        days: { type: "string" },
        expires: { type: "string" },
        url: { type: "string" },
        assets: { type: "string" },
        fonts: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
    if (values.help === true) {
      out.say(USAGE);
      return 0;
    }
    const [data, ...command] = positionals;
    if (data === undefined || command.length === 0) throw new Mistake(USAGE);
    const { days, expires, url, assets, fonts } = values;
    if (days !== undefined && command[0] !== "token" && command[0] !== "invite") {
      throw new Mistake("`--days` is for `invite` and `token`.");
    }
    if ((expires ?? url) !== undefined && command[0] !== "invite") {
      throw new Mistake("`--expires` and `--url` are for `invite`.");
    }
    const copies = command[0] === "project" && COPIES.has(command[1] ?? "");
    if (!copies && (assets ?? fonts) !== undefined) {
      throw new Mistake("`--assets` and `--fonts` are for `project import` and `project export`.");
    }
    // Only what adds something makes the store: a mistyped folder is said to have none.
    store = openAccessStore(data, { create: KINDS.has(command[0] ?? "") && command[1] === "add" });
    const asked = { days, expires, url, assets, fonts };
    out.say(await run(store, await fs.realpath(data), command, asked, apart));
    return 0;
  } catch (error) {
    out.fail(withoutCodes(`agentdesign access: ${errorMessage(error)}`));
    return error instanceof Mistake ? 2 : 1;
  } finally {
    store?.close();
  }
}

type Asked = Partial<Record<"days" | "expires" | "url" | "assets" | "fonts", string | undefined>>;

async function run(
  store: AccessStore,
  data: string,
  command: readonly string[],
  { days, expires, url, assets, fonts }: Asked,
  apart = data,
): Promise<string> {
  const [verb = "", ...rest] = command;
  switch (KINDS.has(verb) ? `${verb} ${rest[0]}` : verb) {
    case "list":
      take(rest, 0);
      return list(store);
    case "project add": {
      const [name, folder] = take(rest.slice(1), 2);
      const refused = checkPrincipalName(name);
      if (refused !== undefined) throw new Mistake(refused);
      const checked = await checkProjectFolder(folder, apart, store.projects());
      if (!checked.ok) throw new Mistake(checked.message);
      const project = store.addProject(name, checked.folder);
      const { added } = await catalogueProject(store, project);
      return `Project ${name} (${project.id}): ${counted(added, "design")} in ${checked.folder}. No one has access to it yet.`;
    }
    case "project remove": {
      const project = projectOf(store, take(rest.slice(1), 1)[0]);
      store.removeProject(project.id);
      return `Project ${project.name} (${project.id}) is served no more. Its files are still in ${project.folder}.`;
    }
    case "project import":
    case "project export": {
      const project = projectOf(store, take(rest.slice(1), 1)[0]);
      if (!assets && !fonts) {
        throw new Mistake("Say where the images or the fonts are: `--assets`, `--fonts`.");
      }
      // As the server does when it opens one: a link may lead to another project's designs now.
      const others = store.projects().filter(({ id }) => id !== project.id);
      const checked = await checkProjectFolder(project.folder, data, others);
      if (!checked.ok) throw new Error(checked.message);
      if (checked.folder !== project.folder) {
        throw new Error(`${project.folder} now leads to ${checked.folder}.`);
      }
      const here = {
        assets: join(projectData(data, project.id), "assets"),
        fonts: join(projectData(data, project.id), "fonts"),
      };
      // As the server makes them once it runs: a project that has none is no mistake.
      await Promise.all(Object.values(here).map((path) => fs.mkdir(path, { recursive: true })));
      const there = { assets: assets || null, fonts: fonts || null };
      const [from, to] = rest[0] === "import" ? [there, here] : [here, there];
      return copiedText(project, await copyResources(checked.folder, from, to));
    }
    case "agent add":
    case "person add": {
      const [name] = take(rest.slice(1), 1);
      const refused = checkPrincipalName(name);
      if (refused !== undefined) throw new Mistake(refused);
      const principal = store.addPrincipal(verb as PrincipalKind, name);
      const last = verb === "agent" ? "token" : "invite";
      return (
        `${labelOf(principal)}. Next: \`grant ${principal.id} <project> write\`, then ` +
        `\`${last} ${principal.id}${last === "invite" ? " <project>" : ""}\`.`
      );
    }
    case "remove": {
      const principal = principalOf(store, take(rest, 1)[0]);
      store.removePrincipal(principal.id);
      return `${labelOf(principal)} has no access any more.`;
    }
    case "grant": {
      const [who, where, role] = take(rest, 3);
      if (role !== "read" && role !== "write")
        throw new Mistake("The access is `read` or `write`.");
      const principal = principalOf(store, who);
      const project = projectOf(store, where);
      store.grant(principal.id, project.id, role);
      return `${labelOf(principal)} may ${role} project ${project.name} (${project.id}).`;
    }
    case "deny": {
      const [who, where] = take(rest, 2);
      const principal = principalOf(store, who);
      const project = projectOf(store, where);
      store.grant(principal.id, project.id, null);
      return `${labelOf(principal)} has no access to project ${project.name} (${project.id}).`;
    }
    case "invite": {
      const [who, where] = take(rest, 2);
      const principal = principalOf(store, who);
      const project = projectOf(store, where);
      if (principal.kind === "agent") {
        throw new Mistake(`${labelOf(principal)} takes a token: \`token ${principal.id}\`.`);
      }
      const lasts = { lifeMs: known(readLife(expires)), days: known(readDays(days)) };
      const address = url === undefined ? undefined : readPublicUrl(url);
      if (typeof address === "string") throw new Mistake(address);
      const has = (g: Grant) => g.principalId === principal.id && g.projectId === project.id;
      if (!store.grants().some(has)) {
        throw new Mistake(
          `${labelOf(principal)} has no access to project ${project.name}: ` +
            `\`grant ${principal.id} ${project.id} write\` first.`,
        );
      }
      return invite(store, principal, project, address?.origin, lasts);
    }
    case "token": {
      const principal = principalOf(store, take(rest, 1)[0]);
      const { id, token, expiresAt } = store.issue(principal.id, known(readDays(days)));
      return [
        token,
        `The token ${id} of ${labelOf(principal)}, until ${dateOf(expiresAt)}. It is not shown again.`,
        rightsOf(store, principal),
        ...otherTokens(store, principal, id, "revoke"),
      ].join("\n");
    }
    case "revoke": {
      const [id] = take(rest, 1);
      if (!store.revoke(id)) {
        // Anything else may be the code or the token itself.
        const said = ID.test(id) ? ` ${id}` : " of that ID";
        throw new Mistake(`No device, token or invitation${said} is valid: see \`list\`.`);
      }
      const credentials = store.credentials();
      const given = credentials.find(({ invitationId }) => invitationId === id);
      if (given !== undefined) {
        return `The invitation ${id} was used already: the device ${given.id} it signed in is revoked.`;
      }
      const ended = credentials.find((credential) => credential.id === id);
      const what = ended === undefined ? "invitation" : ended.device === null ? "token" : "device";
      return `The ${what} ${id} is revoked.`;
    }
    case "rebuild": {
      take(rest, 0);
      const lines: string[] = [];
      for (const project of store.projects()) {
        // oxlint-disable-next-line no-await-in-loop -- one folder read after the other
        const checked = await checkProjectFolder(
          project.folder,
          data,
          store.projects().filter(({ id }) => id !== project.id),
        );
        if (!checked.ok) {
          // Its designs are not gone: they cannot be seen.
          lines.push(`${project.name} (${project.id}) was left as it is: ${checked.message}`);
          continue;
        }
        // oxlint-disable-next-line no-await-in-loop -- one folder read after the other
        const { added, removed } = await catalogueProject(store, project);
        lines.push(
          `${project.name} (${project.id}): ${counted(added, "new design")}, ${removed} gone.`,
        );
      }
      return lines.length === 0 ? "There is no project." : lines.join("\n");
    }
    default:
      throw new Mistake(`Unknown command \`${command.join(" ")}\`.\n${USAGE}`);
  }
}

/** `value`, unless it says why there is none. */
function known(value: number | string): number {
  if (typeof value === "string") throw new Mistake(value);
  return value;
}

/** The days an access lasts, as `--days` gives them, or why it cannot be so. */
export function readDays(given: string | undefined): number | string {
  const days = Number(given ?? DEFAULT_CREDENTIAL_DAYS);
  if (Number.isInteger(days) && days >= 1 && days <= MAX_CREDENTIAL_DAYS) return days;
  return `\`--days\` is a whole number from 1 to ${MAX_CREDENTIAL_DAYS}.`;
}

const UNITS: Readonly<Record<string, number>> = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 };

/** How long a code works, as `--expires` gives it, in ms, or why it cannot be so. */
export function readLife(given: string | undefined): number | string {
  if (given === undefined) return INVITATION_MS;
  const [, count, unit = ""] = /^(\d{1,5})([mhd])$/.exec(given) ?? [];
  const life = Number(count) * (UNITS[unit] ?? 0);
  if (life > 0 && life <= MAX_INVITATION_MS) return life;
  return "`--expires` is a number of minutes, hours or days, such as 5m, 24h or 3d: at most 7d.";
}

/**
 * Invites a device of `person` to `project`, which they have an access to, and gives what to send
 * them. The code is shown there and nowhere else. `origin`: the address of the server, if known.
 */
export function invite(
  store: AccessStore,
  person: Principal,
  project: Project,
  origin: string | undefined,
  lasts: { lifeMs: number; days: number },
): string {
  const { id, code, expiresAt } = store.invite(person.id, project.id, lasts);
  const found = store.invitation(code);
  const role = found.ok ? found.invited.role : "read";
  const link = origin === undefined ? [] : [`  Link  ${invitationLink(origin, project.id, code)}`];
  return [
    `${person.name} may ${role} the project ${project.name}. This signs in one device of theirs, once, ` +
      `until ${momentOf(expiresAt)}:`,
    "",
    ...link,
    `  Code  ${formatCode(code)}`,
    "",
    origin === undefined
      ? `Open the address of the server, /projects/${project.id} there, and sign in with the code. ` +
        "With `--url <address>`, this gives a link."
      : "Open the link and sign in with the code, or give the link to the app: Settings, Servers, " +
        "“Add server”.",
    `The device then stays signed in for ${counted(lasts.days, "day")}. The code is not shown again: for ` +
      `another device, or once it ended, make another. To take it back, revoke the invitation ${id}.`,
  ].join("\n");
}

/** What `principal` may do in each project: an identity is one, whatever it signs in with. */
export function rightsOf(store: AccessStore, principal: Principal): string {
  const names = new Map(store.projects().map(({ id, name }) => [id, name]));
  const grants = store.grants().filter(({ principalId }) => principalId === principal.id);
  if (grants.length === 0) {
    return `${principal.name} has no access to any project yet: \`grant ${principal.id} <project> read\`, or \`write\`.`;
  }
  const rights = grants.map(
    ({ role, projectId }) => `${role} ${names.get(projectId) ?? projectId}`,
  );
  return (
    `${principal.name} may now: ${rights.join(", ")}. So may every ` +
    `${principal.kind === "agent" ? "token" : "device and token"} of that name: for one that must reach ` +
    "less, or whose changes are to be told apart, add another name."
  );
}

/** The tokens of `principal` that work beside the new one, `id`, and how to end each. */
export function otherTokens(
  store: AccessStore,
  { id: owner }: Principal,
  id: string,
  revoke: string,
): string[] {
  return store
    .credentials()
    .filter(
      (one) =>
        one.principalId === owner &&
        one.id !== id &&
        one.device === null &&
        one.revokedAt === null &&
        one.expiresAt > Date.now(),
    )
    .map(
      (one) =>
        `The ${namedAs(one)}, works too, until ${dateOf(one.expiresAt)}. If the new one takes its place: ` +
        `\`${revoke} ${one.id}\`, once the new one works.`,
    );
}

/** Exactly `count` arguments. */
function take(args: readonly string[], count: 0): [];
function take(args: readonly string[], count: 1): [string];
function take(args: readonly string[], count: 2): [string, string];
function take(args: readonly string[], count: 3): [string, string, string];
function take(args: readonly string[], count: number): string[] {
  if (args.length === count) return [...args];
  throw new Mistake(`${count} arguments were expected, not ${args.length}.\n${USAGE}`);
}

function projectOf(store: AccessStore, asked: string): Project {
  return named(store.projects(), asked, "project", ({ id, name }) => `${name} (${id})`);
}
function principalOf(store: AccessStore, asked: string): Principal {
  return named(store.principals(), asked, "agent or person", labelOf);
}

/** The one of that ID, else the only one of that name. */
function named<T extends { id: string; name: string }>(
  all: readonly T[],
  asked: string,
  kind: string,
  label: (each: T) => string,
): T {
  const found = all.find(({ id }) => id === asked);
  if (found !== undefined) return found;
  const [only, ...others] = all.filter(({ name }) => name === asked);
  if (only === undefined) throw new Mistake(`No ${kind} is \`${asked}\`: see \`list\`.`);
  if (others.length === 0) return only;
  throw new Mistake(
    `Several have the name \`${asked}\`, say which by its ID: ${[only, ...others].map(label).join(", ")}.`,
  );
}

function list(store: AccessStore): string {
  const projects = store.projects();
  const grants = store.grants();
  const credentials = store.credentials();
  const invited = store.invitations();
  const lines = ["Projects:"];
  for (const { id, name, folder } of projects) lines.push(`  ${name} (${id}): ${folder}`);
  if (projects.length === 0) lines.push("  none");
  lines.push("Agents and people:");
  const principals = store.principals();
  for (const principal of principals) {
    lines.push(`  ${labelOf(principal)}`);
    for (const { projectId, role } of grants.filter((g) => g.principalId === principal.id)) {
      const project = projects.find(({ id }) => id === projectId);
      lines.push(`    ${role} ${project?.name ?? "?"} (${projectId})`);
    }
    for (const credential of credentials.filter((c) => c.principalId === principal.id)) {
      const { expiresAt, revokedAt } = credential;
      const now = Date.now();
      const state =
        revokedAt !== null
          ? `revoked on ${dateOf(revokedAt)}`
          : expiresAt <= now
            ? `expired on ${dateOf(expiresAt)}`
            : `until ${dateOf(expiresAt)}`;
      lines.push(`    ${namedAs(credential)}, ${state}`);
    }
    for (const { id, projectId, expiresAt } of invited.filter(
      (i) => i.principalId === principal.id,
    )) {
      const project = projects.find((each) => each.id === projectId);
      lines.push(
        `    invitation ${id} to ${project?.name ?? "a project that is gone"}, not used yet, ` +
          `until ${momentOf(expiresAt)}`,
      );
    }
  }
  if (principals.length === 0) lines.push("  none");
  return lines.join("\n");
}

function copiedText({ name, id }: Project, copied: Copied): string {
  const { designs, images, families, missing, unread } = copied;
  const lines = [
    `Project ${name} (${id}): ${counted(designs, "design")} read, ${counted(images, "image")} in ` +
      `place, ${families.length === 0 ? "no downloaded font" : `fonts ${families.join(", ")}`}.`,
    ...missing.map(({ design, hash }) => `Missing: image ${hash}, in ${design}.`),
    ...unread.map(({ design, message }) => `Not read: ${design}: ${message}`),
  ];
  return lines.join("\n");
}

const labelOf = (principal: Principal) =>
  principal.kind === "agent"
    ? `Agent ${principal.name} (${principal.id}, signs \`${authorOf(principal)}\`)`
    : `Person ${principal.name} (${principal.id})`;
/** With the minute a device signed in, which is how its person knows it. */
const namedAs = ({ id, device, createdAt }: Credential) =>
  device === null
    ? `token ${id}, of ${dateOf(createdAt)}`
    : `device ${id}, ${device === "app" ? "the app" : "a browser"}, signed in on ${momentOf(createdAt)}`;
const momentOf = (time: number) =>
  `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const dateOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
