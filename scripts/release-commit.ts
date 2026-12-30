// The job `find` of `release.yml`: whether a commit of `main` is the release pull request, merged, and which
// version it is. No other commit makes a release, whatever it changes. One that is not on `main`, or that CI did
// not pass, is refused.

import { appendFile } from "node:fs/promises";
import { BRANCH, ROOT, type Run, runIn, versionAt } from "./release-notes.ts";

type Pull = {
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
};
type CheckRun = { app: { slug: string } | null; conclusion: string | null };

/** The version `commit` releases, or `null` when it releases none. */
export async function versionReleasedBy(run: Run, commit: string): Promise<string | null> {
  const at = `repos/{owner}/{repo}/commits/${commit}`;
  const pulls = JSON.parse(await run(["gh", "api", `${at}/pulls`])) as Pull[];
  const own = pulls.some(
    ({ merged_at, merge_commit_sha, head, base }) =>
      merged_at !== null &&
      merge_commit_sha === commit &&
      base.ref === "main" &&
      head.ref === BRANCH &&
      // A fork may have a branch of this name.
      head.repo?.full_name === base.repo.full_name,
  );
  if (!own) return null;
  await run(["git", "merge-base", "--is-ancestor", commit, "origin/main"]);
  const version = await versionAt(run, commit);
  const checks = await run(["gh", "api", `${at}/check-runs?check_name=check`]);
  const { check_runs: runs } = JSON.parse(checks) as { check_runs: CheckRun[] };
  if (!runs.some((each) => each.app?.slug === "github-actions" && each.conclusion === "success")) {
    throw new Error(
      `${version} was not made: CI did not pass on ${commit}. Run its failed jobs again, and this starts by itself.
If the code is wrong, merge a \`fix:\`: the release pull request then has the version after ${version}.`,
    );
  }
  return version;
}

if (import.meta.main) {
  const [commit = "", ...options] = process.argv.slice(2);
  if (!/^[0-9a-f]{40}$/.test(commit) || options.some((each) => each !== "--rehearse")) {
    console.error("Usage: bun scripts/release-commit.ts <full commit> [--rehearse]");
    process.exit(2);
  }
  const run = runIn(ROOT);
  // A rehearsal publishes nothing, so it takes any commit: the release pull request before it is merged.
  const version = options.includes("--rehearse")
    ? await versionAt(run, commit)
    : await versionReleasedBy(run, commit);
  console.log(version === null ? "Not a release." : `${version}, from ${commit}.`);
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined) await appendFile(output, `version=${version ?? ""}\n`);
}
