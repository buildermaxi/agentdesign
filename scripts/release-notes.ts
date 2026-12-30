// What the next version is and what its notes say, from the titles of the commits of `main` since the last
// published version. `release-pr.ts` proposes them, `publish-release.ts` publishes them.
//
// Not release-please (#121). It reads only titles with a type, and those from before the rule are left out with no
// word. It keeps its state in a label and a file beside the tags, so a release that fails halfway and needs a fix
// stops it until someone repairs both. It cannot write `bun.lock`. And it would hold the right to publish.
// Here the state is what is published, and nothing else.

import { join } from "node:path";
import { readTitle, type Title, TYPES } from "./titles.ts";

export const REPOSITORY = "https://github.com/buildermaxi/agentdesign";
/** The branch of the release pull request. */
export const BRANCH = "release/next";
export const releaseTitle = (version: string) => `chore: release ${version}`;

/** Runs a program and gives what it prints. The tests have a `gh` of their own. */
export type Run = (command: string[]) => Promise<string>;
export const runIn =
  (cwd: string): Run =>
  async (command) => {
    const child = Bun.spawn(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, error] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if ((await child.exited) !== 0) {
      throw new Error(`\`${command.slice(0, 3).join(" ")} …\` failed: ${error.trim()}`);
    }
    return out.trim();
  };

export type GitHubRelease = {
  id: number;
  author: { login: string };
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; state: string; digest?: string | null }[];
};

export const readReleases = async (run: Run): Promise<GitHubRelease[]> => {
  const pages = await run(["gh", "api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases"]);
  return (JSON.parse(pages) as GitHubRelease[][]).flat();
};

export const compare = (a: string, b: string): number => Bun.semver.order(a, b);

/** The last stable version that is public, before `version` if given. A draft or a tag alone is none. */
export function lastPublished(releases: readonly GitHubRelease[], version?: string): string {
  const versions = releases
    .filter((each) => !each.draft && !each.prerelease && /^v\d+\.\d+\.\d+$/.test(each.tag_name))
    .map((each) => each.tag_name.slice(1))
    .filter((each) => version === undefined || compare(each, version) < 0)
    .toSorted(compare);
  const last = versions.at(-1);
  if (last === undefined)
    throw new Error("No version is published: there is nothing to start from.");
  return last;
}

/** Where the version is written: one number, which only the release pull request changes. */
export const VERSION_FILES: Readonly<Record<string, RegExp>> = {
  "packages/desktop/package.json": /(?<="version": ")\d+\.\d+\.\d+(?=")/g,
  "packages/core/src/build-version.ts": /(?<=SOURCE_VERSION = ")\d+\.\d+\.\d+(?=")/g,
  "bun.lock": /(?<="name": "@opendesign\/desktop",\s+"version": ")\d+\.\d+\.\d+(?=")/g,
};
const [MANIFEST] = Object.keys(VERSION_FILES) as [string];

export function withVersion(file: string, text: string, version: string): string {
  const { length } = text.match(VERSION_FILES[file]!) ?? [];
  if (length !== 1) throw new Error(`${file} has the version ${length ?? 0} times, not once.`);
  return text.replace(VERSION_FILES[file]!, version);
}

/** The version `commit` says it is. */
export async function versionAt(git: Run, commit: string): Promise<string> {
  const text = await git(["git", "show", `${commit}:${MANIFEST}`]);
  const [version] = text.match(VERSION_FILES[MANIFEST]!) ?? [];
  if (version === undefined) throw new Error(`${MANIFEST} of ${commit} has no version.`);
  return version;
}

/** The commit that gave the version `commit` says. */
export const commitOfVersion = (git: Run, commit: string): Promise<string> => {
  const log = ["git", "log", "-1", "--first-parent", "--format=%H", `-G"version": "`];
  return git([...log, commit, "--", MANIFEST]);
};

/**
 * The version that `commit` had to be, when the one it says is under it: what was merged just before the release
 * pull request asked for more, and is in the commit all the same.
 */
export async function versionDue(git: Run, last: string, commit: string): Promise<string | null> {
  const due = versionAfter(last, await changesBetween(git, `v${last}`, commit));
  return due !== null && compare(due, await versionAt(git, commit)) > 0 ? due : null;
}

/** The changes from `from`, not included, to `to`, the last one first. Those that made a version are not told. */
export async function changesBetween(git: Run, from: string, to: string): Promise<Title[]> {
  const log = await git(["git", "log", "--first-parent", "--format=%s", `${from}..${to}`]);
  return log
    .split("\n")
    .filter((title) => title !== "" && !/^chore: release \d/.test(title))
    .map(readTitle);
}

/**
 * What comes after `last`, or `null` when no change reaches who uses agentdesign. Under 1.0 only what breaks
 * something is a minor version, and what is new is a patch: small versions, as the owner wants them. From 1.0 on, what
 * is new is a minor one. A title that does not say its kind counts as new.
 */
export function versionAfter(last: string, changes: readonly Title[]): string | null {
  const [major = 0, minor = 0, patch = 0] = last.split(".").map(Number);
  const told = changes.filter(({ type, breaking }) => breaking || type === null || TYPES[type]);
  if (told.length === 0) return null;
  const breaks = told.some(({ breaking }) => breaking);
  if (major > 0 && breaks) return `${major + 1}.0.0`;
  const isNew = told.some(({ type }) => type === null || type === "feat");
  const more = major > 0 ? isNew : breaks;
  return more ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

/** The text of a title, for Markdown: a tag is shown, `@name` calls nobody, `#1` leads there from any page. */
function markdown({ scope, text }: Title): string {
  const shown = text
    .split(/(`[^`]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replaceAll("<", "\\<")
            .replaceAll(/@[\w-]+(?:\/[\w.-]+)?/g, "`$&`")
            .replaceAll(/#(\d+)\b/g, `[#$1](${REPOSITORY}/issues/$1)`),
    )
    .join("");
  return `- ${scope === "" ? "" : `**${scope}:** `}${shown}`;
}

export function notesOf(changes: readonly Title[], from: string, to: string): string {
  const section = (heading: string, of: readonly Title[]) =>
    of.length === 0 ? [] : [`### ${heading}`, "", ...of.map(markdown), ""];
  const rest = changes.filter(({ breaking }) => !breaking);
  const inside = rest.filter(({ type }) => type !== null && TYPES[type] === null);
  const headings = Object.entries(TYPES).filter((each) => each[1] !== null);
  return [
    ...section(
      "Breaking changes",
      changes.filter(({ breaking }) => breaking),
    ),
    // From before titles had a type.
    ...section(
      "Changes",
      rest.filter(({ type }) => type === null),
    ),
    ...headings.flatMap(([type, heading]) =>
      section(
        heading!,
        rest.filter((each) => each.type === type),
      ),
    ),
    ...(inside.length === 0
      ? []
      : ["<details>", "<summary>Behind the scenes</summary>", "", ...inside.map(markdown), ""]),
    ...(inside.length === 0 ? [] : ["</details>", ""]),
    `[Every change since ${from}](${REPOSITORY}/compare/v${from}...v${to})`,
    "",
  ].join("\n");
}

const CHANGELOG_HEAD = `# Changelog

Written by the release pull request (\`docs/releasing.md\`). Versions up to 0.2.0 are on the
[releases page](${REPOSITORY}/releases).
`;

/** `changelog` with `version` at its top. One above `last` was never published: this one tells its changes. */
export function changelogWith(
  changelog: string | null,
  { version, last, notes }: { version: string; last: string; notes: string },
): string {
  const [head = "", ...sections] = (changelog ?? CHANGELOG_HEAD).split(/^(?=## \d)/m);
  const published = sections.filter((each) => compare(/\d+\.\d+\.\d+/.exec(each)![0], last) <= 0);
  return [head.trimEnd(), `## ${version}\n\n${notes.trimEnd()}`, ...published.map((s) => s.trim())]
    .join("\n\n")
    .concat("\n");
}

export type Proposal = { version: string; last: string; notes: string };

/**
 * The release to propose from `commit`, or why there is none. The version `main` says, once above the published
 * one, is on its way or failed: it is not proposed twice, and what was merged since makes one after it.
 */
export async function proposalAt(
  git: Run,
  last: string,
  commit: string,
): Promise<Proposal | string> {
  const source = await versionAt(git, commit);
  const all = await changesBetween(git, `v${last}`, commit);
  const pending = compare(source, last) > 0;
  let since = all;
  let due: string | null = null;
  if (pending) {
    const at = await commitOfVersion(git, commit);
    since = await changesBetween(git, at, commit);
    // A version that was refused, as it had to be another, is no version to go on from.
    due = await versionDue(git, last, at);
  }
  const version = due ?? versionAfter(pending ? source : last, since);
  if (version === null) {
    return pending
      ? `${source} was merged and is not published yet. Nothing since then makes another version.`
      : `Nothing since ${last} reaches who uses agentdesign.`;
  }
  return { version, last, notes: notesOf(all, last, version) };
}

export const ROOT = join(import.meta.dir, "..");
