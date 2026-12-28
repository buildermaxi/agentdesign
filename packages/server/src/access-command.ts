import * as fs from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  type AccessStore,
  authorOf,
  checkPrincipalName,
  DEFAULT_CREDENTIAL_DAYS,
  MAX_CREDENTIAL_DAYS,
  openAccessStore,
  type Principal,
  type PrincipalKind,
  type Project,
} from "./access-store.ts";
import { errorMessage } from "./atomic-write.ts";
import { type Copied, copyResources } from "./project-files.ts";
import { catalogueProject, checkProjectFolder, projectData } from "./project-folder.ts";

const USAGE = `Usage: agentdesign access <data folder> <command>

Says who may reach the projects that \`agentdesign serve --remote <data folder>\` serves. It takes effect
at once, in a server that runs too. <project> and <who> are an ID, or a name only one has.

  list                              The projects, who has an access, and their tokens' IDs.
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
  token <who> [--days <days>]       A new token, shown once (default ${DEFAULT_CREDENTIAL_DAYS} days, at most ${MAX_CREDENTIAL_DAYS}).
  revoke <token ID>
  rebuild                           Finds the designs of every project again. No access changes.`;

/** What `add` adds. */
const KINDS: ReadonlySet<string> = new Set(["project", "agent", "person"]);

/** What copies the files its designs use. */
const COPIES: ReadonlySet<string> = new Set(["import", "export"]);

/** What was asked cannot be: told as it is, with no stack. */
class Mistake extends Error {}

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
    if (values.days !== undefined && command[0] !== "token") {
      throw new Mistake("`--days` is for `token`.");
    }
    const { days, assets, fonts } = values;
    const copies = command[0] === "project" && COPIES.has(command[1] ?? "");
    if (!copies && (assets ?? fonts) !== undefined) {
      throw new Mistake("`--assets` and `--fonts` are for `project import` and `project export`.");
    }
    // Only what adds something makes the store: a mistyped folder is said to have none.
    store = openAccessStore(data, { create: KINDS.has(command[0] ?? "") && command[1] === "add" });
    out.say(await run(store, await fs.realpath(data), command, { days, assets, fonts }, apart));
    return 0;
  } catch (error) {
    out.fail(`agentdesign access: ${errorMessage(error)}`);
    return error instanceof Mistake ? 2 : 1;
  } finally {
    store?.close();
  }
}

async function run(
  store: AccessStore,
  data: string,
  command: readonly string[],
  { days, assets, fonts }: Partial<Record<"days" | "assets" | "fonts", string | undefined>>,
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
      return `${labelOf(principal)}. Next: \`grant ${principal.id} <project> write\`, then \`token ${principal.id}\`.`;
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
    case "token": {
      const principal = principalOf(store, take(rest, 1)[0]);
      const lasts = Number(days ?? DEFAULT_CREDENTIAL_DAYS);
      if (!Number.isInteger(lasts) || lasts < 1 || lasts > MAX_CREDENTIAL_DAYS) {
        throw new Mistake(`\`--days\` is a whole number from 1 to ${MAX_CREDENTIAL_DAYS}.`);
      }
      const { id, token, expiresAt } = store.issue(principal.id, lasts);
      return (
        `${token}\n` +
        `The token ${id} of ${labelOf(principal)}, until ${dateOf(expiresAt)}. It is not shown again.`
      );
    }
    case "revoke": {
      const [id] = take(rest, 1);
      if (!store.revoke(id)) throw new Mistake(`No token ${id} is valid: see \`list\`.`);
      return `The token ${id} is revoked.`;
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
      const { id, createdAt, expiresAt, revokedAt } = credential;
      const now = Date.now();
      const state =
        revokedAt !== null
          ? `revoked on ${dateOf(revokedAt)}`
          : expiresAt <= now
            ? `expired on ${dateOf(expiresAt)}`
            : `until ${dateOf(expiresAt)}`;
      lines.push(`    token ${id}, of ${dateOf(createdAt)}, ${state}`);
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
const dateOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
