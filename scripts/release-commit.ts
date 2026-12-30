// The job `find` of `release.yml`: whether a commit of `main` is the release pull request, merged, and which
// version it is. No other commit makes a release, whatever it changes. One that is not on `main`, or that CI did
// not pass, is refused.

import { appendFile } from "node:fs/promises";
import {
  BRANCH,
  commitOfVersion,
  lastPublished,
  readReleases,
  ROOT,
  type Run,
  runIn,
  versionAt,
  versionDue,
} from "./release-notes.ts";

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
  const due = await versionDue(run, lastPublished(await readReleases(run)), commit);
  if (due !== null) {
    throw new Error(
      `${version} was not made: \`main\` had changed since the release pull request was, and is ${due} with what was merged.
It is made again as ${due}: merge that one.`,
    );
  }
  return version;
}

/** The release that `main` says, to try again: the pull request that gave its version. */
export async function releaseToTryAgain(run: Run): Promise<{ version: string; commit: string }> {
  const commit = await commitOfVersion(run, "origin/main");
  const version = await versionReleasedBy(run, commit);
  if (version !== null) return { version, commit };
  throw new Error(
    "There is no release to try again: no release pull request gave `main` its version.",
  );
}

if (import.meta.main) {
  const [which = "", ...rest] = process.argv.slice(2);
  if (!/^(?:[0-9a-f]{40}|--again|--rehearse)$/.test(which) || rest.length > 0) {
    console.error("Usage: bun scripts/release-commit.ts <full commit> | --again | --rehearse");
    process.exit(2);
  }
  const run = runIn(ROOT);
  let commit = which;
  let version: string | null;
  if (which === "--again") ({ version, commit } = await releaseToTryAgain(run));
  else if (which === "--rehearse") {
    // It publishes nothing, so it takes what is checked out: the release pull request before it is merged.
    commit = await run(["git", "rev-parse", "HEAD"]);
    version = await versionAt(run, commit);
  } else version = await versionReleasedBy(run, commit);
  console.log(version === null ? "Not a release." : `${version}, from ${commit}.`);
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined)
    await appendFile(output, `version=${version ?? ""}\ncommit=${commit}\n`);
}
