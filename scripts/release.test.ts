// How a release is made (#121): real repositories of git, and a GitHub made up.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrongWith } from "./pr-title.ts";
import { publish, repair } from "./publish-release.ts";
import { releaseToTryAgain, versionReleasedBy } from "./release-commit.ts";
import {
  changelogWith,
  type GitHubRelease,
  lastPublished,
  notesOf,
  type Proposal,
  proposalAt,
  ROOT,
  type Run,
  runIn,
  VERSION_FILES,
  versionAfter,
  withVersion,
} from "./release-notes.ts";
import { update } from "./release-pr.ts";
import { readTitle } from "./titles.ts";
import { FILES, IMAGES, sha256 } from "./verify-release.ts";

let folder: string;
let root: string;
let git: (...args: string[]) => Promise<string>;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "agentdesign-releasing-"));
  root = join(folder, "clone");
  await runIn(folder)(["git", "init", "--quiet", "--bare", "origin.git"]);
  await runIn(folder)(["git", "clone", "--quiet", "origin.git", "clone"]);
  git = (...args) => runIn(root)(["git", ...args]);
  await git("config", "user.name", "Someone");
  await git("config", "user.email", "someone@example.com");
  await git("checkout", "--quiet", "-b", "main");
  await writeVersion("0.2.0");
  await commit("Before titles had a type");
  await git("tag", "v0.2.0");
});
afterEach(() => rm(folder, { recursive: true, force: true }));

async function writeVersion(version: string) {
  await Promise.all(
    Object.keys(VERSION_FILES).map(async (file) => {
      const text = await Bun.file(join(ROOT, file)).text();
      await Bun.write(join(root, file), withVersion(file, text, version));
    }),
  );
}
async function commit(title: string): Promise<string> {
  await git("add", "-A");
  await git("commit", "--quiet", "--allow-empty", "-m", title);
  await git("push", "--quiet", "origin", "main");
  return git("rev-parse", "HEAD");
}
/** The release pull request, squashed. */
async function release(version: string): Promise<string> {
  await writeVersion(version);
  return commit(`chore: release ${version} (#9)`);
}
const propose = async (last: string) => proposalAt(runIn(root), last, "HEAD");
const proposed = async (last: string) => (await propose(last)) as Proposal;

type Asset = GitHubRelease["assets"][number];
/** A GitHub that has `releases`, `pulls` and `checks`, runs git for real, and keeps what changes it. */
class GitHub {
  releases: GitHubRelease[] = [released("0.2.0")];
  pulls: object[] = [];
  checks: object[] = [{ app: { slug: "github-actions" }, conclusion: "success" }];
  changes: string[] = [];
  /** What an upload leaves of a file: whole, unless a test says otherwise. */
  uploaded = (asset: Asset): Asset[] => [asset];
  /** A change that fails, by what it starts with. */
  failing: string | undefined;
  /** One that is made, but whose answer is lost, and whether GitHub answers nothing after it. */
  lost: string | undefined;
  silent = false;
  /** Whether it lists the draft after it was made public. */
  stale = false;
  failure = "GitHub: 502";

  run: Run = async (command) => {
    if (command[0] !== "gh") return runIn(root)(command);
    const args = command.slice(1);
    const method = args[args.indexOf("--method") + 1];
    const path = args.find((each) => each.startsWith("repos/")) ?? "";
    if (args[0] === "api" && !args.includes("--method")) return this.#read(path);
    const change =
      args[0] === "api"
        ? `${method} ${path.replace("repos/{owner}/{repo}/", "")}`
        : args.slice(0, 3).join(" ");
    if (this.failing !== undefined && change.startsWith(this.failing))
      throw new Error(this.failure);
    this.changes.push(change);
    if (change.startsWith("release create")) await this.#draft(args);
    const id = Number(/^\w+ releases\/(\d+)$/.exec(change)?.[1]);
    if (method === "DELETE") this.releases = this.releases.filter((each) => each.id !== id);
    if (method === "PATCH" && id > 0) {
      const draft = this.releases.find((each) => each.id === id)!;
      draft.draft = false;
      expect(args).toContain("make_latest=true");
      await git("tag", draft.tag_name, "HEAD");
    }
    if (this.lost !== undefined && change.startsWith(this.lost)) throw new Error("socket hang up");
    return "";
  };

  async #read(path: string): Promise<string> {
    if (this.silent && this.changes.some((each) => each.startsWith("PATCH"))) {
      throw new Error("no answer");
    }
    if (path.endsWith("/releases")) {
      const old = (each: GitHubRelease) =>
        this.stale && each.tag_name === "v0.3.0" ? { ...each, draft: true } : each;
      return JSON.stringify([this.releases.map(old)]);
    }
    if (path.endsWith("/pulls") || path.includes("/pulls?")) return JSON.stringify(this.pulls);
    if (path.includes("/check-runs")) return JSON.stringify({ check_runs: this.checks });
    const [, tag = ""] = /(?:tags|commits)\/(v[\d.]+)$/.exec(path) ?? [];
    if (path.includes("/matching-refs/")) {
      const tags = (await git("tag", "--list", `${tag}*`)).split("\n").filter(Boolean);
      return JSON.stringify(tags.map((each) => ({ ref: `refs/tags/${each}` })));
    }
    if (tag !== "") return git("rev-parse", `${tag}^{commit}`);
    throw new Error(`Nothing asks for ${path}.`);
  }

  async #draft(args: string[]) {
    expect(args).toContain("--draft");
    const files = args.filter((each) => FILES.includes(each.split("/").at(-1)!));
    const assets = await Promise.all(
      files.map(async (path) => ({
        name: path.split("/").at(-1)!,
        state: "uploaded",
        digest: `sha256:${sha256(await Bun.file(path).bytes())}`,
      })),
    );
    this.releases.push({
      ...released(args[2]!.slice(1), true),
      assets: assets.flatMap(this.uploaded),
    });
  }
}
let ids = 100;
const BOT = "github-actions[bot]";
const released = (version: string, draft = false, login = BOT): GitHubRelease => ({
  id: ids++,
  author: { login },
  tag_name: `v${version}`,
  draft,
  prerelease: false,
  assets: [],
});

test.each([
  ["feat: Export a board to PDF", "feat", "", false, "Export a board to PDF"],
  ["fix(mcp)!: Refuse a path", "fix", "mcp", true, "Refuse a path"],
  ["Bump the npm group with 3 updates", "build", "", false, "Bump the npm group with 3 updates"],
  ["build(deps): bump x from 1 to 2", "build", "deps", false, "bump x from 1 to 2"],
  ["chore: release 0.3.0", "chore", "", false, "release 0.3.0"],
] as const)("the title %s says what it is", (title, type, scope, breaking, text) => {
  expect(readTitle(title)).toEqual({ type, scope, breaking, text });
  expect(wrongWith(title)).toBeNull();
});

test.each([
  "Open designs in one window (#108)",
  "Feat: a capital",
  "feat:no space",
  "feat: ",
  "feature: another word",
  "constructor: a name every object has",
  'Revert "feat: Export"',
])("the title %s does not, and is refused with what to do", (title) => {
  expect(readTitle(title).type).toBeNull();
  expect(wrongWith(title)).toContain("run the failed jobs again");
});

test.each([
  ["0.2.0", ["fix: a"], "0.2.1"],
  ["0.2.3", ["perf: a", "docs: b"], "0.2.4"],
  ["0.2.3", ["fix: a", "feat: b"], "0.2.4"],
  ["0.2.3", ["fix!: a"], "0.3.0"],
  ["0.2.3", ["chore!: a"], "0.3.0"],
  ["0.2.3", ["Before titles had a type"], "0.2.4"],
  ["0.2.9", ["feat: a"], "0.2.10"],
  ["0.9.0", ["feat!: a"], "0.10.0"],
  ["1.2.3", ["fix: a"], "1.2.4"],
  ["1.2.3", ["fix: a", "feat: b"], "1.3.0"],
  ["1.2.3", ["feat!: a"], "2.0.0"],
  ["0.2.0", ["docs: a", "ci: b", "test: c", "chore: d"], null],
  ["0.2.0", [], null],
])("after %s, %j make %s", (last, titles, version) => {
  expect(versionAfter(last, titles.map(readTitle))).toBe(version);
});

const at = (id: number) => `[#${id}](https://github.com/buildermaxi/agentdesign/issues/${id})`;

test("the notes say each change once, under what it is, and call nobody", () => {
  const titles = [
    "ci: Try twice (#7)",
    "feat(mcp)!: Take one path (#6)",
    "Keep <text> when importing (#5)",
    "fix: Keep `<text>` and `@me` of @types/bun (#1, #4)",
    "feat: Export (#3)",
  ];
  expect(notesOf(titles.map(readTitle), "0.2.0", "0.3.0")).toBe(`### Breaking changes

- **mcp:** Take one path (${at(6)})

### Changes

- Keep \\<text> when importing (${at(5)})

### New

- Export (${at(3)})

### Fixed

- Keep \`<text>\` and \`@me\` of \`@types/bun\` (${at(1)}, ${at(4)})

<details>
<summary>Behind the scenes</summary>

- Try twice (${at(7)})

</details>

[Every change since 0.2.0](https://github.com/buildermaxi/agentdesign/compare/v0.2.0...v0.3.0)
`);
});

test("only a stable version that is public is a start: no draft, prerelease or tag alone", () => {
  const releases = [
    released("0.10.0"),
    released("0.9.0"),
    released("0.11.0", true),
    { ...released("0.12.0"), prerelease: true },
    released("0.13.0-rc.1"),
  ];
  expect(lastPublished(releases)).toBe("0.10.0");
  expect(lastPublished(releases, "0.10.0")).toBe("0.9.0");
  expect(() => lastPublished([])).toThrow("No version is published");
});

test("the version is in each file once, and one that lost it is refused", async () => {
  for (const file of Object.keys(VERSION_FILES)) {
    // oxlint-disable-next-line no-await-in-loop -- three small files
    const text = await Bun.file(join(ROOT, file)).text();
    const next = withVersion(file, text, "9.8.7");
    expect(next.split("9.8.7").length - 1).toBe(1);
    expect(() => withVersion(file, text.replaceAll('"', "'"), "9.8.7")).toThrow("0 times");
  }
});

test("what was merged since the last public version makes the next", async () => {
  expect(await propose("0.2.0")).toContain("Nothing since 0.2.0");
  await commit("docs: Say more (#1)");
  expect(await propose("0.2.0")).toContain("Nothing since 0.2.0");
  await commit("fix: Save twice (#2)");
  expect((await proposed("0.2.0")).version).toBe("0.2.1");
  await commit("Without a type (#3)");
  await commit("feat: Export (#4)");
  expect((await proposed("0.2.0")).version).toBe("0.2.1");
  await commit("feat!: Take one path (#5)");
  const { version, notes } = await proposed("0.2.0");
  expect(version).toBe("0.3.0");
  for (const text of ["Say more", "Save twice", "Without a type", "Export", "Take one path"]) {
    expect(notes).toContain(text);
  }
  expect(notes).not.toContain("Before titles had a type");
});

test("a version on its way is not proposed again, and one that failed is passed over with its changes", async () => {
  await commit("feat: Export (#1)");
  await release("0.3.0");
  expect(await propose("0.2.0")).toContain("0.3.0 was merged and is not published yet");
  await commit("fix: Build again (#2)");
  // Never 0.3.0 again, and nothing is lost: 0.2.0 is what people have.
  const next = await proposed("0.2.0");
  expect(next.version).toBe("0.3.1");
  expect(next.notes).toContain("Export");
  expect(next.notes).toContain("Build again");
  expect(next.notes).not.toContain("release 0.3.0");
  // It was only slow: once public, the next has what came after it alone.
  await git("tag", "v0.3.0", "HEAD~1");
  const after = await proposed("0.3.0");
  expect(after.version).toBe("0.3.1");
  expect(after.notes).not.toContain("Export");
});

test("the changelog has a version at its top, over one that was never published", () => {
  const first = changelogWith(null, { version: "0.3.0", last: "0.2.0", notes: "- One\n" });
  expect(first).toContain("# Changelog\n");
  const second = changelogWith(first, { version: "0.4.0", last: "0.3.0", notes: "- Two\n" });
  expect(second.match(/^## .*$/gm)).toEqual(["## 0.4.0", "## 0.3.0"]);
  expect(second).toEndWith("## 0.3.0\n\n- One\n");
  const third = changelogWith(second, { version: "0.4.1", last: "0.3.0", notes: "- Two, right\n" });
  expect(third.match(/^## .*$/gm)).toEqual(["## 0.4.1", "## 0.3.0"]);
  expect(third).not.toContain("- Two\n");
});

test("the pull request is opened, then updated, and asks for its checks once it is pushed", async () => {
  const github = new GitHub();
  await commit("feat: Export (#1)");
  const main = await git("rev-parse", "HEAD");
  expect(await update(github.run, root, await proposed("0.2.0"))).toBe("Opened.");
  expect(github.changes).toEqual(["POST pulls", "workflow run ci.yml"]);
  const [parent, title, files] = await Promise.all([
    git("rev-parse", "origin/release/next^"),
    git("log", "-1", "--format=%an %s", "origin/release/next"),
    git("diff", "--name-only", "main~0", "origin/release/next"),
  ]);
  expect(parent).toBe(main);
  expect(title).toBe("github-actions[bot] chore: release 0.2.1");
  expect(files).toBe("");
  const changed = await git("diff", "--name-only", main, "origin/release/next");
  expect(changed.split("\n")).toEqual(["CHANGELOG.md", ...Object.keys(VERSION_FILES)].toSorted());

  await git("reset", "--quiet", "--hard", main);
  await commit("fix: Save twice (#2)");
  github.pulls = [{ number: 7 }];
  expect(await update(github.run, root, await proposed("0.2.0"))).toBe("Updated #7.");
  expect(github.changes.slice(2)).toEqual(["PATCH pulls/7", "workflow run ci.yml"]);
  // Made again from `main`, not added to.
  expect(await git("log", "--format=%s", "v0.2.0..origin/release/next")).toBe(
    "chore: release 0.2.1\nfix: Save twice (#2)\nfeat: Export (#1)",
  );
});

test("only the release pull request, merged, is a release, and only once CI passed", async () => {
  const github = new GitHub();
  const sha = await release("0.3.0");
  const repo = { full_name: "buildermaxi/agentdesign" };
  const pull = {
    merged_at: "2026-12-30T00:00:00Z",
    merge_commit_sha: sha,
    head: { ref: "release/next", repo },
    base: { ref: "main", repo },
  };
  // The version changed, but not by that pull request.
  expect(await versionReleasedBy(github.run, sha)).toBeNull();
  for (const other of [
    { ...pull, head: { ref: "feat/x", repo } },
    { ...pull, head: { ref: "release/next", repo: { full_name: "someone/agentdesign" } } },
    { ...pull, head: { ref: "release/next", repo: null } },
    { ...pull, base: { ref: "other", repo } },
    { ...pull, merge_commit_sha: "0".repeat(40) },
    { ...pull, merged_at: null },
  ]) {
    github.pulls = [other];
    // oxlint-disable-next-line no-await-in-loop -- the same GitHub, changed each time
    expect(await versionReleasedBy(github.run, sha)).toBeNull();
  }
  github.pulls = [pull];
  expect(await versionReleasedBy(github.run, sha)).toBe("0.3.0");
  const passed = github.checks;
  for (const checks of [
    [],
    [{ app: { slug: "github-actions" }, conclusion: "failure" }],
    [{ app: { slug: "another-app" }, conclusion: "success" }],
  ]) {
    github.checks = checks;
    // oxlint-disable-next-line no-await-in-loop -- the same GitHub, changed each time
    expect(await rejection(versionReleasedBy(github.run, sha))).toContain("CI did not pass");
  }
  github.checks = passed;
  // A commit that is on no branch of the repository.
  await git("commit", "--quiet", "--amend", "-m", "chore: release 0.3.0, elsewhere");
  const elsewhere = await git("rev-parse", "HEAD");
  github.pulls = [{ ...pull, merge_commit_sha: elsewhere }];
  expect(await rejection(versionReleasedBy(github.run, elsewhere))).toContain("merge-base");
});

test("a release is tried again from its own commit, whatever was merged since", async () => {
  const github = new GitHub();
  const sha = await release("0.3.0");
  await commit("ci: Repair the workflow (#10)");
  await git("fetch", "--quiet");
  expect(await rejection(releaseToTryAgain(github.run))).toContain("no release to try again");
  const repo = { full_name: "buildermaxi/agentdesign" };
  const [head, base] = [
    { ref: "release/next", repo },
    { ref: "main", repo },
  ];
  github.pulls = [{ merged_at: "2026-12-30T00:00:00Z", merge_commit_sha: sha, head, base }];
  expect(await releaseToTryAgain(github.run)).toEqual({ version: "0.3.0", commit: sha });
});

test("a release pull request that `main` had passed is refused, and one with the right version is ready", async () => {
  const github = new GitHub();
  await commit("fix: Save twice (#1)");
  await commit("feat!: Take one path (#2)");
  // Made before the last change, and merged after it.
  const sha = await release("0.2.1");
  const repo = { full_name: "buildermaxi/agentdesign" };
  const [head, base] = [
    { ref: "release/next", repo },
    { ref: "main", repo },
  ];
  github.pulls = [{ merged_at: "2026-12-30T00:00:00Z", merge_commit_sha: sha, head, base }];
  const why = await rejection(versionReleasedBy(github.run, sha));
  expect(why).toContain("0.2.1 was not made");
  expect(why).toContain("0.3.0");
  const next = await proposed("0.2.0");
  expect(next.version).toBe("0.3.0");
  expect(next.notes).toContain("Save twice");
  expect(next.notes).toContain("Take one path");
});

const rejection = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "It did not fail.",
    (error: Error) => error.message,
  );

/** What `bun run release` leaves. */
async function built(): Promise<string> {
  const to = join(folder, "built");
  await mkdir(to, { recursive: true });
  const all = FILES.filter((name) => name !== "SHA256SUMS");
  await Promise.all(all.map((name) => Bun.write(join(to, name), `the bytes of ${name}`)));
  // The images come from other machines, which `SHA256SUMS` was not written on.
  const names = all.filter((name) => !IMAGES.includes(name));
  const sums = names.map(
    (name) => `${sha256(new TextEncoder().encode(`the bytes of ${name}`))}  ${name}\n`,
  );
  await Bun.write(join(to, "SHA256SUMS"), sums.join(""));
  return to;
}

test("a release is public in one last step, once GitHub has all its files", async () => {
  const github = new GitHub();
  await commit("feat: Export (#1)");
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  // What a run that failed left.
  const left = released("0.3.0", true);
  github.releases.push(left);
  expect(await publish(github.run, asked, { dry: false, waitMs: 0 })).toBe("v0.3.0 is public.");
  const { id } = github.releases.at(-1)!;
  expect(github.changes).toEqual([
    `DELETE releases/${left.id}`,
    "release create v0.3.0",
    `PATCH releases/${id}`,
  ]);
  // Run again, it changes nothing more.
  expect(await publish(github.run, asked, { dry: false, waitMs: 0 })).toContain("already");
  expect(github.changes).toHaveLength(3);
});

test.each<[string, (github: GitHub) => void, string]>([
  [
    "a file is missing",
    (it) => (it.uploaded = (a) => (a.name === "install.sh" ? [] : [a])),
    "install.sh",
  ],
  [
    "a file is another",
    (it) => (it.uploaded = (a) => [{ ...a, digest: "sha256:0" }]),
    "SHA256SUMS",
  ],
  [
    "a file is half there",
    (it) => (it.uploaded = (a) => [{ ...a, state: "starter" }]),
    "SHA256SUMS",
  ],
  ["the upload fails", (it) => (it.failing = "release create"), "502"],
  ["the last step fails", (it) => (it.failing = "PATCH"), "502"],
])(
  "when %s, the version before stays the latest, and a second try works",
  async (_, breaks, why) => {
    const github = new GitHub();
    const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
    const whole = github.uploaded;
    breaks(github);
    expect(await rejection(publish(github.run, asked, { dry: false, waitMs: 0 }))).toContain(why);
    expect(lastPublished(github.releases)).toBe("0.2.0");
    expect(await git("tag", "--list")).toBe("v0.2.0");
    Object.assign(github, { uploaded: whole, failing: undefined });
    expect(await publish(github.run, asked, { dry: false, waitMs: 0 })).toBe("v0.3.0 is public.");
    expect(github.releases.filter((each) => each.tag_name === "v0.3.0")).toHaveLength(1);
  },
);

test("a draft someone wrote is never removed: the release waits for them", async () => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  github.releases.push(released("0.3.0", true, "someone"));
  const why = await rejection(publish(github.run, asked, { dry: false, waitMs: 0 }));
  expect(why).toContain("someone");
  expect(github.changes).toEqual([]);
});

test("when the answer to the last step is lost, it says what is so, or that it does not know", async () => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  github.lost = "PATCH";
  expect(await publish(github.run, asked, { dry: false, waitMs: 0 })).toBe("v0.3.0 is public.");

  expect(repair(asked, new Error("502"))).toContain("`latest` is still");
});

test.each<[string, (github: GitHub) => void]>([
  ["GitHub says nothing more", (it) => Object.assign(it, { lost: "PATCH", silent: true })],
  // Seen by the review of #127: made public, and listed as a draft for a while.
  ["it still lists the draft", (it) => Object.assign(it, { lost: "PATCH", stale: true })],
  ["the step may not have been done", (it) => (it.failing = "PATCH")],
])("when the answer is lost and %s, it says that it may be public, or not", async (_, breaks) => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  breaks(github);
  const error = await publish(github.run, asked, { dry: false, waitMs: 0 }).catch((e: Error) => e);
  const said = repair(asked, error as Error);
  expect(said).toContain("0.3.0 may be public, or not");
  expect(said).not.toContain("`latest` is still");
});

test("when GitHub refuses the last step, it is not public, and it says so", async () => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  Object.assign(github, { failing: "PATCH", failure: "gh: Resource not accessible (HTTP 403)" });
  const error = await publish(github.run, asked, { dry: false, waitMs: 0 }).catch((e: Error) => e);
  expect(repair(asked, error as Error)).toContain("0.3.0 was not published");
});

test("the app's images are among the files whose hashes are compared, and in `SHA256SUMS`", async () => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  const [image = ""] = IMAGES;
  github.uploaded = (a) => [a.name === image ? { ...a, digest: "sha256:0" } : a];
  expect(await rejection(publish(github.run, asked, { dry: false, waitMs: 0 }))).toContain(image);
  expect(lastPublished(github.releases)).toBe("0.2.0");
  const sums = await Bun.file(join(asked.folder, "SHA256SUMS")).text();
  for (const name of IMAGES) expect(sums.split(`  ${name}\n`)).toHaveLength(2);
  await rm(join(asked.folder, image));
  expect(await rejection(publish(github.run, asked, { dry: false, waitMs: 0 }))).toContain(image);
});

test("what was not built whole is not uploaded", async () => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  const fails = () => rejection(publish(github.run, asked, { dry: false, waitMs: 0 }));
  await Bun.write(join(asked.folder, "install.sh"), "other bytes");
  expect(await fails()).toContain("another hash for install.sh");
  await built();
  await Bun.write(join(asked.folder, "more.txt"), "");
  expect(await fails()).toContain("more.txt");
  await rm(join(asked.folder, "more.txt"));
  await rm(join(asked.folder, "agentdesign-linux-x64.tar.gz"));
  expect(await fails()).toContain("agentdesign-linux-x64.tar.gz");
  expect(github.changes).toEqual([]);
});

test("a version is used once, and never takes `latest` from a newer one", async () => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  const fails = () => rejection(publish(github.run, asked, { dry: false, waitMs: 0 }));
  github.releases.push(released("0.3.1"));
  expect(await fails()).toContain("0.3.1 is public, and newer");
  github.releases = [released("0.2.0"), released("0.3.0")];
  await git("tag", "v0.3.0", "v0.2.0");
  expect(await fails()).toContain("v0.3.0 is on another commit");
  expect(github.changes).toEqual([]);
});

test("a tag made by hand, where GitHub refuses it to the workflow, is taken as it is", async () => {
  const github = new GitHub();
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  await git("tag", "-a", "-m", "By hand", "v0.3.0", asked.commit);
  const make = github.run;
  // The tag is there: GitHub makes none.
  const run: Run = async (command) => (command.includes("PATCH") ? "" : make(command));
  expect(await publish(run, asked, { dry: false, waitMs: 0 })).toBe("v0.3.0 is public.");
  expect(repair(asked, new Error("why"))).toContain(
    `git push origin ${asked.commit}:refs/tags/v0.3.0`,
  );
});

test("a branch that has the version of the last release yet is rehearsed with all its files", async () => {
  const github = new GitHub();
  github.releases.push(released("0.1.0"));
  await git("tag", "v0.1.0");
  const head = await git("rev-parse", "HEAD");
  const asked = { version: "0.2.0", commit: head, folder: await built() };
  expect(await publish(github.run, asked, { dry: true })).toContain(IMAGES.join(", "));
  expect(github.changes).toEqual([]);
});

test("a rehearsal says the notes and changes nothing", async () => {
  const github = new GitHub();
  await commit("feat: Export (#1)");
  const asked = { version: "0.3.0", commit: await release("0.3.0"), folder: await built() };
  expect(await publish(github.run, asked, { dry: true })).toContain("- Export");
  expect(github.changes).toEqual([]);
});
