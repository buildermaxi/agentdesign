import type { Document } from "./document.ts";
import type { PathSegment } from "./patch.ts";
import type { Author } from "./session.ts";
import { tokenReference, tokenReferences } from "./tokens.ts";

/**
 * What an undo of one author's work names: a node (its fields and its relation), a page, a token,
 * a comment (with its replies), the list of token modes, the project notes, or, for a path outside
 * those, the document.
 */
export type UndoTarget =
  | { kind: "node" | "page" | "token" | "comment"; id: string }
  | { kind: "modes" }
  | { kind: "notes" }
  | { kind: "document" };

/**
 * What the undo did to a target: `removed` (the author had created it), `restored` (the author had
 * deleted it), or `changed`.
 */
export type UndoChange = "removed" | "restored" | "changed";

/** A target the undo would have taken back from under a later change, and who made those changes. */
export type UndoConflict = UndoTarget & { by: Author[] };

/** What an undo did to one target. */
export type UndoneChange = UndoTarget & { change: UndoChange };

/**
 * `changes` without each node inside another one of them with the same change: an artboard removed
 * stands for all it held. `parentOf` gives the parent of a node, as `change` found or left it.
 */
export function topChanges(
  changes: readonly UndoneChange[],
  parentOf: (id: string, change: UndoChange) => string | undefined,
): UndoneChange[] {
  const nodes: Record<UndoChange, Set<string>> = {
    removed: new Set(),
    restored: new Set(),
    changed: new Set(),
  };
  for (const target of changes) if (target.kind === "node") nodes[target.change].add(target.id);
  const outermostOf = (change: UndoChange) =>
    outermost(nodes[change], (id) => parentOf(id, change));
  const tops: Record<UndoChange, (id: string) => string | undefined> = {
    removed: outermostOf("removed"),
    restored: outermostOf("restored"),
    changed: outermostOf("changed"),
  };
  return changes.filter(
    (target) => target.kind !== "node" || tops[target.change](target.id) === target.id,
  );
}

/**
 * `conflicts` without each node inside another one of them, whose authors go to the `by` of the
 * outermost: it names everyone who is in the way there or inside.
 */
export function topConflicts(
  conflicts: readonly UndoConflict[],
  parentOf: (id: string) => string | undefined,
): UndoConflict[] {
  const nodes = new Map<string, UndoConflict>();
  for (const conflict of conflicts) {
    if (conflict.kind === "node") nodes.set(conflict.id, { ...conflict, by: [...conflict.by] });
  }
  const outermostOf = outermost(nodes, parentOf);
  const tops: UndoConflict[] = [];
  for (const conflict of conflicts) {
    if (conflict.kind !== "node") {
      tops.push(conflict);
      continue;
    }
    const top = nodes.get(outermostOf(conflict.id) ?? conflict.id) as UndoConflict;
    if (top === nodes.get(conflict.id)) {
      tops.push(top);
      continue;
    }
    const known = new Set(top.by.map(authorKey));
    top.by.push(...conflict.by.filter((author) => !known.has(authorKey(author))));
  }
  return tops;
}

/**
 * Gives the outermost of `nodes` that a node is, or is inside of. Each node is gone through once,
 * whatever is asked: a chain of nodes nested deep costs its length, not its square.
 */
function outermost(
  nodes: { has(id: string): boolean },
  parentOf: (id: string) => string | undefined,
): (id: string) => string | undefined {
  const known = new Map<string, string | undefined>();
  return (id) => {
    const climbed: string[] = [];
    let at: string | undefined = id;
    for (; at !== undefined && !known.has(at); at = parentOf(at)) climbed.push(at);
    let top = at === undefined ? undefined : known.get(at);
    for (const each of climbed.toReversed()) {
      if (top === undefined && nodes.has(each)) top = each;
      known.set(each, top);
    }
    return top;
  };
}

/** The target a patch path belongs to. */
export function targetOf(path: readonly PathSegment[]): UndoTarget {
  const [root, key, name] = path;
  if ((root === "nodes" || root === "relations") && typeof key === "string") {
    return { kind: "node", id: key };
  }
  if (root === "pages" && typeof key === "string") return { kind: "page", id: key };
  if (root === "comments" && typeof key === "string") return { kind: "comment", id: key };
  if (root === "tokens" && key === "items" && typeof name === "string") {
    return { kind: "token", id: name };
  }
  if (root === "tokens" && key === "modes") return { kind: "modes" };
  if (root === "meta" && key === "notes") return { kind: "notes" };
  return { kind: "document" };
}

/** One string per target, to group by. */
export function targetKey(target: UndoTarget): string {
  return "id" in target ? `${target.kind}:${target.id}` : target.kind;
}

/** One string per author, to group by. */
export function authorKey(author: Author): string {
  return author.kind === "human" ? "human" : `agent:${author.id}`;
}

type TrieNode = { children: Map<string, TrieNode>; authors: Map<string, Author> };

const newNode = (): TrieNode => ({ children: new Map(), authors: new Map() });
const segmentKey = (segment: PathSegment) => `${typeof segment}:${segment}`;

/**
 * The paths a set of patches wrote, each with the authors who wrote it. Two paths overlap when one
 * is a prefix of the other (the same path included): a write to one changes what the other holds.
 */
export class WrittenPaths {
  readonly #root = newNode();

  add(path: readonly PathSegment[], author: Author): void {
    let node = this.#root;
    for (const segment of path) {
      const key = segmentKey(segment);
      let child = node.children.get(key);
      if (child === undefined) {
        child = newNode();
        node.children.set(key, child);
      }
      node = child;
    }
    node.authors.set(authorKey(author), author);
  }

  /** The authors of every written path that overlaps `path`, once each. */
  overlapping(path: readonly PathSegment[]): Author[] {
    const found = new Map<string, Author>();
    let node: TrieNode | undefined = this.#root;
    for (const segment of path) {
      for (const [key, author] of node.authors) found.set(key, author);
      node = node.children.get(segmentKey(segment));
      if (node === undefined) return [...found.values()];
    }
    // `path` itself and everything written below it.
    const below: TrieNode[] = [node];
    for (let next = below.pop(); next !== undefined; next = below.pop()) {
      for (const [key, author] of next.authors) found.set(key, author);
      below.push(...next.children.values());
    }
    return [...found.values()];
  }
}

/** The paths whose writers own `target`: a node's fields and relation, a page, a token. */
export function pathsOf(target: UndoTarget): PathSegment[][] {
  switch (target.kind) {
    case "node":
      return [
        ["nodes", target.id],
        ["relations", target.id],
      ];
    case "page":
      return [["pages", target.id]];
    case "comment":
      return [["comments", target.id]];
    case "token":
      return [["tokens", "items", target.id]];
    case "modes":
      return [["tokens", "modes"]];
    case "notes":
      return [["meta", "notes"]];
    case "document":
      return [[]];
  }
}

const PARENT_REASONS: ReadonlySet<string> = new Set([
  "unknown-parent",
  "parent-not-frame",
  "missing-position",
  "unexpected-position",
]);
const ANCESTOR_REASONS: ReadonlySet<string> = new Set([
  "cycle",
  "block-in-p",
  "heading-in-heading",
  "a-in-a",
  "button-in-button",
  "li-in-li",
]);

/**
 * Besides the target's own paths, the paths that a validation error at `path` (with `reason`)
 * depends on in `doc`, the document that failed it: a write there by someone else is what made
 * the undo invalid. A node's parent (deleted, or no longer a Frame), its ancestors' tags and
 * parents (nesting, cycles), the siblings sharing its sort key, the tokens a style or a token value
 * refers to, and the list of modes.
 */
export function dependencyPaths(
  doc: Document,
  path: readonly PathSegment[],
  reason: string,
): PathSegment[][] {
  const [root, id, field, property] = path;
  if (typeof id !== "string") return [];
  const found: PathSegment[][] = [];
  if (root === "relations" || root === "nodes") {
    const relation = Object.hasOwn(doc.relations, id) ? doc.relations[id] : undefined;
    if (relation !== undefined && PARENT_REASONS.has(reason)) {
      found.push(["nodes", relation.parent], ["relations", relation.parent]);
      found.push(["pages", relation.parent]);
    }
    if (ANCESTOR_REASONS.has(reason)) {
      const seen = new Set<string>([id]);
      let parent = relation?.parent;
      while (parent !== undefined && !seen.has(parent)) {
        seen.add(parent);
        // A write of the whole node (created, deleted) overlaps its tag's path too.
        found.push(["nodes", parent, "tag"], ["relations", parent, "parent"]);
        parent = Object.hasOwn(doc.relations, parent) ? doc.relations[parent]?.parent : undefined;
      }
    }
    if (reason === "duplicate-sort-key" && relation !== undefined) {
      for (const [other, sibling] of Object.entries(doc.relations)) {
        if (other !== id && sibling.parent === relation.parent) {
          if (sibling.sortKey === relation.sortKey) found.push(["relations", other]);
        }
      }
    }
    if (root === "nodes" && field === "styles" && typeof property === "string") {
      const value = doc.nodes[id]?.styles[property];
      found.push(...tokenPaths(value));
    }
    // A range's style (`ranges`, index, `styles`, property) depends on its tokens the same way.
    const rangeProperty = path[5];
    if (root === "nodes" && field === "ranges" && typeof property === "number") {
      const node = doc.nodes[id];
      const range = node?.type === "Text" ? node.ranges?.[property] : undefined;
      const values =
        range === undefined
          ? []
          : typeof rangeProperty === "string"
            ? [range.styles[rangeProperty]]
            : Object.values(range.styles);
      for (const value of values) found.push(...tokenPaths(value));
    }
  } else if (root === "pages" && reason === "duplicate-sort-key") {
    const sortKey = doc.pages[id]?.sortKey;
    for (const [other, page] of Object.entries(doc.pages)) {
      if (other !== id && page.sortKey === sortKey) found.push(["pages", other]);
    }
  } else if (root === "tokens" && id === "items" && typeof field === "string") {
    const token = Object.hasOwn(doc.tokens.items, field) ? doc.tokens.items[field] : undefined;
    for (const value of Object.values(token?.values ?? {})) {
      const name = tokenReference(value);
      if (name !== undefined) found.push(["tokens", "items", name]);
    }
    found.push(["tokens", "modes"]);
  }
  return found;
}

/** What a style's `value` depends on through the tokens it names: each of them, and the modes. */
function tokenPaths(value: string | undefined): PathSegment[][] {
  const names = value === undefined ? [] : tokenReferences(value);
  return names.length === 0
    ? []
    : [...names.map((name) => ["tokens", "items", name]), ["tokens", "modes"]];
}
