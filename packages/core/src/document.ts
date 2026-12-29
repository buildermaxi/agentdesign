import type { Comment, CommentId } from "./comments.ts";
import type { TextRange } from "./rich-text.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import type { SortKey } from "./sort-key.ts";
import type { Tokens } from "./tokens.ts";

export { normalizeText } from "./rich-text.ts";

/**
 * The v1 document model. It is exactly the JSON of a `.opendesign` file: plain dictionaries,
 * never a `Map`, a `Set` or a class instance, so it serializes and loads with no conversion.
 */

/**
 * `<counter>-<suffix>` in base 36, e.g. `1f-k3x`. Pages, nodes, comments and replies share the same
 * ID space.
 */
export type NodeId = string;
export type PageId = string;
/** A page's ID stands for the page's synthetic root: an artboard is a node whose parent is a page. */
export type ParentId = NodeId | PageId;

/**
 * The HTML tags a Frame or a Text node may render as. Their type does not depend on the tag. An
 * Image node is always an `img`, an Svg node always an `svg`, and no other node is either.
 */
export const TAGS = [
  "div",
  "span",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "nav",
  "aside",
  "button",
  "a",
  "ul",
  "ol",
  "li",
  "label",
] as const;
export type Tag = (typeof TAGS)[number];
const TAG_SET: ReadonlySet<string> = new Set(TAGS);
/** The tag of every Image node, and of no other node. */
export const IMAGE_TAG = "img";
/** The tag of every Svg node, and of no other node. */
export const SVG_TAG = "svg";
/** The tag of any node. */
export type NodeTag = Tag | typeof IMAGE_TAG | typeof SVG_TAG;

export type Page = { name: string; sortKey: SortKey };
/**
 * Where an artboard sits on its page's canvas: its top-left corner, in CSS pixels. About the canvas
 * only: it is never part of the node's styles, so it never reaches the exported code.
 */
export type Position = { x: number; y: number };
/**
 * A node's place: its parent and its sort key among its siblings. `position` is present exactly
 * when `parent` is a page, that is on an artboard (`checkInvariants`).
 */
export type Relation = { parent: ParentId; sortKey: SortKey; position?: Position };

type NodeBase = {
  /** Only a name that was given (schema 12): without one, `nodeName` derives what is shown. */
  name?: string;
  /** MVP CSS longhands in kebab-case, each a valid literal or naming tokens with `var(--token)` (`validateStyle`). */
  styles: Record<string, string>;
  hidden: boolean;
  locked: boolean;
};
export type FrameNode = NodeBase & { type: "Frame"; tag: Tag };
/**
 * `text` is the whole text, `\n` for a line break, normalized for the node's tag and `white-space`
 * (`normalizeText`). `ranges`, absent when there is none, style parts of it (`TextRange`, #72).
 */
export type TextNode = NodeBase & { type: "Text"; tag: Tag; text: string; ranges?: TextRange[] };
/**
 * An image of the local library. A leaf: no children, no text. `src` is an asset reference
 * (`isAssetReference`) and nothing else: no URL, `data:` URL or path, so a design never depends
 * on the internet. No `alt` and no intrinsic size: the export writes `alt=""`, and an image without
 * `width` and `height` styles takes its natural size once loaded.
 */
export type ImageNode = NodeBase & { type: "Image"; tag: typeof IMAGE_TAG; src: string };
/**
 * Inline SVG: an icon, a shape. A leaf: no children, no text. `markup` is the whole `<svg>` element,
 * its root attributes (`viewBox`…) included, sanitized and canonical (`isCanonicalSvg`); the root's
 * `style` and `data-od-*` attributes are not part of it, they are the node's `styles`, name and
 * flags. `styles` apply to the root; the presentation attributes inside the markup (`fill`,
 * `stroke`…) are the one part of rendering that does not come from `styles`.
 */
export type SvgNode = NodeBase & { type: "Svg"; tag: typeof SVG_TAG; markup: string };
export type Node = FrameNode | TextNode | ImageNode | SvgNode;
/** The node types, in the order they were introduced. */
export const NODE_TYPES = [
  "Frame",
  "Text",
  "Image",
  "Svg",
] as const satisfies readonly Node["type"][];

/** What the design says of itself. */
export type Meta = {
  /** The project notes (schema 14), absent when there are none (`isNotes`). */
  notes?: string;
};

export type Document = {
  schema: number;
  pages: Record<PageId, Page>;
  nodes: Record<NodeId, Node>;
  relations: Record<NodeId, Relation>;
  tokens: Tokens;
  /** Comments pinned to nodes (schema 6): they travel with the design. */
  comments: Record<CommentId, Comment>;
  meta: Meta;
};

/** An empty, valid document: no page, no node. */
export function createDocument(): Document {
  return {
    schema: SCHEMA_VERSION,
    pages: {},
    nodes: {},
    relations: {},
    tokens: { modes: ["default"], items: {} },
    comments: {},
    meta: {},
  };
}

/** A page or node name: a non-empty string with no control character (U+0000–U+001F, U+007F). */
export function isValidName(value: unknown): value is string {
  if (typeof value !== "string" || value === "") return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/** True for the tags of `TAGS`. */
export function isTag(value: unknown): value is Tag {
  return typeof value === "string" && TAG_SET.has(value);
}
