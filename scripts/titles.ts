// The title of a pull request says what kind of change it is: squashed, it is the commit's, and `release-notes.ts`
// reads the next version and its notes from there. `pr-title.ts` refuses another one.

/** What a change may be. The first three, and what takes one back, reach who uses agentdesign: they make a version. */
export const TYPES = {
  feat: "New",
  fix: "Fixed",
  perf: "Faster",
  revert: "Taken back",
  docs: null,
  refactor: null,
  test: null,
  ci: null,
  build: null,
  chore: null,
} as const;
export type Type = keyof typeof TYPES;

/** `type: null`: a title that does not say. */
export type Title = { type: Type | null; scope: string; breaking: boolean; text: string };

export function readTitle(title: string): Title {
  const [, type = "", scope = "", mark, text = ""] =
    /^([a-z]+)(?:\(([^()]+)\))?(!)?: (\S.*)$/.exec(title) ?? [];
  if (Object.hasOwn(TYPES, type)) {
    return { type: type as Type, scope, breaking: mark !== undefined, text };
  }
  // Dependabot's own, where no commit before it had a type.
  if (/^Bump \S/.test(title)) return { type: "build", scope: "", breaking: false, text: title };
  return { type: null, scope: "", breaking: false, text: title };
}
