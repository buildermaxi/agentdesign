import type { Document, NodeId, PageId, ParentId } from "./document.ts";
import type { JsonValue } from "./patch.ts";
import { childrenIndex } from "./tree.ts";

/**
 * One property that differs: its name (`styles.color` for a style, `values.dark` for a token's value
 * in a mode) and its JSON value before and after, `null` where it is absent.
 */
export type PropertyChange = { property: string; before: JsonValue; after: JsonValue };

/** Something that is in both documents and differs, with every property that differs. */
export type ChangedItem = { id: string; properties: PropertyChange[] };

/** A node whose parent or place among its siblings changed. */
export type MovedNode = {
  id: NodeId;
  from: { parent: ParentId; index: number };
  to: { parent: ParentId; index: number };
};

/** What differs from one document to another: what a transaction's block changes (#73). */
export type DocumentDiff = {
  nodes: {
    added: NodeId[];
    removed: NodeId[];
    moved: MovedNode[];
    /** Nodes in both, with what differs: their fields, each style, an artboard's position. */
    changed: ChangedItem[];
  };
  pages: { added: PageId[]; removed: PageId[]; changed: ChangedItem[] };
  /** The order of the token modes, when it differs. */
  modes: { before: string[]; after: string[] } | null;
  tokens: { added: string[]; removed: string[]; changed: ChangedItem[] };
  comments: { added: string[]; removed: string[]; changed: ChangedItem[] };
  /** The project notes, when they differ: `null` where there are none. */
  notes: { before: string | null; after: string | null } | null;
};

/** True when `diff` lists nothing. */
export function isEmptyDiff(diff: DocumentDiff): boolean {
  const { nodes, pages, modes, tokens, comments, notes } = diff;
  return (
    nodes.added.length + nodes.removed.length + nodes.moved.length + nodes.changed.length === 0 &&
    pages.added.length + pages.removed.length + pages.changed.length === 0 &&
    modes === null &&
    tokens.added.length + tokens.removed.length + tokens.changed.length === 0 &&
    comments.added.length + comments.removed.length + comments.changed.length === 0 &&
    notes === null
  );
}

/**
 * What differs from `before` to `after`, for an agent to read: nodes added, removed and moved, and
 * per node, page, token and comment in both, each property before and after, then the notes. Reads both documents,
 * never modifies them. Lists are in ID order, so the same two documents give the same diff.
 */
export function diffDocuments(before: Document, after: Document): DocumentDiff {
  const nodes = diffRecords(before.nodes, after.nodes, NODE_EXPANDED);
  const moved: MovedNode[] = [];
  const beforeIndex = siblingIndexes(before);
  const afterIndex = siblingIndexes(after);
  for (const id of sortedKeys(after.relations)) {
    const was = before.relations[id];
    const now = after.relations[id];
    if (was === undefined || now === undefined || !Object.hasOwn(before.nodes, id)) continue;
    if (was.parent !== now.parent || was.sortKey !== now.sortKey) {
      moved.push({
        id,
        from: { parent: was.parent, index: beforeIndex.get(id) ?? 0 },
        to: { parent: now.parent, index: afterIndex.get(id) ?? 0 },
      });
    }
    const position = diffValue("position", was.position ?? null, now.position ?? null);
    if (position === null) continue;
    const item = nodes.changed.find((changed) => changed.id === id);
    if (item === undefined) nodes.changed.push({ id, properties: [position] });
    else {
      item.properties.push(position);
      item.properties.sort((a, b) => compare(a.property, b.property));
    }
  }
  nodes.changed.sort((a, b) => compare(a.id, b.id));
  const modes = sameJson(before.tokens.modes, after.tokens.modes)
    ? null
    : { before: [...before.tokens.modes], after: [...after.tokens.modes] };
  return {
    nodes: { ...nodes, moved },
    pages: diffRecords(before.pages, after.pages, NO_EXPANSION),
    modes,
    tokens: diffRecords(before.tokens.items, after.tokens.items, TOKEN_EXPANDED),
    comments: diffRecords(before.comments, after.comments, COMMENT_EXPANDED),
    notes:
      before.meta.notes === after.meta.notes
        ? null
        : { before: before.meta.notes ?? null, after: after.meta.notes ?? null },
  };
}

/** Fields whose own keys are listed one by one: a node's styles, a token's values per mode. */
const NODE_EXPANDED: ReadonlySet<string> = new Set(["styles"]);
const TOKEN_EXPANDED: ReadonlySet<string> = new Set(["values"]);
const COMMENT_EXPANDED: ReadonlySet<string> = new Set(["replies"]);
const NO_EXPANSION: ReadonlySet<string> = new Set();

type Records = { added: string[]; removed: string[]; changed: ChangedItem[] };

function diffRecords(
  before: Readonly<Record<string, object>>,
  after: Readonly<Record<string, object>>,
  expanded: ReadonlySet<string>,
): Records {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: ChangedItem[] = [];
  for (const id of sortedKeys(before)) if (!Object.hasOwn(after, id)) removed.push(id);
  for (const id of sortedKeys(after)) {
    if (!Object.hasOwn(before, id)) {
      added.push(id);
      continue;
    }
    const properties = diffObjects(
      before[id] as Record<string, JsonValue>,
      after[id] as Record<string, JsonValue>,
      expanded,
    );
    if (properties.length > 0) changed.push({ id, properties });
  }
  return { added, removed, changed };
}

function diffObjects(
  before: Readonly<Record<string, JsonValue>>,
  after: Readonly<Record<string, JsonValue>>,
  expanded: ReadonlySet<string>,
): PropertyChange[] {
  const properties: PropertyChange[] = [];
  for (const key of unionKeys(before, after)) {
    const was = own(before, key);
    const now = own(after, key);
    if (expanded.has(key) && isObject(was) && isObject(now)) {
      for (const inner of unionKeys(was, now)) {
        const change = diffValue(`${key}.${inner}`, own(was, inner), own(now, inner));
        if (change !== null) properties.push(change);
      }
      continue;
    }
    const change = diffValue(key, was, now);
    if (change !== null) properties.push(change);
  }
  return properties;
}

function diffValue(property: string, before: JsonValue, after: JsonValue): PropertyChange | null {
  return sameJson(before, after) ? null : { property, before, after };
}

/** Each node's index among its siblings, in sort-key order. */
function siblingIndexes(doc: Document): Map<NodeId, number> {
  const indexes = new Map<NodeId, number>();
  for (const siblings of childrenIndex(doc).values()) {
    siblings.forEach((id, index) => indexes.set(id, index));
  }
  return indexes;
}

/** `record[key]` if it is the record's own, else `null`: never an inherited `toString`. */
function own(record: Readonly<Record<string, JsonValue>>, key: string): JsonValue {
  return Object.hasOwn(record, key) ? (record[key] as JsonValue) : null;
}

function isObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unionKeys(a: object, b: object): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].toSorted(compare);
}

function sortedKeys(record: object): string[] {
  return Object.keys(record).toSorted(compare);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deep equality of two JSON values, key order aside. */
function sameJson(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => sameJson(item, b[i] as JsonValue));
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) => Object.hasOwn(b, key) && sameJson(a[key] as JsonValue, b[key] as JsonValue),
  );
}
