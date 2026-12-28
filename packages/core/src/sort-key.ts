/**
 * Fractional sort keys: the order of a parent's children (`relations[id].sortKey`).
 *
 * Standard fractional indexing, after David Greenspan's "Implementing Fractional Indexing"
 * (the algorithm behind rocicorp/fractional-indexing, CC0-1.0). This is a fresh implementation.
 *
 * A key is an integer part followed by an optional fraction, in base 62 (`0-9A-Za-z`, ASCII order):
 * - the integer part's first character sets its length: `a`..`z` are 2..27 characters (zero and up),
 *   `Z`..`A` are 2..27 characters (negative, going down). `a0` is zero, `Zz` is minus one;
 * - the fraction never ends with `0`, so there is always room below and above it.
 * Keys compare with plain `<` on strings.
 */
export type SortKey = string;

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ZERO = "0";
const LAST = "z";
/** The lowest integer part. It is not a valid key on its own: nothing could be placed before it. */
const SMALLEST_INTEGER = "A" + ZERO.repeat(26);

/** Length of an integer part from its first character, or 0 if that character cannot start a key. */
function integerLength(head: string): number {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  if (head >= "A" && head <= "Z") return "Z".charCodeAt(0) - head.charCodeAt(0) + 2;
  return 0;
}

/** True for exactly the strings that `keyBetween` and `keysBetween` accept as bounds. Never throws. */
export function isSortKey(value: unknown): value is SortKey {
  if (typeof value !== "string") return false;
  const length = integerLength(value.charAt(0));
  if (length === 0 || value.length < length) return false;
  for (let i = 1; i < value.length; i++) {
    if (!DIGITS.includes(value.charAt(i))) return false;
  }
  if (value.length > length && value.endsWith(ZERO)) return false;
  return value !== SMALLEST_INTEGER;
}

/**
 * Returns a key strictly between `before` and `after`. `null` means no bound (start or end of the list).
 * Throws if a bound is not a sort key or if `before >= after`: bounds come from `core`, so that is a bug.
 */
export function keyBetween(before: SortKey | null, after: SortKey | null): SortKey {
  assertBounds("keyBetween", before, after);
  return between(before, after);
}

/**
 * Returns `count` strictly increasing keys, all strictly between `before` and `after`.
 * Between two keys the interval is bisected, so key length grows with log(count), unlike chained
 * `keyBetween` calls. Towards an open end each key is the next integer, which already stays short.
 * Throws on invalid bounds (as `keyBetween`) or if `count` is not a non-negative integer.
 */
export function keysBetween(
  before: SortKey | null,
  after: SortKey | null,
  count: number,
): SortKey[] {
  assertBounds("keysBetween", before, after);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError(`keysBetween: count must be a non-negative integer, got ${count}.`);
  }
  return spread(before, after, count);
}

function assertBounds(caller: string, before: SortKey | null, after: SortKey | null): void {
  if (before !== null && !isSortKey(before)) {
    throw new TypeError(`${caller}: invalid lower bound ${JSON.stringify(before)}.`);
  }
  if (after !== null && !isSortKey(after)) {
    throw new TypeError(`${caller}: invalid upper bound ${JSON.stringify(after)}.`);
  }
  if (before !== null && after !== null && before >= after) {
    throw new RangeError(
      `${caller}: lower bound ${JSON.stringify(before)} must be below ${JSON.stringify(after)}.`,
    );
  }
}

function spread(before: SortKey | null, after: SortKey | null, count: number): SortKey[] {
  if (count === 0) return [];
  if (before !== null && after !== null) {
    const middle = between(before, after);
    const below = Math.floor(count / 2);
    return [...spread(before, middle, below), middle, ...spread(middle, after, count - below - 1)];
  }
  const keys: SortKey[] = [];
  if (after === null) {
    let key = before;
    for (let i = 0; i < count; i++) keys.push((key = between(key, null)));
    return keys;
  }
  let key: SortKey = after;
  for (let i = 0; i < count; i++) keys.push((key = between(null, key)));
  return keys.toReversed();
}

/** `keyBetween` without validation: bounds are valid keys and `before < after`. */
function between(before: SortKey | null, after: SortKey | null): SortKey {
  if (before === null) {
    if (after === null) return "a" + ZERO;
    const integer = integerPart(after);
    const fraction = after.slice(integer.length);
    if (integer === SMALLEST_INTEGER) return integer + midpoint("", fraction);
    if (fraction !== "") return integer;
    const lower = decrementInteger(integer);
    return lower === null || lower === SMALLEST_INTEGER
      ? SMALLEST_INTEGER + midpoint("", null)
      : lower;
  }

  const integer = integerPart(before);
  const fraction = before.slice(integer.length);
  if (after === null) {
    const higher = incrementInteger(integer);
    return higher ?? integer + midpoint(fraction, null);
  }

  const afterInteger = integerPart(after);
  if (integer === afterInteger) {
    return integer + midpoint(fraction, after.slice(afterInteger.length));
  }
  const higher = incrementInteger(integer);
  // Integer parts never prefix one another, so anything starting with `integer` is below `after`.
  return higher !== null && higher < after ? higher : integer + midpoint(fraction, null);
}

function integerPart(key: SortKey): string {
  return key.slice(0, integerLength(key.charAt(0)));
}

/**
 * A fraction strictly between `lower` and `upper` (`null`: no upper bound), read as base-62 digits
 * after the point. Requires `lower < upper` and neither ending with `0`; the result does not either.
 * Loops rather than recursing, so a long key read from a file cannot overflow the stack.
 */
function midpoint(lower: string, upper: string | null): string {
  if (upper === null) return midpointAbove(lower);
  let shared = 0;
  while ((lower.charAt(shared) || ZERO) === upper.charAt(shared)) shared++;
  const low = shared < lower.length ? DIGITS.indexOf(lower.charAt(shared)) : 0;
  const high = DIGITS.indexOf(upper.charAt(shared));
  const prefix = upper.slice(0, shared);
  if (high - low > 1) return prefix + DIGITS.charAt(Math.round((low + high) / 2));
  // Adjacent digits: keep upper's digit if upper continues past it, else go above lower's tail.
  if (upper.length > shared + 1) return upper.slice(0, shared + 1);
  return prefix + DIGITS.charAt(low) + midpointAbove(lower.slice(shared + 1));
}

/** A fraction above `lower` with no upper bound: keep its leading `z`s, then a digit halfway up. */
function midpointAbove(lower: string): string {
  let last = 0;
  while (lower.charAt(last) === LAST) last++;
  const low = last < lower.length ? DIGITS.indexOf(lower.charAt(last)) : 0;
  return lower.slice(0, last) + DIGITS.charAt(Math.round((low + DIGITS.length) / 2));
}

/** The next integer part, or `null` above the largest one. */
function incrementInteger(integer: string): string | null {
  const head = integer.charAt(0);
  const body = integer.slice(1);
  let i = body.length - 1;
  while (i >= 0 && body.charAt(i) === LAST) i--;
  if (i >= 0) {
    const digit = DIGITS.charAt(DIGITS.indexOf(body.charAt(i)) + 1);
    return head + body.slice(0, i) + digit + ZERO.repeat(body.length - 1 - i);
  }
  if (head === "z") return null;
  const next = head === "Z" ? "a" : String.fromCharCode(head.charCodeAt(0) + 1);
  return next + ZERO.repeat(integerLength(next) - 1);
}

/** The previous integer part, or `null` below the smallest one. */
function decrementInteger(integer: string): string | null {
  const head = integer.charAt(0);
  const body = integer.slice(1);
  let i = body.length - 1;
  while (i >= 0 && body.charAt(i) === ZERO) i--;
  if (i >= 0) {
    const digit = DIGITS.charAt(DIGITS.indexOf(body.charAt(i)) - 1);
    return head + body.slice(0, i) + digit + LAST.repeat(body.length - 1 - i);
  }
  if (head === "A") return null;
  const previous = head === "a" ? "Z" : String.fromCharCode(head.charCodeAt(0) - 1);
  return previous + LAST.repeat(integerLength(previous) - 1);
}
