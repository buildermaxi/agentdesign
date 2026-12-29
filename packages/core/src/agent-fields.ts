/** What the reports about agents are made of, and how each part is checked. */

/** The most calls the app keeps. */
export const MAX_AGENT_CALLS = 100;
/** The longest name of a client or a tool the panel gets: both are the client's own words. */
export const MAX_AGENT_NAME_LENGTH = 200;

/** Each of at most `max` items as `read` gives it; `undefined` when one is not valid. */
export function readItems<T>(
  value: unknown,
  max: number,
  read: (item: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const items: T[] = [];
  for (const item of value as unknown[]) {
    const one = read(item);
    if (one === undefined) return undefined;
    items.push(one);
  }
  return items;
}

/** A client names itself and its tools: anything but too long a text. */
export function isName(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_AGENT_NAME_LENGTH;
}

export function isTime(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

export function hasExactly(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
