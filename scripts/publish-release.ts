// The job `publish` of `release.yml`: `bun scripts/publish-release.ts <version> <commit> <folder> [--sums | --publish]`.
// It uploads the files to a draft, which only who writes to the repository sees, looks at what GitHub has of them,
// and makes it public last. Public is one step, that makes the tag too: what fails before it leaves `latest` as it was.
// Run again, it starts over. `--sums` only completes `SHA256SUMS`, with no network. With
// neither, it looks at the files and says the notes, and changes nothing.

import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changesBetween,
  compare,
  type GitHubRelease,
  lastPublished,
  notesOf,
  readReleases,
  REPOSITORY,
  ROOT,
  type Run,
  runIn,
} from "./release-notes.ts";
import { FILES, IMAGES, readSums, sha256 } from "./verify-release.ts";

const SUMS = "SHA256SUMS";
/** Who a draft is of when this made it: the token of a workflow. Any other is someone's work. */
const WORKFLOW = "github-actions[bot]";
/** At the end of the notes: what a person needs once the app is downloaded. */
const ON_A_MAC = `### The app, on a Mac

\`AgentDesign-macos-arm64.dmg\` is for an Apple chip, \`AgentDesign-macos-x64.dmg\` for an Intel one. Apple has not checked this app, \
so the first time macOS says it was not opened: [what to click](${REPOSITORY}/blob/main/docs/on-your-computer.md#the-first-time-on-a-mac).
`;

export type Release = { version: string; commit: string; folder: string };

/** Adds the app's images to `SHA256SUMS`, which `release.ts` writes on another machine than theirs. */
async function addImages(folder: string): Promise<void> {
  const sums = await Bun.file(join(folder, SUMS)).text();
  for (const name of IMAGES.filter((each) => !sums.includes(`  ${each}\n`))) {
    // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
    const hash = sha256(await Bun.file(join(folder, name)).bytes());
    // oxlint-disable-next-line no-await-in-loop -- lines of one file
    await appendFile(join(folder, SUMS), `${hash}  ${name}\n`);
  }
}

/** The hash of each file of `folder`, which are those of a release and what `SHA256SUMS` says. */
async function hashesOf({ folder }: Release): Promise<Map<string, string>> {
  const names = (await readdir(folder)).toSorted();
  if (names.join() !== FILES.toSorted().join()) {
    throw new Error(`A release has ${FILES.join(", ")}; this has ${names.join(", ")}.`);
  }
  await addImages(folder);
  const hashes = new Map<string, string>();
  for (const name of names) {
    // oxlint-disable-next-line no-await-in-loop -- one archive in memory at a time
    hashes.set(name, sha256(await Bun.file(join(folder, name)).bytes()));
  }
  const sums = readSums(await Bun.file(join(folder, SUMS)).bytes());
  const wrong = names.filter((name) => name !== SUMS && sums.get(name) !== hashes.get(name));
  if (wrong.length > 0) throw new Error(`${SUMS} says another hash for ${wrong.join(", ")}.`);
  return hashes;
}

/** What GitHub has of the draft is what was built, whole. */
function sameFiles({ assets }: GitHubRelease, hashes: ReadonlyMap<string, string>): void {
  const wrong = [...hashes].filter(
    ([name, hash]) =>
      !assets.some(
        (each) =>
          each.name === name && each.state === "uploaded" && each.digest === `sha256:${hash}`,
      ),
  );
  if (wrong.length > 0 || assets.length !== hashes.size) {
    const names = wrong.map(([name]) => name).join(", ");
    throw new Error(
      `The draft does not have the files that were built: ${names || "it has more"}.`,
    );
  }
}

/** The commit of the tag of `version`, or `null`. */
async function taggedAt(run: Run, version: string): Promise<string | null> {
  const refs = JSON.parse(
    await run(["gh", "api", `repos/{owner}/{repo}/git/matching-refs/tags/v${version}`]),
  ) as { ref: string }[];
  if (!refs.some(({ ref }) => ref === `refs/tags/v${version}`)) return null;
  // Of an annotated tag too.
  return run(["gh", "api", `repos/{owner}/{repo}/commits/v${version}`, "--jq", ".sha"]);
}

/** The last step gave no answer, and nothing shows that it was done. */
class MaybePublic extends Error {}

const isPublic = (releases: readonly GitHubRelease[], tag: string) =>
  releases.some((each) => each.tag_name === tag && !each.draft);

export async function publish(
  run: Run,
  release: Release,
  { dry, waitMs = 3000 }: { dry: boolean; waitMs?: number },
): Promise<string> {
  const { version, commit, folder } = release;
  const tag = `v${version}`;
  const hashes = await hashesOf(release);
  const releases = await readReleases(run);
  const tagged = await taggedAt(run, version);
  const isOut = isPublic(releases, tag);
  if (tagged !== null && tagged !== commit && !dry) {
    throw new Error(`${tag} is on another commit, ${tagged}: a version is used once.`);
  }
  if (isOut && !dry) return `${tag} is public already: nothing to do.`;
  const newest = lastPublished(releases);
  if (compare(newest, version) > 0 && !dry) {
    throw new Error(`${newest} is public, and newer: ${version} would take \`latest\` from it.`);
  }
  const last = lastPublished(releases, version);
  const changes = await changesBetween(run, `v${last}`, commit);
  const notes = `${notesOf(changes, last, version)}\n${ON_A_MAC}`;
  if (dry) return `${tag} would have ${FILES.join(", ")} and these notes:\n\n${notes}`;

  const drafts = (all: readonly GitHubRelease[]) =>
    all.filter((each) => each.draft && each.tag_name === tag);
  const written = drafts(releases).find(({ author }) => author.login !== WORKFLOW);
  if (written !== undefined) {
    throw new Error(
      `${written.author.login} has a draft of ${tag}, which is left as it is. Keep what it says elsewhere and delete it, or give it another tag.`,
    );
  }
  for (const { id } of drafts(releases)) {
    // oxlint-disable-next-line no-await-in-loop -- what a run that failed left, rarely more than one
    await run(["gh", "api", "--method", "DELETE", `repos/{owner}/{repo}/releases/${id}`]);
  }
  const work = await mkdtemp(join(tmpdir(), "agentdesign-notes-"));
  try {
    const file = join(work, "notes.md");
    await Bun.write(file, notes);
    const from = ["--draft", "--target", commit, "--title", tag, "--notes-file", file];
    await run([
      "gh",
      "release",
      "create",
      tag,
      ...FILES.map((name) => join(folder, name)),
      ...from,
    ]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  let made = drafts(await readReleases(run));
  for (let left = 5; made.length === 0 && left > 0; left--) {
    // oxlint-disable-next-line no-await-in-loop -- GitHub may list what was just made a moment later
    await Bun.sleep(waitMs);
    // oxlint-disable-next-line no-await-in-loop -- one try after the other
    made = drafts(await readReleases(run));
  }
  const [draft, ...others] = made;
  if (draft === undefined || others.length > 0)
    throw new Error("The draft is not there, or not alone.");
  sameFiles(draft, hashes);
  const shown = ["-F", "draft=false", "-F", "prerelease=false", "-f", "make_latest=true"];
  const it = `repos/{owner}/{repo}/releases/${draft.id}`;
  try {
    await run(["gh", "api", "--method", "PATCH", it, ...shown]);
  } catch (error) {
    // GitHub refused it: it was not done.
    if (/\bHTTP 4\d\d\b/.test(String(error))) throw error;
    // It may have been done, and only the answer lost. A list may still have the draft a moment later.
    for (let left = 5; left > 0; left--) {
      // oxlint-disable-next-line no-await-in-loop -- one look after the other
      const now = await readReleases(run).catch(() => []);
      if (isPublic(now, tag)) break;
      if (left === 1) throw new MaybePublic(`${String(error)}\nGitHub does not show it as public.`);
      // oxlint-disable-next-line no-await-in-loop -- the wait between two looks
      await Bun.sleep(waitMs);
    }
  }
  return `${tag} is public.`;
}

/** What to do about a release that failed, for a person. */
export const repair = ({ version, commit }: Release, error: Error): string => `### ${
  error instanceof MaybePublic ? `${version} may be public, or not` : `${version} was not published`
}

${error.message}

${
  error instanceof MaybePublic
    ? "Run the failed jobs again: it looks first, and changes nothing if it is public."
    : "`latest` is still the version before it. A draft may be left, which nobody else sees: the next try removes it."
}

- **It may have been GitHub or the network**: run the failed jobs of this run again.
- **GitHub refuses the tag** ("Resource not accessible", or 404 on the last step): \`main\` changed a workflow since. \
Make the tag by hand, \`git push origin ${commit}:refs/tags/v${version}\`, then run the failed jobs again.
- **The code is wrong**: merge a \`fix:\`. The release pull request then has the version after ${version}, with all \
the changes since the last one that is public.
`;

async function say(text: string): Promise<void> {
  console.log(text);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined) await appendFile(summary, `${text}\n`);
}

if (import.meta.main) {
  const [version = "", commit = "", folder = "", ...options] = process.argv.slice(2);
  const known = options.length === 0 || /^--(?:publish|sums)$/.test(options.join(" "));
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{40}$/.test(commit) || !folder || !known) {
    console.error(
      "Usage: bun scripts/publish-release.ts <version> <full commit> <folder> [--sums | --publish]",
    );
    process.exit(2);
  }
  const release = { version, commit, folder };
  try {
    if (options.includes("--sums")) {
      await hashesOf(release);
      console.log(`${SUMS} has every file, and each is what it says.`);
    } else await say(await publish(runIn(ROOT), release, { dry: !options.includes("--publish") }));
  } catch (error) {
    await say(repair(release, error instanceof Error ? error : new Error(String(error))));
    process.exitCode = 1;
  }
}
