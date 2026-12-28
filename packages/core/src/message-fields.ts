import type { Patch } from "./patch.ts";
import type { Author } from "./session.ts";

/**
 * What the validators of messages share: those of the app's IPC (`bridge.ts`) and those of the
 * network (`sync-protocol.ts`). Each reads an `unknown` and never throws.
 */

export type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

export type Fields = Record<string, unknown>;

/** `value` read as a list of at most `max` items, each read by `read`; `undefined` if any fails. */
export function readList<T>(
  value: unknown,
  max: number,
  read: (item: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const items: T[] = [];
  for (const item of value) {
    const checked = read(item);
    if (checked === undefined) return undefined;
    items.push(checked);
  }
  return items;
}

export function copyAuthor(author: Author): Author {
  return author.kind === "human" ? { kind: "human" } : { kind: "agent", id: author.id };
}

/** True for a valid `Author`: what `Session.execute` accepts. */
export function isAuthor(value: unknown): value is Author {
  if (!isFields(value)) return false;
  if (value.kind === "human") return exactKeys(value, ["kind"]) === undefined;
  return (
    value.kind === "agent" &&
    typeof value.id === "string" &&
    exactKeys(value, ["kind", "id"]) === undefined
  );
}

export function isPatch(value: unknown): value is Patch {
  if (!isFields(value)) return false;
  const { op, path } = value;
  if (!Array.isArray(path) || path.length === 0) return false;
  const segmentsOk = path.every(
    (segment) => typeof segment === "string" || isNonNegativeInteger(segment),
  );
  if (!segmentsOk) return false;
  if (op === "remove") return exactKeys(value, ["op", "path"]) === undefined;
  return (
    (op === "add" || op === "update") && exactKeys(value, ["op", "path", "value"]) === undefined
  );
}

export function readMessage(value: unknown): ParseResult<Fields> {
  if (!isFields(value)) return invalid("A message must be an object.");
  if (typeof value.type !== "string") return invalid("A message must have a string `type`.");
  return valid(value);
}

export function isFields(value: unknown): value is Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A failure naming the first key of `value` that is not in `keys`, or the first missing one. */
export function exactKeys(
  value: Fields,
  keys: readonly string[],
): { ok: false; message: string } | undefined {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) return invalid(`Unexpected field ${describe(key)}.`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) return invalid(`Missing field ${describe(key)}.`);
  }
  return undefined;
}

export function isId(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

/** A text that says something, or none. */
export function isTextOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value !== "");
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : `of type ${typeof value}`;
}

export function valid<T>(value: T): ParseResult<T> {
  return { ok: true, value };
}

export function invalid(message: string): { ok: false; message: string } {
  return { ok: false, message };
}
