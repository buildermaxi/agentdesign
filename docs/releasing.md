# Releasing

A release is one pull request to merge: `chore: release <version>`, from the branch `release/next`. It is always ready, with the next
version and its notes. Merging it publishes, and nothing else does.

- [How it goes](#how-it-goes)
- [Titles make the notes](#titles-make-the-notes)
- [Settings of the repository](#settings-of-the-repository)
- [The app for a Mac](#the-app-for-a-mac)
- [When a release fails](#when-a-release-fails)
- [Try it without publishing](#try-it-without-publishing)

## How it goes

1. Each time `main` changes, `release-pr.yml` makes the pull request again, from the titles of what was merged since the last version
   that is public. It changes the version (`packages/desktop/package.json`, `packages/core/src/build-version.ts`, `bun.lock`) and
   `CHANGELOG.md`. With nothing for who uses agentdesign, there is no pull request.
2. It asks for the checks of that branch, and their result shows on the pull request as `check`.
3. You merge it, when you want to. If something was merged just before, wait for the *Release pull request* run to end: until then
   the changelog does not have it. If it asks for a higher version, the release is refused, and the pull request is made again.
4. CI runs on that commit of `main`. Once it passed, `release.yml` builds the files with no right to publish: those of a server on
   Linux, and the app on a Mac of each processor, where it is opened from its disk image. It uploads them to a draft,
   compares what GitHub has with what was built, and only then makes it public, with its tag and as `latest`.
5. `verify-release.yml` downloads what is public as anyone does, and installs it on x64 and arm64.

The notes are those of the pull request. To say more, such as what to back up before a new file format, edit the release on GitHub once
it is out.

## Titles make the notes

| Title | Under | Next version, under 1.0 |
|---|---|---|
| `feat: …` | New | patch |
| `fix: …`, `perf: …`, `revert: …` | Fixed, Faster, Taken back | patch |
| any type with `!`, as `feat!: …` | Breaking changes | minor |
| `docs`, `refactor`, `test`, `ci`, `build`, `chore` | Behind the scenes | none of their own |
| no type: from before this rule | Changes | patch |

So 0.3.0 is followed by 0.3.1, 0.3.2…, and 0.4.0 comes only when something breaks for who uses agentdesign. From 1.0 on, what is new
is a minor version, and what breaks something a major one.

`feat(mcp): …` says the part it is about. CI refuses a pull request with no type, and `edited title` shows in red
when a later edit takes it away; Dependabot's `Bump …` counts as `build`. The rule
starts after 0.2.0. The version of the file format and the ones of the protocols are apart: no release changes them.

## Settings of the repository

The owner sets these on GitHub, in **Settings**:

| Where | Set | Without it |
|---|---|---|
| Actions → General → Workflow permissions | "Allow GitHub Actions to create and approve pull requests". Leave "Read repository contents" as it is | `release-pr.yml` fails each time `main` changes, and there is no pull request |
| General → Pull Requests → Allow squash merging → Default commit message | "Pull request title and commit details" | the squash of a pull request with one commit has that commit's title, which nothing checked |
| General → Pull Requests | only "Allow squash merging" | a merge commit counts as a change with no type, a rebase brings titles that nothing checked |

No token or GitHub App is needed. A workflow's own token starts no other workflow, but for one it asks for by name, and GitHub counts
the jobs of such a run in no pull request: so `ci.yml` writes their result as a status of the commit, which it does count. If `check` stays
"Expected" on the release pull request all the same, press "Approve workflows to run" on it: the checks then run as for any other.

## The app for a Mac

`bun run dmg <version>`, on a Mac, makes `out/dmg/AgentDesign-macos-<arch>.dmg` for the processor of that Mac, and
`packages/desktop/tests/installed-app.ts` opens it as a person does. CI does both for each pull request. A release has the two
images from 0.3.0 on, and their hashes in `SHA256SUMS` with those of the server.

Apple does not know the app: it is signed "ad hoc", by nobody, so macOS asks the person at the first start
([what they click](on-your-computer.md#the-first-time-on-a-mac)). Its identifier, `io.github.buildermaxi.agentdesign`, never changes: with
another, a Mac would take it for another app.

## When a release fails

`latest` stays on the version before until the last step, which makes all of it public at once. The summary of the run says what
happened. What is left is at most a draft, which only who writes to the repository sees and the next try removes.

- **CI failed on the commit of the release**: run its failed jobs again. The release goes on by itself once it passed.
- **GitHub or the network failed**: run the failed jobs of the *Release* run again.
- **The workflow was wrong**: merge its repair, then Actions → Release → Run workflow, on `main`, with "Publish". It finds the commit
  of the release by itself.
- **GitHub refuses the tag**: a workflow's token cannot tag a commit whose workflows are not those of `main` any more. Make it by
  hand, `git push origin <commit>:refs/tags/v<version>`, then run the failed jobs again.
- **The code was wrong**: merge a `fix:`. The release pull request then has the version after, and tells all since the last one that
  is public. A number is used once.
- **Someone has a draft of that version**: it is never removed. Keep what it says elsewhere, delete it, then run the failed jobs again.
- **It is public, and `verify` failed**: the summary has the command that repairs each thing.

## Try it without publishing

- `bun run release-pr`: the version and the notes there would be now. It only reads.
- Actions → Release → Run workflow, on `release/next` and without "Publish": builds the next release and says what would be published.
- `bun run release <version>` builds the files on your machine.
