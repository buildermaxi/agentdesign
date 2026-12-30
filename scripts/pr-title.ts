// The job `title` of `ci.yml`: a pull request, as GitHub's API gives it, on the standard input. It reads the
// title of now, not the one of the event, so that a job run again sees one that was corrected.

import { readTitle, TYPES } from "./titles.ts";

/** What is wrong with a title, or `null`. */
export const wrongWith = (title: string): string | null =>
  readTitle(title).type !== null
    ? null
    : `"${title}" does not say what kind of change it is. Give the pull request a title such as
"feat: Export a board to PDF", or "fix(mcp): …", or "feat!: …" for what breaks something, with one of
${Object.keys(TYPES).join(", ")}. Then run the failed jobs again: no commit is needed.`;

if (import.meta.main) {
  const { title } = (await Bun.stdin.json()) as { title: string };
  const wrong = wrongWith(title);
  console.log(wrong ?? `"${title}" is well.`);
  process.exitCode = wrong === null ? 0 : 1;
}
