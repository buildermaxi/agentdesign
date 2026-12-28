import { listedUpTo } from "@opendesign/core";
import type { OpenDocument, OpenDocuments } from "./documents.ts";

/**
 * What a tool adds to a refusal of IDs its document has nothing for (#198), after `core` named them
 * (`missingNodes`): why that may be and where to find the right ones, and, as only this package sees
 * every open document, which of them holds an ID. The same words for every tool.
 */

/** An open document, other than the one a call reached, and those of its unknown IDs it holds. */
export type Elsewhere = { path: string; ids: ReadonlySet<string> };

/**
 * The open documents besides `reached` that hold some of `ids`, in the order of the tabs. One that
 * does not answer is left out: this only adds to a refusal.
 */
export async function findElsewhere(
  ids: readonly string[],
  documents: OpenDocuments,
  reached: OpenDocument | null,
): Promise<Elsewhere[]> {
  const others = documents.list().filter((document) => document !== reached);
  const answers = await Promise.all(others.map(({ host }) => host.holds(ids)));
  // One that closed meanwhile is out.
  const still = new Set(documents.list());
  return others.flatMap((document, i) => {
    const { path } = document;
    const answer = answers[i];
    if (!still.has(document) || path === null || answer?.ok !== true || answer.ids.length === 0)
      return [];
    return [{ path, ids: new Set(answer.ids) }];
  });
}

/**
 * What follows `core`'s sentence naming the unknown `ids`. An ID held elsewhere may be of another
 * kind there (a page, a comment), hence the check before the call is made again.
 */
export function recoveryHint(ids: readonly string[], elsewhere: readonly Elsewhere[]): string {
  const sentences = [
    "An unknown ID was deleted, never existed or belongs to another document: get_tree and " +
      "find_nodes give the IDs of this one.",
  ];
  for (const { path, ids: held } of elsewhere) {
    const there = ids.filter((id) => held.has(id)).map((id) => `\`${id}\``);
    if (there.length === 0) continue;
    sentences.push(
      `${listedUpTo(there)} ${there.length === 1 ? "is" : "are"} in \`${path}\`, also open: ` +
        "check it there, then make another call for it, with that `file`.",
    );
  }
  return sentences.join(" ");
}
