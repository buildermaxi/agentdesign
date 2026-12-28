import type { JsonObject, JsonValue } from "./patch.ts";

/**
 * The names files stored by default before schema 12, which did not record who named a node: the
 * rules of #129 as they were, frozen. What a node is shown under today is `nodeName`'s.
 */

/** The schema of the builds that first named a node after its text or its tag (#129). */
const FIRST_SCHEMA = 9;

/** Most characters of a text a default name took, before its ellipsis. */
const NAME_LENGTH = 40;

/** What a Frame of each tag was named, `div` and `span` aside: they took their first text. */
const TAG_NAMES: ReadonlyMap<JsonValue | undefined, string> = new Map([
  ["p", "Paragraph"],
  ["h1", "Heading"],
  ["h2", "Heading"],
  ["h3", "Heading"],
  ["h4", "Heading"],
  ["h5", "Heading"],
  ["h6", "Heading"],
  ["section", "Section"],
  ["article", "Article"],
  ["header", "Header"],
  ["footer", "Footer"],
  ["main", "Main"],
  ["nav", "Nav"],
  ["aside", "Aside"],
  ["button", "Button"],
  ["a", "Link"],
  ["ul", "List"],
  ["ol", "List"],
  ["li", "List item"],
  ["label", "Label"],
]);

/**
 * Removes the `name` of each node that bears the one an import gave it by default: the name of its
 * type ("Frame", the only one before #129), or the one its text, its tag or its first text gives
 * now. Nothing tells such a name from the same one chosen on purpose, so that one goes too. A
 * default name whose text has changed since no longer matches, and stays as if it was chosen.
 *
 * Two kinds of nodes only lose the name of their type, as any other was chosen, or most likely was:
 * - those of a file saved before #129, at a schema (`from`) under `FIRST_SCHEMA`;
 * - artboards, a page's `div`s: `createArtboard` always asks for a name, and one equal to the
 *   artboard's first words ("Settings") is more likely that than an import's.
 *
 * The file is not validated yet: only nodes reached from a page are read, each once, and what is not
 * shaped as expected is left for validation to report.
 */
export function dropDefaultNames(file: JsonObject, from: number): JsonValue {
  const nodes = objectAt(file, "nodes");
  const pages = objectAt(file, "pages");
  const relations = objectAt(file, "relations");
  if (nodes === undefined || pages === undefined || relations === undefined) return file;

  const children = new Map<string, { id: string; sortKey: string }[]>();
  for (const id of Object.keys(relations)) {
    const relation = objectAt(relations, id);
    if (typeof relation?.parent !== "string" || typeof relation.sortKey !== "string") continue;
    const siblings = children.get(relation.parent);
    const entry = { id, sortKey: relation.sortKey };
    if (siblings === undefined) children.set(relation.parent, [entry]);
    else siblings.push(entry);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
  }

  // Parents before their children, read backwards.
  const order: string[] = [];
  // A file with an ID that is both a page and a node may loop.
  const seen = new Set<string>();
  const stack = Object.keys(pages).flatMap((page) =>
    (children.get(page) ?? []).map(({ id }) => id),
  );
  const topLevel = new Set(stack);
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const child of children.get(id) ?? []) stack.push(child.id);
  }
  // The name each subtree's first text gives, made once per Text.
  const firstNames = new Map<string, string>();
  for (const id of order.toReversed()) {
    const node = objectAt(nodes, id);
    if (node === undefined) continue;
    let first: string | undefined;
    if (node.type === "Text")
      first = typeof node.text === "string" ? textName(node.text) : undefined;
    else {
      for (const child of children.get(id) ?? []) {
        first = firstNames.get(child.id);
        if (first !== undefined) break;
      }
    }
    if (first !== undefined) firstNames.set(id, first);
    const artboard = topLevel.has(id) && node.type === "Frame" && node.tag === "div";
    const typeOnly = artboard || from < FIRST_SCHEMA;
    if (node.name === node.type || (!typeOnly && node.name === defaultName(node, first))) {
      delete node.name;
    }
  }
  return file;
}

/** The name #129 gave `node`, whose subtree's first text gives `first`. */
function defaultName(node: JsonObject, first: string | undefined): JsonValue | undefined {
  if (node.type === "Text") return first ?? node.type;
  if (node.type !== "Frame") return node.type;
  return TAG_NAMES.get(node.tag) ?? first ?? node.type;
}

/** The start of `text` as a name, whitespace collapsed, or `undefined` when nothing is left. */
function textName(text: string): string | undefined {
  // oxlint-disable-next-line no-control-regex -- the control characters are what is matched
  const words = text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  if (words === "") return undefined;
  if (words.length <= NAME_LENGTH) return words;
  const cut = words.slice(0, NAME_LENGTH + 1);
  const space = cut.lastIndexOf(" ");
  if (space > NAME_LENGTH / 2) return `${cut.slice(0, space)}…`;
  const high = words.charCodeAt(NAME_LENGTH - 1);
  const end = high >= 0xd800 && high <= 0xdbff ? NAME_LENGTH - 1 : NAME_LENGTH;
  return `${words.slice(0, end)}…`;
}

function objectAt(value: JsonObject, key: string): JsonObject | undefined {
  const field = Object.hasOwn(value, key) ? value[key] : undefined;
  return typeof field === "object" && field !== null && !Array.isArray(field) ? field : undefined;
}
