export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/** Object key (string) or array index (number). */
export type PathSegment = string | number;

export type Patch =
  | { op: "add"; path: PathSegment[]; value: JsonValue }
  | { op: "update"; path: PathSegment[]; value: JsonValue }
  | { op: "remove"; path: PathSegment[] };

export type PatchRejection =
  | "invalid-op"
  | "empty-path"
  | "forbidden-segment"
  | "invalid-segment"
  | "missing-parent"
  | "not-a-container"
  | "key-exists"
  | "key-missing"
  | "index-out-of-bounds"
  | "array-insert-remove"
  | "invalid-value";

export type ApplyPatchesResult =
  | { ok: true; inverse: Patch[] }
  | { ok: false; index: number; reason: PatchRejection; message: string };

type Failure = { ok: false; reason: PatchRejection; message: string };
type Applied = { ok: true; inverse: Patch };

/** Keys a patch path never goes through, and that a validated document never contains. */
export const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Applies `patches` to `target` in place, in order, and returns the patches that undo them.
 * All or nothing: if a patch is rejected (or throws, e.g. on a frozen object), the ones before it
 * are rolled back and `target` is left as it was. Inserted values are deep copies, so `target`
 * never shares an object with a patch.
 *
 * `target` must be a tree of JSON values (no object reachable by two paths) with no forbidden key
 * at any depth, as every value this function inserts is. Otherwise an inverse may share an object
 * with `target`, or be rejected when applied.
 */
export function applyPatches(target: JsonValue, patches: readonly Patch[]): ApplyPatchesResult {
  const undo: Patch[] = [];
  for (const [index, patch] of patches.entries()) {
    let result: Applied | Failure;
    try {
      result = applyOne(target, patch, true);
    } catch (error) {
      rollback(target, undo);
      throw error;
    }
    if (!result.ok) {
      rollback(target, undo);
      return { ok: false, index, reason: result.reason, message: result.message };
    }
    undo.push(result.inverse);
  }
  return { ok: true, inverse: undo.toReversed() };
}

/**
 * True when one of `a` and one of `b` write the same thing: the same path, or one inside the other.
 * What the first of two authors wrote is then lost under the second, or gone with what holds it.
 */
export function patchesOverlap(a: readonly Patch[], b: readonly Patch[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  /** The paths of `a`, by segment. `end`: one of them stops there. */
  type Step = { end: boolean; next: Map<PathSegment, Step> };
  const root: Step = { end: false, next: new Map() };
  for (const { path } of a) {
    let step = root;
    for (const segment of path) {
      let next = step.next.get(segment);
      if (next === undefined) step.next.set(segment, (next = { end: false, next: new Map() }));
      step = next;
    }
    step.end = true;
  }
  return b.some(({ path }) => {
    let step = root;
    for (const segment of path) {
      const next = step.next.get(segment);
      if (next === undefined) return false;
      if (next.end) return true;
      step = next;
    }
    return true;
  });
}

/**
 * Undoes the patches already applied in a failed batch. The old values held by `undo` were
 * detached from `target` and never returned to the caller, so they are put back without copying:
 * `target` gets its original objects back, not copies of them.
 */
function rollback(target: JsonValue, undo: readonly Patch[]): void {
  for (let i = undo.length - 1; i >= 0; i--) {
    const result = applyOne(target, undo[i] as Patch, false);
    if (!result.ok) throw new Error(`Patch rollback failed (${result.reason}): ${result.message}`);
  }
}

function applyOne(target: JsonValue, patch: Patch, copyValue: boolean): Applied | Failure {
  if (typeof patch !== "object" || patch === null) {
    return fail("invalid-op", "A patch must be an object.");
  }
  const { op, path } = patch;
  if (op !== "add" && op !== "update" && op !== "remove") {
    const shown = typeof op === "string" ? JSON.stringify(op) : `of type ${typeof op}`;
    return fail("invalid-op", `Unknown patch operation ${shown}.`);
  }
  if (!Array.isArray(path) || path.length === 0) {
    return fail("empty-path", "A patch path must contain at least one segment.");
  }
  for (const segment of path) {
    const invalid = checkSegment(segment);
    if (invalid !== undefined) return invalid;
  }

  let parent: JsonValue = target;
  for (let depth = 0; depth < path.length - 1; depth++) {
    const segment = path[depth] as PathSegment;
    const child = readChild(parent, segment, path, depth);
    if (!child.ok) return child;
    parent = child.value;
  }
  const last = path[path.length - 1] as PathSegment;
  const where = formatPath(path);

  // Called only once the slot is known to be valid, so a rejected patch copies nothing.
  // Rollback passes `copyValue: false` with inverses built here, whose values are trusted JSON.
  const raw: unknown = "value" in patch ? patch.value : undefined;
  const valueToInsert = (): { ok: true; value: JsonValue } | Failure =>
    copyValue ? copyJson(raw) : { ok: true, value: raw as JsonValue };

  if (Array.isArray(parent)) {
    if (typeof last !== "number") {
      return fail(
        "invalid-segment",
        `${where}: the parent is an array, so the last segment must be an index.`,
      );
    }
    if (op !== "update") {
      return fail(
        "array-insert-remove",
        `${where}: \`${op}\` on an array is not supported; use \`update\`.`,
      );
    }
    if (last >= parent.length) {
      return fail(
        "index-out-of-bounds",
        `${where}: index ${last} is outside an array of length ${parent.length}.`,
      );
    }
    const value = valueToInsert();
    if (!value.ok) return value;
    const old = parent[last] as JsonValue;
    parent[last] = value.value;
    return { ok: true, inverse: { op: "update", path: [...path], value: old } };
  }

  if (!isObject(parent)) {
    return fail("not-a-container", `${where}: the parent is not an object or an array.`);
  }
  if (typeof last !== "string") {
    return fail(
      "invalid-segment",
      `${where}: the parent is an object, so the last segment must be a key.`,
    );
  }
  const present = Object.hasOwn(parent, last);
  if (op === "add") {
    if (present)
      return fail("key-exists", `${where}: \`add\` needs an absent key, but it is present.`);
    const value = valueToInsert();
    if (!value.ok) return value;
    parent[last] = value.value;
    return { ok: true, inverse: { op: "remove", path: [...path] } };
  }
  if (!present)
    return fail("key-missing", `${where}: \`${op}\` needs a present key, but it is absent.`);
  const old = parent[last] as JsonValue;
  if (op === "update") {
    const value = valueToInsert();
    if (!value.ok) return value;
    parent[last] = value.value;
    return { ok: true, inverse: { op: "update", path: [...path], value: old } };
  }
  Reflect.deleteProperty(parent, last);
  return { ok: true, inverse: { op: "add", path: [...path], value: old } };
}

function checkSegment(segment: unknown): Failure | undefined {
  if (typeof segment === "string") {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      return fail("forbidden-segment", `The path segment ${JSON.stringify(segment)} is forbidden.`);
    }
    return undefined;
  }
  if (typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0)
    return undefined;
  return fail(
    "invalid-segment",
    `A path segment must be a string key or a non-negative integer index.`,
  );
}

function readChild(
  parent: JsonValue,
  segment: PathSegment,
  path: readonly PathSegment[],
  depth: number,
): { ok: true; value: JsonValue } | Failure {
  const where = formatPath(path.slice(0, depth + 1));
  if (Array.isArray(parent)) {
    if (typeof segment !== "number") {
      return fail(
        "invalid-segment",
        `${where}: the parent is an array, so the segment must be an index.`,
      );
    }
    if (segment >= parent.length) return fail("missing-parent", `${where} does not exist.`);
    return { ok: true, value: parent[segment] as JsonValue };
  }
  if (!isObject(parent)) {
    return fail("not-a-container", `${where}: the parent is not an object or an array.`);
  }
  if (typeof segment !== "string") {
    return fail(
      "invalid-segment",
      `${where}: the parent is an object, so the segment must be a key.`,
    );
  }
  if (!Object.hasOwn(parent, segment)) return fail("missing-parent", `${where} does not exist.`);
  return { ok: true, value: parent[segment] as JsonValue };
}

function isObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type CopyFrame = {
  source: object;
  copy: JsonValue[] | JsonObject;
  /** `null` when copying an array, own keys when copying a plain object. */
  keys: string[] | null;
  next: number;
};

/**
 * Deep copy of a JSON value, iterative so a deeply nested value cannot overflow the stack.
 * Rejects anything JSON cannot represent (cycles included) and forbidden keys.
 */
function copyJson(root: unknown): { ok: true; value: JsonValue } | Failure {
  const open = new Set<object>(); // objects being copied: meeting one again means a cycle
  const stack: CopyFrame[] = [];
  let failure: Failure | undefined;

  const enter = (value: unknown): JsonValue => {
    if (value === null || typeof value === "boolean" || typeof value === "string") {
      return value;
    }
    if (typeof value === "number") {
      if (Number.isFinite(value)) return value;
      failure = fail(
        "invalid-value",
        `The patch value contains ${value}, which JSON cannot represent.`,
      );
      return null;
    }
    if (typeof value !== "object") {
      failure = fail(
        "invalid-value",
        `The patch value contains a ${typeof value}, which is not JSON.`,
      );
      return null;
    }
    if (open.has(value)) {
      failure = fail("invalid-value", "The patch value contains a cycle.");
      return null;
    }
    if (Array.isArray(value)) {
      const copy: JsonValue[] = [];
      open.add(value);
      stack.push({ source: value, copy, keys: null, next: 0 });
      return copy;
    }
    if (!isPlainObject(value)) {
      failure = fail(
        "invalid-value",
        "The patch value contains an object that is not a plain object.",
      );
      return null;
    }
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i] as string;
      if (FORBIDDEN_SEGMENTS.has(key)) {
        failure = fail(
          "forbidden-segment",
          `The patch value contains the forbidden key ${JSON.stringify(key)}.`,
        );
        return null;
      }
    }
    const copy: JsonObject = {};
    open.add(value);
    stack.push({ source: value, copy, keys, next: 0 });
    return copy;
  };

  const top = enter(root);
  if (failure !== undefined) return failure;
  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as CopyFrame;
    const { source, copy, keys } = frame;
    if (keys === null) {
      const sourceArr = source as unknown[];
      if (frame.next >= sourceArr.length) {
        open.delete(source);
        stack.pop();
        continue;
      }
      const child = enter(sourceArr[frame.next++]);
      if (failure !== undefined) return failure;
      (copy as JsonValue[]).push(child);
    } else {
      if (frame.next >= keys.length) {
        open.delete(source);
        stack.pop();
        continue;
      }
      const key = keys[frame.next++] as string;
      const child = enter((source as Record<string, unknown>)[key]);
      if (failure !== undefined) return failure;
      (copy as JsonObject)[key] = child;
    }
  }
  return { ok: true, value: top };
}

function formatPath(path: readonly PathSegment[]): string {
  return `\`${JSON.stringify(path)}\``;
}

function fail(reason: PatchRejection, message: string): Failure {
  return { ok: false, reason, message };
}
