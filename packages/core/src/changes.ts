import type { Patch, PathSegment } from "./patch.ts";

/**
 * What a change did to a node, in this order: `created`, `deleted` (each alone), or any of `moved`
 * (its parent, its place among its siblings or an artboard's position), `restyled`, `text-changed`,
 * `renamed` and `updated` (its tag, hidden or locked, an image's source, an icon's markup).
 */
export const NODE_CHANGES = [
  "created",
  "deleted",
  "moved",
  "restyled",
  "text-changed",
  "renamed",
  "updated",
] as const;
export type NodeChange = (typeof NODE_CHANGES)[number];

/** What a change did to a page or a token. */
export const ENTRY_CHANGES = ["created", "deleted", "updated"] as const;
export type EntryChange = (typeof ENTRY_CHANGES)[number];

/**
 * What a change did to a comment, in this order: `created`, `deleted` (each alone), or any of
 * `replied` (a reply was added), `resolved`, `reopened`, `updated` (a reply removed by an undo),
 * `claimed` (an agent took it) and `released` (its claim ended). The last two are no change to the
 * document, and never come from patches (`claims.ts`).
 */
export const COMMENT_CHANGES = [
  "created",
  "deleted",
  "replied",
  "resolved",
  "reopened",
  "updated",
  "claimed",
  "released",
] as const;
export type CommentChange = (typeof COMMENT_CHANGES)[number];

/**
 * One change to the document (a command, a gesture, an undo or a redo), summarized by what it
 * touched, each in the order the change first touched it: nodes, pages, tokens, whether the list of
 * token modes changed, comments, and whether the project notes changed. Built from the change's patches, and from the claims on
 * comments that were taken or ended (#202).
 */
export type ChangeSummary = {
  nodes: { id: string; changes: NodeChange[] }[];
  pages: { id: string; change: EntryChange }[];
  tokens: { name: string; change: EntryChange }[];
  modes: boolean;
  comments: { id: string; changes: CommentChange[] }[];
  notes: boolean;
};

/** What the patches of one entry (a node, a page, a token, a comment) did to it. */
type Track = {
  /** Whether it existed before the change and after it, from its whole-entry patches. */
  before: boolean | undefined;
  after: boolean | undefined;
  /** Removed then added again: its fields cannot be told apart. */
  replaced: boolean;
  fields: Set<string>;
};

class Tracks {
  readonly #byId = new Map<string, Track>();

  #track(id: string): Track {
    let track = this.#byId.get(id);
    if (track === undefined) {
      track = { before: undefined, after: undefined, replaced: false, fields: new Set() };
      this.#byId.set(id, track);
    }
    return track;
  }

  /** A patch on the whole entry. */
  whole(id: string, op: Patch["op"]): void {
    const track = this.#track(id);
    track.before ??= op !== "add";
    if (track.after === false && op === "add") track.replaced = true;
    track.after = op !== "remove";
    if (op === "update") track.fields.add("*");
  }

  /** A patch inside the entry, on what `field` names. */
  field(id: string, field: string): void {
    this.#track(id).fields.add(field);
  }

  /**
   * Each entry the patches touched, in order, with `created`, `deleted`, or the fields changed; an
   * entry made and removed by the same change is left out.
   */
  *entries(): Generator<[string, "created" | "deleted" | Set<string>]> {
    for (const [id, track] of this.#byId) {
      const before = track.before ?? true;
      const after = track.after ?? true;
      if (!before && !after) continue;
      if (!before) yield [id, "created"];
      else if (!after) yield [id, "deleted"];
      else yield [id, track.replaced ? new Set(["*"]) : track.fields];
    }
  }
}

const NODE_FIELDS: Readonly<Record<string, NodeChange>> = {
  relation: "moved",
  styles: "restyled",
  text: "text-changed",
  name: "renamed",
};

/** Summarizes one change from its patches, in the order they were applied. */
export function summarizeChanges(patches: readonly Patch[]): ChangeSummary {
  const nodes = new Tracks();
  const pages = new Tracks();
  const tokens = new Tracks();
  const comments = new Tracks();
  /** The last value each comment's `resolved` was set to. */
  const resolved = new Map<string, boolean>();
  let modes = false;
  let notes = false;
  for (const patch of patches) {
    const [area, key, field, sub] = patch.path as PathSegment[];
    if (typeof key !== "string") continue;
    if (area === "nodes") {
      if (field === undefined) nodes.whole(key, patch.op);
      else nodes.field(key, String(field));
    } else if (area === "relations") {
      // Created and deleted with their node: only a move shows as such.
      nodes.field(key, "relation");
    } else if (area === "pages") {
      if (field === undefined) pages.whole(key, patch.op);
      else pages.field(key, String(field));
    } else if (area === "tokens") {
      if (key === "modes") modes = true;
      else if (key === "items" && typeof field === "string") {
        if (sub === undefined) tokens.whole(field, patch.op);
        else tokens.field(field, String(sub));
      }
    } else if (area === "meta") {
      if (key === "notes") notes = true;
    } else if (area === "comments") {
      if (field === undefined) comments.whole(key, patch.op);
      else if (field === "replies" && sub !== undefined && patch.path.length === 4) {
        comments.field(key, patch.op === "add" ? "replied" : "updated");
      } else if (
        field === "resolved" &&
        patch.op === "update" &&
        typeof patch.value === "boolean"
      ) {
        comments.field(key, "resolved");
        resolved.set(key, patch.value);
      } else comments.field(key, "updated");
    }
  }

  const summary: ChangeSummary = {
    nodes: [],
    pages: [],
    tokens: [],
    modes,
    comments: [],
    notes,
  };
  for (const [id, change] of nodes.entries()) {
    if (typeof change === "string") {
      summary.nodes.push({ id, changes: [change] });
      continue;
    }
    const kinds = new Set<NodeChange>();
    for (const field of change) kinds.add(NODE_FIELDS[field] ?? "updated");
    summary.nodes.push({ id, changes: NODE_CHANGES.filter((kind) => kinds.has(kind)) });
  }
  for (const [id, change] of pages.entries()) {
    summary.pages.push({ id, change: typeof change === "string" ? change : "updated" });
  }
  for (const [name, change] of tokens.entries()) {
    summary.tokens.push({ name, change: typeof change === "string" ? change : "updated" });
  }
  for (const [id, change] of comments.entries()) {
    if (typeof change === "string") {
      summary.comments.push({ id, changes: [change] });
      continue;
    }
    const kinds = new Set<CommentChange>();
    for (const field of change) {
      if (field === "resolved") kinds.add(resolved.get(id) === false ? "reopened" : "resolved");
      else kinds.add(field === "replied" ? "replied" : "updated");
    }
    summary.comments.push({ id, changes: COMMENT_CHANGES.filter((kind) => kinds.has(kind)) });
  }
  return summary;
}

/** True when a summary names nothing: the change touched nothing a reader is told about. */
export function isEmptySummary(summary: ChangeSummary): boolean {
  return (
    summary.nodes.length === 0 &&
    summary.pages.length === 0 &&
    summary.tokens.length === 0 &&
    !summary.modes &&
    summary.comments.length === 0 &&
    !summary.notes
  );
}
