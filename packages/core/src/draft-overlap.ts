import { childrenIndex, getDescendants } from "./tree.ts";
import type { Document, NodeId, ParentId, Position } from "./document.ts";
import type { EditCommand } from "./edit.ts";
import { exportHtml } from "./html-export.ts";
import { nodeNamer } from "./node-name.ts";
import type { Patch } from "./patch.ts";
import type { Author } from "./session.ts";

/**
 * How a draft stands against the design as it is now (#110): what the person has to know to choose
 * between what they made and what is there. It is worked out from the document each time it is asked,
 * so it is never of a design that has changed since.
 */
export type Overlap = {
  /**
   * Who wrote over it last. `self`: the person, by a later change of their own in this view. `null` when
   * nobody did, or when it is not known.
   */
  by: Author | "self" | null;
  /** Someone else changed what it changes, or it is not known that nobody did. */
  clashes: boolean;
  /**
   * `differs`: making it changes `changes`. `landed`: the design has it already, there is nothing left
   * to make; it may be by what the person does just now, which the host has not. `refused`: it cannot
   * be made as the design is now.
   */
  state: "differs" | "landed" | "refused";
  /**
   * What making it would write over what is there, each thing once, whatever it was on the way: none
   * when it first has to bring something back.
   */
  changes: readonly Patch[];
  /** The nodes of the document it changes. */
  nodes: readonly NodeId[];
  /** What it changes was deleted: its name, and what went with it when that was more. */
  lost: { name: string; within: string | null } | null;
  /** The text that can be kept beside the person's own (`again` with `both`). */
  both: NodeId | null;
};

/** A subtree someone else deleted, with all it takes to put it back. */
export type Removed = {
  by: Author | null;
  /** In document order, the first one its root. */
  ids: readonly NodeId[];
  names: ReadonlyMap<NodeId, string>;
  html: string;
  parent: ParentId;
  index: number;
  position: Position | undefined;
};

/** The subtrees of `doc` that hold one of `wanted` and that `gone`, deleted together, take away. */
export function removedFrom(
  doc: Document,
  gone: ReadonlySet<NodeId>,
  wanted: ReadonlySet<string>,
  by: Author | null,
): Removed[] {
  const roots = new Set<NodeId>();
  if (![...gone].some((id) => wanted.has(id))) return [];
  const children = childrenIndex(doc);
  const nameOf = nodeNamer(doc);
  for (const id of gone) {
    if (!wanted.has(id) || !Object.hasOwn(doc.nodes, id)) continue;
    let root = id;
    for (let up = doc.relations[root]?.parent; up !== undefined && gone.has(up);) {
      root = up;
      up = doc.relations[root]?.parent;
    }
    roots.add(root);
  }
  return [...roots].flatMap((root) => {
    const relation = doc.relations[root];
    const written = exportHtml(doc, root);
    if (relation === undefined || !written.ok) return [];
    const ids = [root, ...getDescendants(doc, root, children)];
    return [
      {
        by,
        ids,
        names: new Map(ids.map((id) => [id, nameOf(id)])),
        html: written.html,
        parent: relation.parent,
        index: (children.get(relation.parent) ?? []).indexOf(root),
        position: relation.position,
      },
    ];
  });
}

/** The nodes `patches` delete. */
export function deletedBy(patches: readonly Patch[]): Set<NodeId> {
  return new Set(
    patches.flatMap(({ op, path }) =>
      op === "remove" && path.length === 2 && path[0] === "nodes" ? [String(path[1])] : [],
    ),
  );
}

/** The fields of a command's input that hold what the person wrote, never an ID. */
const WRITTEN = new Set(["text", "html", "name", "value"]);
const isWritten = (key: string, value: unknown) => WRITTEN.has(key) && typeof value === "string";

/** The strings of the inputs of `commands` that may be IDs: all those they name are among them. */
export function namedIn(commands: readonly EditCommand[]): Set<string> {
  const found = new Set<string>();
  const stack: unknown[] = commands.map(({ input }) => input);
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") found.add(value);
    else if (typeof value === "object" && value !== null) {
      for (const [key, each] of Object.entries(value)) if (!isWritten(key, each)) stack.push(each);
    }
  }
  return found;
}

/** `input` with each ID that `renamed` has by its new one. */
export function withIds(input: unknown, renamed: (id: string) => string): unknown {
  if (typeof input === "string") return renamed(input);
  if (Array.isArray(input)) return input.map((one: unknown) => withIds(one, renamed));
  if (typeof input !== "object" || input === null) return input;
  return Object.fromEntries(
    Object.entries(input).map(([key, value]: [string, unknown]) => [
      key,
      isWritten(key, value) ? value : withIds(value, renamed),
    ]),
  );
}

/**
 * The text that a copy beside it can keep, when `changes` are to that text alone: two values of a
 * style, or two places of a layer, cannot both be. The copy goes right after it, so not when it is
 * laid out by its own coordinates, where one would lie over the other.
 */
export function copyableText(doc: Document, changes: readonly Patch[]): NodeId | null {
  const [id, ...others] = new Set(changes.map(({ path }) => String(path[1])));
  if (id === undefined || others.length > 0) return null;
  const isText = changes.every(
    ({ path }) => path[0] === "nodes" && (path[2] === "text" || path[2] === "ranges"),
  );
  const node = Object.hasOwn(doc.nodes, id) ? doc.nodes[id] : undefined;
  if (!isText || node?.type !== "Text") return null;
  if (Object.hasOwn(doc.pages, doc.relations[id]?.parent ?? "")) return null;
  return ["absolute", "fixed"].includes(node.styles["position"] ?? "") ? null : id;
}
