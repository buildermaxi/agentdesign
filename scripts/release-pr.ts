// `bun run release-pr [--update]`: the release pull request, with the next version and its notes. It says what it
// would be; `--update` writes it to its branch and to GitHub, as `release-pr.yml` does each time `main` changes.
// Merging it is what publishes (`release.yml`). `docs/releasing.md` is the guide.

import { join } from "node:path";
import {
  BRANCH,
  changelogWith,
  lastPublished,
  type Proposal,
  proposalAt,
  readReleases,
  releaseTitle,
  REPOSITORY,
  ROOT,
  type Run,
  runIn,
  VERSION_FILES,
  withVersion,
} from "./release-notes.ts";

const bodyOf = ({
  version,
  last,
  notes,
}: Proposal) => `Merging this publishes **${version}**, after ${last}. \
It is made again each time \`main\` changes, so an edit here is lost: correct the notes on the release, once it is out. \
If \`check\` stays "Expected", press "Approve workflows to run" below. [How a release is made](${REPOSITORY}/blob/main/docs/releasing.md).

---

${notes}`;

/** Writes `proposal` to its branch, over what was there, and opens or updates its pull request. */
export async function update(run: Run, root: string, proposal: Proposal): Promise<string> {
  const { version } = proposal;
  await Promise.all(
    Object.keys(VERSION_FILES).map(async (file) => {
      const path = join(root, file);
      await Bun.write(path, withVersion(file, await Bun.file(path).text(), version));
    }),
  );
  const changelog = Bun.file(join(root, "CHANGELOG.md"));
  const former = (await changelog.exists()) ? await changelog.text() : null;
  await Bun.write(changelog, changelogWith(former, proposal));
  await run(["git", "add", "CHANGELOG.md", ...Object.keys(VERSION_FILES)]);
  const bot = "github-actions[bot]";
  const author = [
    "-c",
    `user.name=${bot}`,
    "-c",
    `user.email=41898282+${bot}@users.noreply.github.com`,
  ];
  await run(["git", ...author, "commit", "--quiet", "-m", releaseTitle(version)]);
  await run(["git", "push", "--force", "origin", `HEAD:refs/heads/${BRANCH}`]);

  // `head` with the owner: a fork may have a branch of this name.
  const pulls = "repos/{owner}/{repo}/pulls";
  const asked = await run(["gh", "api", `${pulls}?state=open&base=main&head={owner}:${BRANCH}`]);
  const [open] = JSON.parse(asked) as { number: number }[];
  const fields = ["-f", `title=${releaseTitle(version)}`, "-f", `body=${bodyOf(proposal)}`];
  if (open === undefined) {
    const from = ["-f", `head=${BRANCH}`, "-f", "base=main"];
    await run(["gh", "api", "--method", "POST", pulls, ...from, ...fields]);
  } else {
    await run(["gh", "api", "--method", "PATCH", `${pulls}/${open.number}`, ...fields]);
  }
  // A push made with a workflow's token starts no check by itself, but may ask for one.
  await run(["gh", "workflow", "run", "ci.yml", "--ref", BRANCH]);
  return open === undefined ? "Opened." : `Updated #${open.number}.`;
}

if (import.meta.main) {
  const options = process.argv.slice(2);
  if (options.some((each) => each !== "--update")) {
    console.error("Usage: bun run release-pr [--update]");
    process.exit(2);
  }
  const run = runIn(ROOT);
  const proposal = await proposalAt(run, lastPublished(await readReleases(run)), "HEAD");
  if (typeof proposal === "string") console.log(proposal);
  else {
    console.log(`# ${releaseTitle(proposal.version)}\n\n${proposal.notes}`);
    console.log(
      options.includes("--update")
        ? await update(run, ROOT, proposal)
        : "Nothing was written: `--update` does.",
    );
  }
}
