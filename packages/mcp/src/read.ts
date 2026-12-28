import {
  artboardOf,
  entryOf,
  isPage,
  type ReadFailure,
  type TreeEntry,
  unreadNodes,
  type Author,
  childrenIndex,
  colorKey,
  colorsIn,
  type CommentClaim,
  commentsInOrder,
  firstMode,
  type Document,
  getPages,
  holdsColors,
  isDetached,
  isShorthand,
  type Node,
  type NodeId,
  nodeName,
  nodeNameIn,
  nodeNamer,
  repliesInOrder,
  resolveToken,
  SHORTHAND_LONGHANDS,
  tokenReference,
  tokenReferences,
  type TokenType,
  unknownMode,
} from "@opendesign/core";

/**
 * The read tools' results, computed from a snapshot of the document. Pure functions over `core`:
 * they never change the document. `get_tree` and `get_node` read with `core`'s own (`read-tree.ts`),
 * which run where the document lives.
 */

export {
  DEFAULT_TREE_DEPTH,
  describeNode,
  describeNodes,
  entriesOf,
  MAX_TREE_DEPTH,
  type NodeDetails,
  type ReadFailure,
  summarizeTree,
  TREE_TEXT_LIMIT,
  type TreeEntry,
} from "@opendesign/core";

/** Matches `find_nodes` returns when no `limit` is given. */
export const DEFAULT_FIND_LIMIT = 50;
/** Most matches `find_nodes` returns in one call. */
export const MAX_FIND_LIMIT = 500;

/** What `find_nodes` looks for: every criterion given must hold. */
export type FindQuery = {
  /** Part of the layer name, case ignored. */
  name?: string | undefined;
  /** Part of a Text node's text, case ignored. */
  text?: string | undefined;
  type?: Node["type"] | undefined;
  tag?: string | undefined;
  /** A style property the node sets; a shorthand stands for any of its longhands. */
  property?: string | undefined;
  /**
   * Part of a style value, case ignored; of `property` when it is given. A color, where a style can
   * hold one, is the same color however it is written, through a token too (`colorsIn`).
   */
  value?: string | undefined;
  /** The token mode colors are read in. Absent: the first. */
  mode?: string | undefined;
  /** A token a style uses as `var(<token>)`, anywhere in its value; in `property` when it is given. */
  token?: string | undefined;
  /** A page or node: only what is below it is searched. Absent: every page. */
  under?: string | undefined;
  limit: number;
};

/** One ancestor on the way from a page down to a match: the page first. */
export type PathEntry = { id: string; name: string };
/** A match: its `get_tree` entry, with no children, and where it sits. */
export type FoundNode = TreeEntry & {
  path: PathEntry[];
  /** The names of `path`, on one line: `Page › Artboard › Parent`. */
  location: string;
  /** The tokens that hold the color looked for, as its styles write them: `var(--ink)`. */
  via?: string[];
};

/** Between two names of a `location`. */
const LOCATION_SEPARATOR = " › ";

/**
 * The nodes that match `query`, in document order (pages in order, depth first), at most
 * `query.limit`. `total` counts every match; `cut` is there when the limit left some out.
 */
export function findNodes(
  doc: Document,
  query: FindQuery,
):
  | { ok: true; matches: FoundNode[]; total: number; cut?: true }
  | ReadFailure
  | ReturnType<typeof unknownMode> {
  if (query.under !== undefined) {
    const missing = unreadNodes(doc, [{ id: query.under, orPage: true }]);
    if (missing !== undefined) return missing;
  }
  if (query.mode !== undefined && !doc.tokens.modes.includes(query.mode)) {
    return unknownMode(doc, query.mode);
  }
  const children = childrenIndex(doc);
  const match = nodeMatcher(doc, query);
  const found: FoundNode[] = [];
  let total = 0;
  const roots = query.under === undefined ? getPages(doc) : [query.under];
  for (const root of roots) {
    // Iterative, so a deep tree cannot overflow the call stack. Each entry links to its parent's
    // entry: a path is only built for a match that is returned.
    const stack: [NodeId, Link][] = [];
    const pushChildren = (id: string, link: Link) => {
      const own = children.get(id) ?? [];
      for (let i = own.length - 1; i >= 0; i--) stack.push([own[i] as NodeId, link]);
    };
    pushChildren(root, { entries: pathTo(doc, root), up: null });
    for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
      const [id, link] = entry;
      const node = doc.nodes[id] as Node;
      const name = nodeName(node, () => children.has(id));
      const tokens = match(node, name);
      if (tokens !== null) {
        total++;
        if (found.length < query.limit) {
          const path = pathOf(link);
          found.push({
            ...entryOf(doc, children, id),
            path,
            location: path.map((each) => each.name).join(LOCATION_SEPARATOR),
            ...(tokens.length > 0 ? { via: tokens.map((token) => `var(${token})`) } : {}),
          });
        }
      }
      if (children.has(id)) pushChildren(id, { entries: [{ id, name }], up: link });
    }
  }
  return total > found.length
    ? { ok: true, matches: found, total, cut: true }
    : { ok: true, matches: found, total };
}

/** The path to a node's parent, as a chain from that parent up. */
type Link = { entries: PathEntry[]; up: Link | null };

function pathOf(link: Link): PathEntry[] {
  const chunks: PathEntry[][] = [];
  for (let current: Link | null = link; current !== null; current = current.up) {
    chunks.push(current.entries);
  }
  return chunks.toReversed().flat();
}

/** The ancestors of `id` from its page down, `id` included: where its children sit. */
function pathTo(doc: Document, id: string): PathEntry[] {
  const path: PathEntry[] = [];
  let current: string | undefined = id;
  while (current !== undefined) {
    if (isPage(doc, current)) {
      path.push({ id: current, name: (doc.pages[current] as Document["pages"][string]).name });
      break;
    }
    path.push({ id: current, name: nodeNameIn(doc, current) });
    current = doc.relations[current]?.parent;
  }
  return path.toReversed();
}

/** The tokens a style value holds the color looked for through; `null` when it does not hold it. */
type ValueMatcher = (property: string, styleValue: string) => readonly string[] | null;

const NO_TOKEN: readonly string[] = [];

/** How `query.value` is looked for in a style, among `properties` when there are some. */
function valueMatcher(
  doc: Document,
  { value = "", mode }: FindQuery,
  properties: ReadonlySet<string> | undefined,
): ValueMatcher {
  const key = colorKey(value);
  // `red` in a `font-family` is part of a name.
  if (key === undefined || (properties !== undefined && ![...properties].some(holdsColors))) {
    const part = value.toLowerCase();
    return (_, styleValue) => (styleValue.toLowerCase().includes(part) ? NO_TOKEN : null);
  }
  // A document repeats its values: each is read once.
  const read = new Map<string, readonly string[] | null>();
  return (property, styleValue) => {
    if (!holdsColors(property)) return null;
    let tokens = read.get(styleValue);
    if (tokens === undefined) {
      const held = colorsIn(styleValue, doc.tokens, mode ?? firstMode(doc.tokens));
      const same = held.filter((color) => color.key === key);
      tokens = same.length === 0 ? null : same.flatMap((color) => color.tokens);
      read.set(styleValue, tokens);
    }
    return tokens;
  };
}

/**
 * What tells whether a node, shown under `shown`, answers `query`: `null` when it does not, else
 * the tokens that hold the color looked for, each once (none for another match).
 */
function nodeMatcher(
  doc: Document,
  query: FindQuery,
): (node: Node, shown: string) => readonly string[] | null {
  const name = query.name?.toLowerCase();
  const text = query.text?.toLowerCase();
  const { property, value, token, type, tag } = query;
  const properties =
    property === undefined
      ? undefined
      : new Set<string>(isShorthand(property) ? SHORTHAND_LONGHANDS[property] : [property]);
  const matchValue = value === undefined ? undefined : valueMatcher(doc, query, properties);
  // `property` chooses which styles count; `value` and `token` must then each hold for one of
  // them, not necessarily the same one. `token` is found anywhere in a value (`calc(var(--s) * 2)`).
  const matchStyles = (node: Node): readonly string[] | null => {
    if (properties === undefined && value === undefined && token === undefined) return NO_TOKEN;
    let inScope = false;
    let valueFound = value === undefined;
    const through = new Set<string>();
    let tokenFound = token === undefined;
    // The styles of a text's parts are its node's too: delete_token counts them as uses.
    const ranges = node.type === "Text" ? (node.ranges ?? []) : [];
    const styles = [node.styles, ...ranges.map((range) => range.styles)];
    for (const [key, styleValue] of styles.flatMap((each) => Object.entries(each))) {
      if (properties !== undefined && !properties.has(key)) continue;
      inScope = true;
      const held = matchValue?.(key, styleValue) ?? null;
      if (held !== null) {
        valueFound = true;
        for (const each of held) through.add(each);
      }
      if (!tokenFound && tokenReferences(styleValue).includes(token as string)) tokenFound = true;
    }
    return inScope && valueFound && tokenFound ? [...through] : null;
  };
  return (node, shown) => {
    const matches =
      (name === undefined || shown.toLowerCase().includes(name)) &&
      (text === undefined || (node.type === "Text" && node.text.toLowerCase().includes(text))) &&
      (type === undefined || node.type === type) &&
      (tag === undefined || node.tag === tag);
    return matches ? matchStyles(node) : null;
  };
}

export type TokenEntry = {
  name: string;
  type: TokenType;
  /** The value in the first mode, as stored: what get_tokens returned before modes. */
  value: string;
  /** The value in each mode, as stored: a literal, or `var(--other)` for an alias. */
  values: Record<string, string>;
  /** Only for a token that points to another in some mode: the token, per such mode. */
  aliases?: Record<string, string>;
  /** Only with `aliases`: the literal value in each mode, aliases followed. */
  resolved?: Record<string, string>;
};

/** The modes in order, and every token with its type and values, by name. */
export function listTokens(doc: Document): { modes: string[]; tokens: TokenEntry[] } {
  const { modes, items } = doc.tokens;
  const tokens = Object.entries(items)
    .map(([name, token]): TokenEntry => {
      const values: Record<string, string> = {};
      const aliases: Record<string, string> = {};
      const resolved: Record<string, string> = {};
      for (const mode of modes) {
        const value = token.values[mode] as string;
        values[mode] = value;
        const alias = tokenReference(value);
        if (alias !== undefined) aliases[mode] = alias;
        const literal = resolveToken(doc.tokens, name, mode);
        resolved[mode] = literal.ok ? literal.value : value;
      }
      const entry: TokenEntry = {
        name,
        type: token.type,
        value: values[firstMode(doc.tokens)] as string,
        values,
      };
      if (Object.keys(aliases).length > 0) Object.assign(entry, { aliases, resolved });
      return entry;
    })
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { modes: [...modes], tokens };
}

/** A comment as `get_comments` returns it. */
export type CommentEntry = {
  id: string;
  /** The node it is pinned to: still in the document, or `detached` (deleted). */
  nodeId: string;
  detached: boolean;
  /** The node's name and the page it is on; `null` when detached. */
  nodeName: string | null;
  pageId: string | null;
  text: string;
  author: Author;
  time: string;
  resolved: boolean;
  /** Oldest first. */
  replies: { id: string; text: string; author: Author; time: string }[];
  /** The agent working on it (#202); absent when none claimed it. */
  claimedBy?: string;
};

/**
 * The document's comments, oldest first, each unresolved one with the agent that has it in
 * `claims`; with `unresolvedOnly`, the resolved ones are left out.
 */
export function listComments(
  doc: Document,
  unresolvedOnly: boolean,
  claims: readonly CommentClaim[],
): CommentEntry[] {
  const agents = new Map(claims.map(({ commentId, agent }) => [commentId, agent]));
  const nameOf = nodeNamer(doc);
  return commentsInOrder(doc)
    .filter(([, comment]) => !unresolvedOnly || !comment.resolved)
    .map(([id, comment]) => {
      const detached = isDetached(doc, comment);
      const artboard = detached ? undefined : artboardOf(doc, comment.node);
      const pageId = artboard === undefined ? null : (doc.relations[artboard]?.parent ?? null);
      const entry: CommentEntry = {
        id,
        nodeId: comment.node,
        detached,
        nodeName: detached ? null : nameOf(comment.node),
        pageId,
        text: comment.text,
        author: comment.author,
        time: comment.time,
        resolved: comment.resolved,
        replies: repliesInOrder(comment).map(([replyId, reply]) => ({
          id: replyId,
          text: reply.text,
          author: reply.author,
          time: reply.time,
        })),
      };
      // A resolve ends the claim: one staged in a transaction has not reached the claims yet.
      const claimedBy = comment.resolved ? undefined : agents.get(id);
      if (claimedBy !== undefined) entry.claimedBy = claimedBy;
      return entry;
    });
}
