import {
  type Document,
  getChildren,
  type JsonValue,
  type NodeId,
  nodeNameIn,
  type Overlap,
  type Patch,
  type SyncDraft,
} from "@opendesign/core";

/** A draft that someone else's change stands against, as the design is now. */
export type DraftOverlap = { draft: SyncDraft; overlap: Overlap };

/** As the page shows it. */
export type OverlapShown = DraftOverlap & {
  /** Why the last choice was not made. */
  problem: string | null;
  /** The design cannot be changed from here just now. */
  disabled: boolean;
  /** The choice is beside the layer, on the canvas: else there is none to show it at. */
  isAtLayer: boolean;
};

/** One thing both changed. `label`: what it is, unless it is the text of the only layer. */
export type Version = { label: string | null; mine: string; theirs: string };

/** The most things listed: the rest is counted. */
export const MAX_VERSIONS = 4;

/** Who wrote over it, when it was an agent. */
export const agentOf = ({ by }: Overlap): string | null =>
  by !== null && by !== "self" && by.kind === "agent" ? by.id : null;

/** What happened, in one sentence. */
export function overlapText(doc: Document, { draft, overlap }: DraftOverlap): string {
  const agent = agentOf(overlap);
  if (overlap.lost !== null) {
    const { name, within } = overlap.lost;
    return `${agent ?? "Someone else"} deleted “${within ?? name}”${within === null ? "" : `, with “${name}” in it`}, which you changed.`;
  }
  const what = subject(doc, overlap);
  if (overlap.by === "self") {
    return `A change of yours to ${what} was not made, and you have changed it again since.`;
  }
  const both = `You and ${agent ?? "someone else"} both changed ${what}.`;
  if (overlap.by !== null) return both;
  if (draft.refusal.reason === "uncertain") {
    return `The server never said whether it made your change to ${what}. This is the design as it is now.`;
  }
  if (draft.refusal.reason === "expired-generation") {
    return `The file was read again before your change to ${what} was made.`;
  }
  return both;
}

function subject(doc: Document, { nodes, changes }: Overlap): string {
  const [first, ...more] = nodes;
  if (first === undefined) {
    const [root, key] = changes[0]?.path ?? [];
    if (root === "meta") return "the project notes";
    if (root === "pages" && Object.hasOwn(doc.pages, String(key))) {
      return `the page “${doc.pages[String(key)]!.name}”`;
    }
    return root === "tokens" ? "the tokens" : "the same thing";
  }
  return `“${nodeNameIn(doc, first)}”${more.length === 0 ? "" : ` and ${more.length} more`}`;
}

/** What making the draft writes, beside what is there. */
export function versionsOf(doc: Document, { nodes, changes }: Overlap): Version[] {
  const versions: Version[] = [];
  const placed = new Set<string>();
  for (const patch of changes) {
    const [root, key] = patch.path;
    const id = String(key);
    const named = (label: string) =>
      nodes.length > 1 && Object.hasOwn(doc.nodes, id) ? `${nodeNameIn(doc, id)}, ${label}` : label;
    if (root === "relations") {
      // The parent and the place among its children are one thing to the person.
      if (placed.has(id) || !Object.hasOwn(doc.relations, id)) continue;
      placed.add(id);
      versions.push(...placesOf(doc, id, changes, named));
    } else if (root === "nodes") {
      versions.push(ofNode(doc, patch, named));
    } else if (root === "tokens" && patch.path[1] === "items") {
      const [, , name, , mode] = patch.path;
      versions.push(asValues(`Token ${String(name)}`, patch, valueAt(doc, patch.path), mode));
    } else if (root === "meta") versions.push(asValues(null, patch, valueAt(doc, patch.path)));
    else if (root === "pages" && patch.path[2] === "name") {
      versions.push(asValues(null, patch, valueAt(doc, patch.path)));
    } else versions.push({ label: null, mine: "Your change", theirs: "As it is now" });
  }
  return versions;
}

function ofNode(doc: Document, patch: Patch, named: (label: string) => string): Version {
  const [, , field, property] = patch.path;
  if (field === undefined) {
    return patch.op === "remove"
      ? { label: named("Layer"), mine: "Deleted", theirs: "Still there, changed" }
      : { label: named("Layer"), mine: "Added", theirs: "Not there" };
  }
  const now = valueAt(doc, patch.path);
  switch (field) {
    case "text": {
      const label = named("text");
      return asValues(label === "text" ? null : label, patch, now);
    }
    case "styles":
      return asValues(named(property === undefined ? "styles" : String(property)), patch, now);
    case "name":
    case "tag":
      return asValues(named(field), patch, now);
    case "hidden":
    case "locked": {
      const [yes, no] = field === "hidden" ? ["Hidden", "Shown"] : ["Locked", "Unlocked"];
      const isMine = patch.op !== "remove" && patch.value === true;
      return {
        label: named("Layer"),
        mine: isMine ? yes! : no!,
        theirs: now === true ? yes! : no!,
      };
    }
    case "src":
    case "markup":
      return {
        label: named(field === "src" ? "image" : "icon"),
        mine: "The one you chose",
        theirs: "The one there now",
      };
    default:
      return { label: named("formatting"), mine: "Yours", theirs: "As it is now" };
  }
}

/** Where a layer is, and where the draft puts it. */
function placesOf(
  doc: Document,
  id: NodeId,
  changes: readonly Patch[],
  named: (label: string) => string,
): Version[] {
  const now = doc.relations[id]!;
  const mine = { ...now };
  for (const patch of changes) {
    const [root, node, field] = patch.path;
    if (root !== "relations" || node !== id) continue;
    if (patch.op === "remove") continue;
    if (field === undefined) Object.assign(mine, patch.value);
    else if (field === "position" && patch.path.length > 3) {
      mine.position = {
        ...(mine.position ?? { x: 0, y: 0 }),
        [String(patch.path[3])]: patch.value,
      };
    } else Object.assign(mine, { [String(field)]: patch.value });
  }
  const versions: Version[] = [];
  if (mine.parent !== now.parent || mine.sortKey !== now.sortKey) {
    const place = ({ parent, sortKey }: typeof now) => {
      const before = getChildren(doc, parent).filter(
        (each) => each !== id && doc.relations[each]!.sortKey < sortKey,
      );
      const where = Object.hasOwn(doc.nodes, parent)
        ? `In “${nodeNameIn(doc, parent)}”`
        : "On the page";
      return `${where}, place ${before.length + 1}`;
    };
    versions.push({ label: named("place"), mine: place(mine), theirs: place(now) });
  }
  const at = (of: typeof now) => (of.position ? `At ${of.position.x}, ${of.position.y}` : "None");
  if (at(mine) !== at(now)) {
    versions.push({ label: named("position"), mine: at(mine), theirs: at(now) });
  }
  return versions;
}

function asValues(
  label: string | null,
  patch: Patch,
  now: JsonValue | undefined,
  mode?: unknown,
): Version {
  const own = patch.op === "remove" ? undefined : patch.value;
  return {
    label: typeof mode === "string" ? `${label}, ${mode}` : label,
    mine: written(own),
    theirs: written(now),
  };
}

function written(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "string") return value.trim() === "" ? "(empty)" : value;
  return typeof value === "object" ? "Another value" : String(value);
}

function valueAt(doc: Document, path: Patch["path"]): JsonValue | undefined {
  let value: unknown = doc;
  for (const key of path) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value as JsonValue;
}

/** What was written in a draft, the last of each text: the one thing that is long to make again. */
export function draftTexts({ operation }: SyncDraft): string[] {
  const commands = operation.kind === "edit" ? operation.commands : [operation];
  const texts = new Map<unknown, string>();
  for (const { name, input } of commands) {
    if (typeof input !== "object" || input === null) continue;
    const { nodeId, text } = input as { nodeId?: unknown; text?: unknown };
    if (typeof text !== "string") continue;
    // A comment is on a node, whose own text it is not.
    texts.set(name === "setText" ? nodeId : {}, text);
  }
  return [...texts.values()].filter((text) => text.trim() !== "");
}
