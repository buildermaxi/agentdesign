import type { MeasuredWidths, Unmeasured } from "../artboards.ts";
import type { Document, NodeId } from "../document.ts";
import type { IdGenerator } from "../ids.ts";
import type { Patch } from "../patch.ts";
import type { Author } from "../session.ts";

/**
 * What a command may use besides the document. A session gives every command the `author` who runs
 * it and the `time` (milliseconds since the epoch, from the caller: `core` reads no clock); only the
 * commands that record them (the comments) need them, and refuse to run without them. `widths`: the
 * rendered widths the caller measured, for the commands that place artboards; with it, one that needs
 * a width it lacks refuses and says which (`unmeasured`), so the caller measures it and asks again.
 */
export type CommandContext = {
  ids: IdGenerator;
  author?: Author;
  time?: number;
  widths?: MeasuredWidths | undefined;
};

export type InputResult<I> = { ok: true; value: I } | { ok: false; message: string };

export type ComputeOutcome<O> =
  | { ok: true; patches: Patch[]; output: O }
  | { ok: false; message: string; unknownIds?: string[]; unmeasured?: Unmeasured };

/**
 * A registered change to the document. Every change goes through one.
 *
 * Input problems that do not depend on the document (wrong type, extra key, invalid name or tag)
 * are reported by `parseInput`. Problems that depend on it (unknown ID, nesting, index out of
 * bounds) are reported by `compute`. A command never writes an inverse: the applier builds it.
 */
export type Command<I, O> = {
  /** Turns an outside value into the command's input. Reads nothing else; may throw on a hostile value. */
  parseInput(input: unknown): InputResult<I>;
  /** Pure: reads `doc` without modifying it and returns the patches that make the change. */
  compute(doc: Document, input: I, context: CommandContext): ComputeOutcome<O>;
};

export function invalid(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

/**
 * A plain object with all of `required` and nothing outside `required` and `optional`. Returns a
 * fresh copy of its own fields, so the command never reads the caller's object again.
 */
export function readObject(
  input: unknown,
  required: readonly string[],
  optional: readonly string[],
): InputResult<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("The input must be an object.");
  }
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) {
    return invalid("The input must be a plain object.");
  }
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (!required.includes(key) && !optional.includes(key)) {
      return invalid(`Unknown key \`${key}\`.`);
    }
    fields[key] = (input as Record<string, unknown>)[key];
  }
  for (const key of required) {
    if (!Object.hasOwn(fields, key)) return invalid(`\`${key}\` is missing.`);
  }
  return { ok: true, value: fields };
}

/** A non-empty array of strings, copied. */
export function readIdList(value: unknown, field: string): InputResult<NodeId[]> {
  if (!Array.isArray(value)) return invalid(`\`${field}\` must be an array of IDs.`);
  if (value.length === 0) return invalid(`\`${field}\` must not be empty.`);
  const ids: NodeId[] = [];
  for (const id of value as unknown[]) {
    if (typeof id !== "string") return invalid(`\`${field}\` must only contain strings.`);
    ids.push(id);
  }
  return { ok: true, value: ids };
}

/** A position among children: a non-negative integer, or absent for "at the end". */
export function readIndex(value: unknown): InputResult<number | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return invalid("`index` must be a non-negative integer.");
  }
  return { ok: true, value };
}

/**
 * Said when an `index` past the end is read as the end (#129): `index` as given, `used` the end it
 * was read as.
 */
export type IndexDiagnostic = {
  reason: "index-clamped";
  message: string;
  index: number;
  used: number;
};

/**
 * Where an `index` among `count` places goes: as given when in range, the end when absent or past
 * it, the latter with a diagnostic. `among` says what is counted, e.g. "the parent has 3 children
 * here".
 */
export function clampIndex(
  index: number | undefined,
  count: number,
  among: string,
): { index: number; diagnostics: IndexDiagnostic[] } {
  if (index === undefined || index <= count) return { index: index ?? count, diagnostics: [] };
  return {
    index: count,
    diagnostics: [
      {
        reason: "index-clamped",
        message: `\`index\` ${index} is past the end (${among}): placed at the end, index ${count}.`,
        index,
        used: count,
      },
    ],
  };
}

/** `output` with `diagnostics` when there is one: a call with nothing to say keeps its shape. */
export function withDiagnostics<O extends object>(
  output: O,
  diagnostics: readonly IndexDiagnostic[],
): O & { diagnostics?: IndexDiagnostic[] } {
  return diagnostics.length === 0 ? output : { ...output, diagnostics: [...diagnostics] };
}

/** What `clampIndex` says the parent holds. */
export function childCount(count: number): string {
  return `the parent has ${count} ${count === 1 ? "child" : "children"} here`;
}

export function hasNode(doc: Document, id: string): boolean {
  return Object.hasOwn(doc.nodes, id);
}

export function hasPage(doc: Document, id: string): boolean {
  return Object.hasOwn(doc.pages, id);
}
