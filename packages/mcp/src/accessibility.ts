import type { AccessibilityNode } from "./renderer.ts";

/**
 * `get_accessibility_tree`: Chrome's accessibility tree of a node, cut down to what an agent reads.
 * Pure: the render window reads the tree, this file shapes it.
 */

/** One entry of the tree: Chrome's role and name, the node it comes from, its children. */
export type AccessibilityEntry = {
  role: string;
  name: string;
  /** The node it comes from; for a run of text (`StaticText`), the Text node holding it. */
  nodeId: string;
  /** Absent when it has none. */
  children?: AccessibilityEntry[];
};

/** Roles that only repeat what their parent says: the boxes of a line of text, list bullets. */
const DROPPED_ROLES: ReadonlySet<string> = new Set(["InlineTextBox", "ListMarker"]);
const TEXT_ROLE = "StaticText";

type Draft = { role: string; name: string; nodeId: string; inside: boolean; children: Draft[] };

/**
 * The part of the tree `nodes` (from `Renderer.accessibility`, root first) that comes from node
 * `nodeId` and what it holds. A node Chrome ignores is left out and its children take its place,
 * as for assistive technology; so is anything that comes from no document node. A run of text is
 * left out under a parent that is already named (a heading, a button: their name is their text).
 * When Chrome ignores node `nodeId` itself, the root is `{ role: "none", name: "" }` with what it
 * holds as children.
 */
export function cutAccessibilityTree(
  nodes: readonly AccessibilityNode[],
  nodeId: string,
): AccessibilityEntry {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const walk = (id: string): Draft[] => {
    const node = byId.get(id);
    // A tree from outside is checked like anything else: no node is read twice.
    if (node === undefined || seen.has(id) || DROPPED_ROLES.has(node.role)) return [];
    seen.add(id);
    const children = node.children.flatMap(walk);
    if (node.ignored || node.nodeId === null) return children;
    const { role, name, inside } = node;
    return [{ role, name, nodeId: node.nodeId, inside, children }];
  };
  const within = (drafts: Draft[]): Draft[] =>
    drafts.flatMap((draft) => (draft.inside ? [draft] : within(draft.children)));
  const top = nodes[0] === undefined ? [] : within(walk(nodes[0].id));
  const [only] = top;
  const root: Draft =
    top.length === 1 && only !== undefined && only.nodeId === nodeId && only.role !== TEXT_ROLE
      ? only
      : { role: "none", name: "", nodeId, inside: true, children: top };
  const finish = (draft: Draft): AccessibilityEntry => {
    const kept =
      draft.name === "" ? draft.children : draft.children.filter((c) => c.role !== TEXT_ROLE);
    const entry: AccessibilityEntry = { role: draft.role, name: draft.name, nodeId: draft.nodeId };
    if (kept.length > 0) entry.children = kept.map(finish);
    return entry;
  };
  return finish(root);
}
