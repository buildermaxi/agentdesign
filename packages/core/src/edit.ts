import type { ExecuteResult } from "./commands/registry.ts";
import type { NodeId } from "./document.ts";
import { createIdGenerator, type IdGenerator } from "./ids.ts";
import { type Patch, patchesOverlap } from "./patch.ts";

/**
 * An edit made in a view before its host knows of it (#267): commands that ran on the view's copy,
 * and run again on the host's document. Both decide with `runEdit` whether they still do the same.
 */

/**
 * A command as the view ran it. `copied`: the nodes it copied, in the order of the copies' IDs; `created`:
 * the IDs it was given, in order. What the person does next names those, so they must be the same
 * again.
 */
export type EditCommand = {
  name: string;
  input: unknown;
  copied: readonly NodeId[];
  created: readonly string[];
};

/**
 * How an edit goes in the history: a `gesture` is one entry that never takes more. A `command` is
 * one that may, and one `merged` came so soon after the view's last command that both are one.
 */
export type EditEntry = "gesture" | "command" | "merged";

export type Edit = {
  /** What the IDs it creates end with (`createIdGenerator`): its own, for each edit of each view. */
  ids: string;
  entry: EditEntry;
  commands: readonly EditCommand[];
};

/** What the IDs of a view's edits start their suffix with: always as long, so none reads as another's. */
export const EDIT_VIEW_LENGTH = 6;
export const EDIT_IDS = /^[0-9a-z]{7,24}$/;

/** What the IDs of edit `n` of the view `view` end with. */
export function editIds(view: string, n: number): string {
  if (!/^[0-9a-z]+$/.test(view) || view.length !== EDIT_VIEW_LENGTH) {
    throw new Error(`"${view}" does not tell the edits of a view apart.`);
  }
  return `${view}${n.toString(36)}`;
}

/** The IDs edit `suffix` creates after those of `commands`. */
export function editIdsAfter(suffix: string, commands: readonly EditCommand[]): IdGenerator {
  const last = commands.findLast(({ created }) => created.length > 0)?.created.at(-1);
  return createIdGenerator(suffix, last === undefined ? 0 : Number.parseInt(last, 36));
}

/** `ids`, with what a command run with it takes: the IDs it is given, and the nodes it copies. */
export function recordIds(ids: IdGenerator): {
  ids: IdGenerator;
  given: string[];
  copied: NodeId[];
} {
  const given: string[] = [];
  const copied: NodeId[] = [];
  return {
    given,
    copied,
    ids: {
      next(doc) {
        const id = ids.next(doc);
        given.push(id);
        return id;
      },
      copying: (nodeId) => void copied.push(nodeId),
    },
  };
}

export type EditFailure =
  | Extract<ExecuteResult<unknown>, { ok: false }>
  | { ok: false; reason: "conflict"; message: string };

/**
 * Runs the commands of `edit` again, each by `run`, on `doc` as it is now, over `theirs`: what
 * someone else changed since they first ran, which the person had not seen. It fails when:
 * - a command does;
 * - one copies other nodes than the first time, or creates other IDs: what follows, in this edit or
 *   in the next, would change the wrong ones;
 * - they write what `theirs` wrote.
 * What ran before a failure stays: taking it back is the caller's. `ids`: those that come next.
 */
export function runEdit(
  edit: Pick<Edit, "ids" | "commands">,
  theirs: readonly Patch[],
  run: (name: string, input: unknown, ids: IdGenerator) => ExecuteResult<unknown>,
): { ok: true; patches: Patch[]; ids: IdGenerator } | EditFailure {
  const ids = createIdGenerator(edit.ids);
  const made: Patch[][] = [];
  for (const command of edit.commands) {
    const { name, input, copied, created } = command;
    const recorded = recordIds(ids);
    const result = run(name, input, recorded.ids);
    if (!result.ok) return { ...result, message: `${name}: ${result.message}` };
    made.push(result.patches);
    if (!sameList(recorded.copied, copied) || !sameList(recorded.given, created)) {
      return conflict("Someone else changed what this was made from first.");
    }
  }
  const patches = made.flat();
  if (patchesOverlap(theirs, patches)) {
    return conflict("Someone else changed the same thing first.");
  }
  return { ok: true, patches, ids };
}

const conflict = (message: string): EditFailure => ({ ok: false, reason: "conflict", message });

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((one, i) => one === b[i]);

/** The commands a gesture repeats, and what of their input changes each time. */
const REPEATED: Readonly<Record<string, ReadonlySet<string>>> = {
  setStyles: new Set(["value"]),
  setText: new Set(["text", "edited"]),
  setArtboardPositions: new Set(["x", "y"]),
  setToken: new Set(["value"]),
  moveNodes: new Set(["parent", "index"]),
};

/** What a repeated command writes, whatever the values; `null` for one that is not repeated. */
function repeatedKey({ name, input }: EditCommand): string | null {
  if (!Object.hasOwn(REPEATED, name)) return null;
  const varying = REPEATED[name] as ReadonlySet<string>;
  const shape = JSON.stringify(input, (key, value: unknown) => (varying.has(key) ? 0 : value));
  return `${name} ${shape}`;
}

/**
 * `commands` without those a later one repeats on the same things: a drag runs one per move of the
 * pointer, and only the last says where it ended. Likely to do the same, not sure to: the caller
 * checks.
 */
export function withoutRepeated(commands: readonly EditCommand[]): readonly EditCommand[] {
  const later = new Set<string>();
  const kept = commands.toReversed().filter((command) => {
    const key = repeatedKey(command);
    if (key === null) return true;
    if (later.has(key)) return false;
    later.add(key);
    return true;
  });
  return kept.length === commands.length ? commands : kept.toReversed();
}
