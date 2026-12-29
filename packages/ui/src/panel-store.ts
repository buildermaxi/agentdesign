import {
  type Document,
  type Node,
  type NodeId,
  nodeName,
  type NodeTag,
  type PageId,
  type ParentId,
  type Patch,
  type SortKey,
  type Styles,
  type TextRange,
  type Tokens,
} from "@opendesign/core";
import { batch, type ReadonlySignal, type Signal, signal } from "@preact/signals";

/** What the panels show of a node besides its styles: never its text or markup. */
export type NodeFields = {
  /** The name shown: the one given, or else the one derived from the node (`nodeName`). */
  readonly name: string;
  /** Whether the name was given, not derived. */
  readonly named: boolean;
  readonly type: Node["type"];
  readonly tag: NodeTag;
  readonly hidden: boolean;
  readonly locked: boolean;
  /** An Image's asset reference, `null` for any other node. */
  readonly src: string | null;
};

export type PageRow = { readonly id: PageId; readonly name: string };

/**
 * What the panels read of the document, as signals: the pages in order, each node's fields and
 * each parent's children. It follows the document **from patches**: each change reads only the
 * pages, nodes and relations its patches name, so a rename sets one node's fields and nothing
 * else, and a move sets the children of the two parents it concerns. It is built from the whole
 * document once, when the document opens.
 */
export type PanelStore = {
  /** The pages, in order. */
  readonly pages: ReadonlySignal<readonly PageRow[]>;
  /** A node's fields, or `undefined` once it left the document. */
  fields(id: NodeId): ReadonlySignal<NodeFields> | undefined;
  /**
   * A node's styles, a copy, or `undefined` once it left the document. Apart from its fields, so a
   * style change renders the properties panel and no layer row.
   */
  styles(id: NodeId): ReadonlySignal<Readonly<Styles>> | undefined;
  /**
   * A Text node's styled parts (#72), empty for none or for another node, or `undefined` once it
   * left the document: what a field shows for a part of its text selected.
   */
  ranges(id: NodeId): ReadonlySignal<readonly TextRange[]> | undefined;
  /** The document's tokens, a copy. */
  readonly tokens: ReadonlySignal<Readonly<Tokens>>;
  /** The project notes, empty for none. */
  readonly notes: ReadonlySignal<string>;
  /** The children of a page or a node, in order: empty for one that has none or is gone. */
  children(parent: ParentId): ReadonlySignal<readonly NodeId[]>;
  /** A node's parent, or `undefined` once it left the document. */
  parentOf(id: NodeId): ParentId | undefined;
  /** Follows one change (a command, an undo, a redo) already applied to the document. */
  applyPatches(patches: readonly Patch[]): void;
  /** Reads the whole document again: only after a change the store failed to follow. */
  rebuild(): void;
  /** The whole store as text, in a fixed order: equal for two stores that hold the same. */
  describe(): string;
};

type Place = { parent: ParentId; sortKey: SortKey };

const AREAS = new Set(["pages", "nodes", "relations"]);

export function createPanelStore(doc: Document): PanelStore {
  const pages = signal<readonly PageRow[]>([]);
  const pageKeys = new Map<PageId, { name: string; sortKey: SortKey }>();
  const fields = new Map<NodeId, Signal<NodeFields>>();
  const styles = new Map<NodeId, Signal<Readonly<Styles>>>();
  const ranges = new Map<NodeId, Signal<readonly TextRange[]>>();
  const tokens = signal<Readonly<Tokens>>(copyTokens(doc.tokens));
  const notes = signal("");
  const places = new Map<NodeId, Place>();
  /** Each parent's children, unordered, and the signal of their order. */
  const members = new Map<ParentId, Set<NodeId>>();
  const children = new Map<ParentId, Signal<readonly NodeId[]>>();

  build();

  /** Reads the whole document: on open, or when a patch replaces a whole area. */
  function build(): void {
    batch(() => {
      pageKeys.clear();
      places.clear();
      members.clear();
      for (const id of Object.keys(doc.pages)) readPage(id);
      for (const id of fields.keys()) if (!Object.hasOwn(doc.nodes, id)) fields.delete(id);
      for (const id of styles.keys()) if (!Object.hasOwn(doc.nodes, id)) styles.delete(id);
      for (const id of ranges.keys()) if (!Object.hasOwn(doc.nodes, id)) ranges.delete(id);
      readTokens();
      readNotes();
      for (const id of Object.keys(doc.relations)) {
        const relation = doc.relations[id]!;
        places.set(id, { parent: relation.parent, sortKey: relation.sortKey });
        memberSet(relation.parent).add(id);
      }
      // After the places: a derived name may depend on whether the node has children.
      for (const id of Object.keys(doc.nodes)) readNode(id);
      for (const parent of new Set([...children.keys(), ...members.keys()])) order(parent);
      orderPages();
    });
  }

  function readPage(id: PageId): void {
    const page = Object.hasOwn(doc.pages, id) ? doc.pages[id] : undefined;
    if (page === undefined) pageKeys.delete(id);
    else pageKeys.set(id, { name: page.name, sortKey: page.sortKey });
  }

  function readNode(id: NodeId): void {
    const node = Object.hasOwn(doc.nodes, id) ? doc.nodes[id] : undefined;
    if (node === undefined) {
      fields.delete(id);
      styles.delete(id);
      ranges.delete(id);
      return;
    }
    const next: NodeFields = {
      name: nodeName(node, () => (members.get(id)?.size ?? 0) > 0),
      named: node.name !== undefined,
      type: node.type,
      tag: node.tag,
      hidden: node.hidden,
      locked: node.locked,
      src: node.type === "Image" ? node.src : null,
    };
    const current = fields.get(id);
    if (current === undefined) fields.set(id, signal(next));
    else if (!sameFields(current.peek(), next)) current.value = next;
    const nextStyles = { ...node.styles };
    const currentStyles = styles.get(id);
    if (currentStyles === undefined) styles.set(id, signal(nextStyles));
    else if (!sameStyles(currentStyles.peek(), nextStyles)) currentStyles.value = nextStyles;
    const nextRanges = node.type === "Text" ? structuredClone(node.ranges ?? []) : [];
    const currentRanges = ranges.get(id);
    if (currentRanges === undefined) ranges.set(id, signal(nextRanges));
    else if (JSON.stringify(currentRanges.peek()) !== JSON.stringify(nextRanges)) {
      currentRanges.value = nextRanges;
    }
  }

  function readNotes(): void {
    notes.value = doc.meta.notes ?? "";
  }

  function readTokens(): void {
    const next = copyTokens(doc.tokens);
    if (JSON.stringify(next) !== JSON.stringify(tokens.peek())) tokens.value = next;
  }

  /** Reads node `id`'s place, adding to `dirty` the parents whose children changed. */
  function readPlace(id: NodeId, dirty: Set<ParentId>): void {
    const relation = Object.hasOwn(doc.relations, id) ? doc.relations[id] : undefined;
    const before = places.get(id);
    if (before !== undefined && before.parent !== relation?.parent) {
      members.get(before.parent)?.delete(id);
      dirty.add(before.parent);
    }
    if (relation === undefined) {
      places.delete(id);
      return;
    }
    if (before?.parent !== relation.parent || before.sortKey !== relation.sortKey) {
      memberSet(relation.parent).add(id);
      dirty.add(relation.parent);
    }
    places.set(id, { parent: relation.parent, sortKey: relation.sortKey });
  }

  function memberSet(parent: ParentId): Set<NodeId> {
    let set = members.get(parent);
    if (set === undefined) {
      set = new Set();
      members.set(parent, set);
    }
    return set;
  }

  function childSignal(parent: ParentId): Signal<readonly NodeId[]> {
    let found = children.get(parent);
    if (found === undefined) {
      found = signal<readonly NodeId[]>([]);
      children.set(parent, found);
    }
    return found;
  }

  /** Sorts `parent`'s children by sort key, from the store's own places. */
  function order(parent: ParentId): void {
    const set = members.get(parent);
    const next = set === undefined ? [] : Array.from(set).toSorted(byPlace);
    if (set !== undefined && set.size === 0) members.delete(parent);
    const target = childSignal(parent);
    if (!sameList(target.peek(), next)) target.value = next;
  }

  function byPlace(a: NodeId, b: NodeId): number {
    return compareKeys(places.get(a)!.sortKey, places.get(b)!.sortKey, a, b);
  }

  function orderPages(): void {
    const next = Array.from(pageKeys)
      .toSorted(([a, pa], [b, pb]) => compareKeys(pa.sortKey, pb.sortKey, a, b))
      .map(([id, { name }]) => ({ id, name }));
    const current = pages.peek();
    const same =
      current.length === next.length &&
      current.every((row, i) => row.id === next[i]!.id && row.name === next[i]!.name);
    if (!same) pages.value = next;
  }

  function applyPatches(patches: readonly Patch[]): void {
    const touchedPages = new Set<PageId>();
    const touchedNodes = new Set<NodeId>();
    const touchedPlaces = new Set<NodeId>();
    let touchedTokens = false;
    for (const { path } of patches) {
      const [area, key] = path;
      if (area === "meta") {
        readNotes();
        continue;
      }
      if (area === "tokens") {
        touchedTokens = true;
        continue;
      }
      if (typeof area !== "string" || !AREAS.has(area)) continue;
      if (typeof key !== "string") {
        // A whole area replaced: no command does it, but the store never shows a stale one.
        build();
        return;
      }
      if (area === "pages") touchedPages.add(key);
      else if (area === "nodes") touchedNodes.add(key);
      else touchedPlaces.add(key);
    }
    if (
      touchedPages.size === 0 &&
      touchedNodes.size === 0 &&
      touchedPlaces.size === 0 &&
      !touchedTokens
    ) {
      return;
    }
    batch(() => {
      if (touchedTokens) readTokens();
      for (const id of touchedPages) readPage(id);
      if (touchedPages.size > 0) orderPages();
      const dirty = new Set<ParentId>();
      for (const id of touchedPlaces) readPlace(id, dirty);
      for (const parent of dirty) order(parent);
      // A parent too: its derived name may depend on whether it has children.
      for (const id of touchedNodes.union(dirty)) readNode(id);
    });
  }

  function describe(): string {
    const lines = pages.peek().map(({ id, name }) => `page ${id} ${JSON.stringify(name)}`);
    for (const id of Array.from(fields.keys()).toSorted()) {
      const value = fields.get(id)!.peek();
      lines.push(`node ${id} ${JSON.stringify(value)} in ${places.get(id)?.parent ?? "-"}`);
      const own = styles.get(id)?.peek() ?? {};
      const sorted = Object.keys(own)
        .toSorted()
        .map((property) => [property, own[property]]);
      lines.push(`styles ${id} ${JSON.stringify(sorted)}`);
      const parts = ranges.get(id)?.peek() ?? [];
      if (parts.length > 0) lines.push(`ranges ${id} ${JSON.stringify(parts)}`);
    }
    lines.push(`notes ${JSON.stringify(notes.peek())}`);
    lines.push(`tokens ${JSON.stringify(sortedTokens(tokens.peek()))}`);
    for (const parent of Array.from(children.keys()).toSorted()) {
      const list = children.get(parent)!.peek();
      if (list.length > 0) lines.push(`children ${parent}: ${list.join(" ")}`);
    }
    return lines.join("\n");
  }

  return {
    pages,
    fields: (id) => fields.get(id),
    styles: (id) => styles.get(id),
    ranges: (id) => ranges.get(id),
    tokens,
    notes,
    children: childSignal,
    parentOf: (id) => places.get(id)?.parent,
    applyPatches,
    rebuild: build,
    describe,
  };
}

function compareKeys(ka: SortKey, kb: SortKey, a: string, b: string): number {
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function sameFields(a: NodeFields, b: NodeFields): boolean {
  return (
    a.name === b.name &&
    a.named === b.named &&
    a.type === b.type &&
    a.tag === b.tag &&
    a.hidden === b.hidden &&
    a.locked === b.locked &&
    a.src === b.src
  );
}

function sameStyles(a: Readonly<Styles>, b: Readonly<Styles>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function copyTokens(tokens: Tokens): Tokens {
  const items: Tokens["items"] = {};
  for (const [name, token] of Object.entries(tokens.items)) {
    items[name] = { type: token.type, values: { ...token.values } };
  }
  return { modes: [...tokens.modes], items };
}

/** The modes, then the tokens in name order, for `describe`. */
function sortedTokens(tokens: Readonly<Tokens>): unknown {
  return {
    modes: tokens.modes,
    items: Object.keys(tokens.items)
      .toSorted()
      .map((name) => [name, tokens.items[name]]),
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
