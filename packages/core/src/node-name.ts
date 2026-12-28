import { paintsBackground } from "./css-dependents.ts";
import { CSS_WIDE_KEYWORDS } from "./css-values.ts";
import type { Document, Node, NodeId, NodeTag } from "./document.ts";
import { svgTitle } from "./svg.ts";

/**
 * The name a node is shown under (#170): the one it was given (`data-od-name`, `setNodeProps`, a
 * rename), the only one the document stores, or else one derived from what the node is, made each
 * time it is read, so it follows every change and is never mistaken for a choice.
 */

/** What a name is read from: a `Node`, or an `ImportedNode`. */
type Named = {
  type: Node["type"];
  tag: NodeTag;
  name?: string;
  styles: Readonly<Record<string, string>>;
  text?: string;
  markup?: string;
};

/** Most characters of a text a derived name takes, before its ellipsis. */
const NAME_LENGTH = 40;

/** What a Frame of each tag is named: none for `div` and `span`, which say nothing. */
const TAG_NAMES: Readonly<Partial<Record<NodeTag, string>>> = {
  p: "Paragraph",
  h1: "Heading",
  h2: "Heading",
  h3: "Heading",
  h4: "Heading",
  h5: "Heading",
  h6: "Heading",
  section: "Section",
  article: "Article",
  header: "Header",
  footer: "Footer",
  main: "Main",
  nav: "Nav",
  aside: "Aside",
  button: "Button",
  a: "Link",
  ul: "List",
  ol: "List",
  li: "List item",
  label: "Label",
};

/** The name `node` is shown under. `hasChildren` is only asked when the name depends on it. */
export function nodeName(node: Named, hasChildren: () => boolean): string {
  return node.name ?? derivedName(node, hasChildren);
}

/** `nodeName` of node `id` of `doc`, for one node: use `nodeNamer` to name many. */
export function nodeNameIn(doc: Document, id: NodeId): string {
  return nodeName(doc.nodes[id] as Node, () =>
    Object.values(doc.relations).some((relation) => relation.parent === id),
  );
}

/** `nodeNameIn` for many nodes of `doc`: it reads the relations once, and only if a name needs it. */
export function nodeNamer(doc: Document): (id: NodeId) => string {
  let parents: Set<string> | undefined;
  const hasChildren = (id: NodeId) =>
    (parents ??= new Set(Object.values(doc.relations).map(({ parent }) => parent))).has(id);
  return (id) => nodeName(doc.nodes[id] as Node, () => hasChildren(id));
}

/**
 * The name of a node with none given: a Text after the first line of its text; a Frame after its
 * tag (`TAG_NAMES`), "Rectangle" for a `div` or `span` with no children and a fill, else "Frame";
 * an Svg after its `<title>`, else "Icon"; "Image".
 */
function derivedName(node: Omit<Named, "name">, hasChildren: () => boolean): string {
  switch (node.type) {
    case "Text":
      return textName(node.text ?? "") ?? "Text";
    case "Image":
      return "Image";
    case "Svg":
      return textName(svgTitle(node.markup ?? "") ?? "") ?? "Icon";
    case "Frame":
      return (
        TAG_NAMES[node.tag] ?? (hasFill(node.styles) && !hasChildren() ? "Rectangle" : "Frame")
      );
  }
}

/** Whether `styles` paint a background. One with a token is taken to: its value is not read. */
function hasFill(styles: Readonly<Record<string, string>>): boolean {
  const fills: Record<string, string> = {};
  for (const property of ["background-color", "background-image"]) {
    const value = styles[property];
    if (value !== undefined && !CSS_WIDE_KEYWORDS.has(value)) fills[property] = value;
  }
  return Object.keys(fills).length > 0 && paintsBackground(fills);
}

/** What a name shows as a space: whitespace, and the control characters no name holds. */
// oxlint-disable-next-line no-control-regex -- the control characters are what is matched
const BLANK = /[\s\u0000-\u001f\u007f]/;
// oxlint-disable-next-line no-control-regex -- the control characters are what is matched
const INK = /[^\s\u0000-\u001f\u007f]/;

/**
 * The start of the first line of `text` that is not blank, as a name: whitespace collapsed, cut at
 * a word past `NAME_LENGTH` characters. `undefined` when every line is blank. Reads no further than
 * it needs: a long text is named on each change.
 */
function textName(text: string): string | undefined {
  const start = text.search(INK);
  if (start === -1) return undefined;
  let words = "";
  let gap = false;
  for (let i = start; i < text.length && words.length <= NAME_LENGTH; i++) {
    const character = text.charAt(i);
    if (character === "\n") break;
    if (BLANK.test(character)) {
      gap = true;
      continue;
    }
    words += gap ? ` ${character}` : character;
    gap = false;
  }
  if (words.length <= NAME_LENGTH) return words;
  const space = words.slice(0, NAME_LENGTH + 1).lastIndexOf(" ");
  if (space > NAME_LENGTH / 2) return `${words.slice(0, space)}…`;
  // Never half a character: a high surrogate stays with the low one it would leave.
  const high = words.charCodeAt(NAME_LENGTH - 1);
  const end = high >= 0xd800 && high <= 0xdbff ? NAME_LENGTH - 1 : NAME_LENGTH;
  return `${words.slice(0, end).trimEnd()}…`;
}
