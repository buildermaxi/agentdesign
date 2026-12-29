import { tokenReference } from "./css-styles.ts";
import type { Document, Node, NodeId, NodeTag, PageId, Position, Relation } from "./document.ts";
import type { Tokens, TokenType } from "./tokens.ts";
import { resolveToken } from "./tokens.ts";

/**
 * Where artboards sit on the canvas (#58). An artboard is a node whose parent
 * is a page; its relation holds its `position`, outside its styles, so the position never reaches
 * the exported code. A node that arrives on a page (created there, inserted, duplicated, or moved
 * from a frame or from another page) is placed to the right of that page's artboards.
 */

/** Space left between a new artboard and the rightmost one. */
export const ARTBOARD_GAP_PX = 80;

/**
 * The width a placement counts for an artboard whose width is not a length it can read without
 * laying it out (`auto`, a percentage, a `calc()`…), when nobody measured it (`MeasuredWidths`):
 * `core` has no DOM.
 */
export const ARTBOARD_FALLBACK_WIDTH_PX = 400;

/** The farthest an artboard may sit from the origin, on each axis, in pixels. */
export const MAX_COORDINATE = 1_000_000;

/** The font size `rem` and an unset `em` count: the scene root resets it to `medium`. */
const ROOT_FONT_SIZE_PX = 16;

/** A valid artboard coordinate: a finite number within `MAX_COORDINATE`. */
export function isCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_COORDINATE;
}

const LENGTH = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(px|rem|em)$/i;

/**
 * The width placement counts for an artboard with these styles: its border box as far as styles
 * tell (`placementExtents`), the largest in any token mode, a mode where they do not tell counting
 * `ARTBOARD_FALLBACK_WIDTH_PX`.
 */
export function placementWidth(styles: Readonly<Record<string, string>>, tokens: Tokens): number {
  return Math.max(
    ...placementExtents(styles, tokens, "width").map(
      (extent) => extent ?? ARTBOARD_FALLBACK_WIDTH_PX,
    ),
  );
}

/**
 * The height placement counts for an artboard with these styles (`placementExtents`), the largest
 * in any token mode; `null` when styles do not tell in some mode (`auto`, a percentage…): such an
 * artboard reaches down without end, as far as placement can tell.
 */
export function placementHeight(
  styles: Readonly<Record<string, string>>,
  tokens: Tokens,
): number | null {
  const extents = placementExtents(styles, tokens, "height");
  return extents.includes(null) ? null : Math.max(...(extents as number[]));
}

/**
 * True when only a render tells how wide an artboard with these styles is, in some token mode: its
 * `width` is not a length placement can read, or something that may widen it is not.
 */
export function widthNeedsRender(
  styles: Readonly<Record<string, string>>,
  tokens: Tokens,
): boolean {
  const untold = (property: string) => {
    const value = styles[property]?.trim();
    if (value === undefined || value === "0" || value === "auto") return false;
    return (
      !Object.hasOwn(BORDER_KEYWORDS, value) &&
      tokens.modes.some((mode) => lengthPx(value, styles, tokens, mode) === null)
    );
  };
  return (
    placementExtents(styles, tokens, "width").includes(null) ||
    untold("min-width") ||
    BOX_EDGES.width.some(untold)
  );
}

/** The token types that change no size. */
const PAINT_TOKENS: ReadonlySet<TokenType> = new Set(["color", "shadow", "gradient"]);

/**
 * The token modes to render to know the widest an artboard gets: one of each group that lays out
 * the same, as light and dark most often do.
 */
export function layoutModes(tokens: Tokens): string[] {
  const sizing = Object.values(tokens.items).filter(({ type }) => !PAINT_TOKENS.has(type));
  const seen = new Set<string>();
  return tokens.modes.filter((mode) => {
    const values = JSON.stringify(sizing.map((token) => token.values[mode]));
    if (seen.has(values)) return false;
    seen.add(values);
    return true;
  });
}

/**
 * Rendered widths, in px, for the artboards whose styles do not tell theirs: how far right of its
 * position each reaches, what moves it there (`margin-left`) included. Given by who runs a
 * command that places artboards and can render (`CommandContext.widths`). `null`: it could not be
 * measured, so `ARTBOARD_FALLBACK_WIDTH_PX` counts. One that placement needs and does not find
 * refuses the command (`Unmeasured`) instead of guessing.
 */
export type MeasuredWidths = {
  /** By ID, of the document's nodes: as artboards, for one the command moves onto a page. */
  nodes: ReadonlyMap<NodeId, number | null>;
  /** Of the nodes the command puts on a page, by their place among those it adds there. */
  added: ReadonlyMap<number, number | null>;
};

/** What a refused command needs measured, named as in `MeasuredWidths`. */
export type Unmeasured = { nodes: NodeId[]; added: number[] };

/** The refusal of a command that needs widths nobody gave. */
export type UnmeasuredFailure = { ok: false; message: string; unmeasured: Unmeasured };

/** A node of the document, or the place of one among those a command adds. */
type WidthKey = NodeId | number;

/**
 * The widths one command counts: what styles tell, else what was measured, else the fallback. With
 * no `measured`, nobody can measure: the fallback counts, and nothing is ever missing.
 */
export class ArtboardWidths {
  private readonly missing: Unmeasured = { nodes: [], added: [] };

  constructor(
    private readonly tokens: Tokens,
    private readonly measured: MeasuredWidths | undefined,
  ) {}

  of(styles: Readonly<Record<string, string>>, key: WidthKey): number {
    if (this.measured === undefined || !widthNeedsRender(styles, this.tokens)) {
      return placementWidth(styles, this.tokens);
    }
    const width =
      typeof key === "number" ? this.measured.added.get(key) : this.measured.nodes.get(key);
    if (width === undefined) {
      if (typeof key === "number") this.missing.added.push(key);
      else this.missing.nodes.push(key);
    }
    if (width === undefined || width === null) return placementWidth(styles, this.tokens);
    const told = placementExtents(styles, this.tokens, "width").filter((each) => each !== null);
    return Math.max(width, ...told);
  }

  /** The refusal, when a width asked for was not given: what was placed with it counts for nothing. */
  refusal(): UnmeasuredFailure | undefined {
    const { nodes, added } = this.missing;
    if (nodes.length === 0 && added.length === 0) return undefined;
    return {
      ok: false,
      message: "The width of some artboards is only known once rendered, and was not given.",
      unmeasured: { nodes: [...new Set(nodes)], added: [...new Set(added)] },
    };
  }
}

/** The longhands that add to a content-box size, per axis. */
const BOX_EDGES = {
  width: ["padding-left", "padding-right", "border-left-width", "border-right-width"],
  height: ["padding-top", "padding-bottom", "border-top-width", "border-bottom-width"],
} as const;

/** The widths of `thin`, `medium` and `thick` borders in Chrome. */
const BORDER_KEYWORDS: Readonly<Record<string, number>> = { thin: 1, medium: 3, thick: 5 };

/**
 * The size of an artboard's border box along `axis`, in each token mode, in order: its `width` (or
 * `height`) in `px`, `rem` or `em` (directly or through a token), raised to its `min-width` (or
 * `min-height`), plus its padding and borders in `content-box`, or at least them in `border-box`.
 * `null` in a mode where the size is not a positive length it can read. `max-*` is left out:
 * placement counts the most an artboard may take. Padding in `%` counts nothing: it depends on
 * the canvas.
 */
function placementExtents(
  styles: Readonly<Record<string, string>>,
  tokens: Tokens,
  axis: "width" | "height",
): (number | null)[] {
  return tokens.modes.map((mode) => {
    const size = lengthPx(styles[axis], styles, tokens, mode);
    if (size === null || size <= 0) return null;
    const min = lengthPx(styles[`min-${axis}`], styles, tokens, mode) ?? 0;
    let edges = 0;
    for (const property of BOX_EDGES[axis]) {
      const value = styles[property];
      const keyword = value === undefined ? undefined : BORDER_KEYWORDS[value.trim()];
      edges += Math.max(0, keyword ?? lengthPx(value, styles, tokens, mode) ?? 0);
    }
    return styles["box-sizing"] === "border-box"
      ? Math.max(size, min, edges)
      : Math.max(size, min) + edges;
  });
}

/** The size of an artboard's border box, in px; `null` along an axis its styles do not tell. */
export type ArtboardSize = { width: number | null; height: number | null };

/** The tags Chrome's own styles give no edge, no size and no font size: `styles` say it all. */
const PLAIN_TAGS: ReadonlySet<NodeTag> = new Set([
  "div",
  "p",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "nav",
  "aside",
]);
/** The displays that take a `width` and a `height`: `inline` does not, `none` has no box. */
const SIZED_DISPLAYS: ReadonlySet<string> = new Set([
  "block",
  "flex",
  "grid",
  "inline-block",
  "inline-flex",
  "inline-grid",
]);
/** What makes the box shown another than the one laid out. */
const TRANSFORMS = ["transform", "rotate", "scale"] as const;
/** The keywords the size counts on: held by a token, they are left to a render. */
const READ_KEYWORDS = ["box-sizing", "position"] as const;

/**
 * The size artboard `node` renders at in token mode `mode`, hidden or not, as far as its styles
 * tell it for sure: unlike `placementWidth`, never the most it may take nor a guess, so `null`
 * wherever only a render tells (`auto`, a percentage, a `calc()`, a transform…).
 */
export function artboardSize(
  node: Pick<Node, "tag" | "styles">,
  tokens: Tokens,
  mode: string,
): ArtboardSize {
  const { tag, styles } = node;
  const fontSize = styles["font-size"];
  const told =
    PLAIN_TAGS.has(tag) &&
    SIZED_DISPLAYS.has(styles.display ?? "block") &&
    TRANSFORMS.every((property) => (styles[property] ?? "none") === "none") &&
    READ_KEYWORDS.every((property) => !styles[property]?.includes("var(")) &&
    // Placed so, a box with a ratio grows with its content, past its `width`.
    (styles.position !== "absolute" || (styles["aspect-ratio"] ?? "auto") === "auto") &&
    // An `em` counts in it.
    (fontSize === undefined || lengthPx(fontSize, null, tokens, mode) !== null);
  if (!told) return { width: null, height: null };
  return {
    width: exactExtent(styles, tokens, mode, "width"),
    height: exactExtent(styles, tokens, mode, "height"),
  };
}

function exactExtent(
  styles: Readonly<Record<string, string>>,
  tokens: Tokens,
  mode: string,
  axis: "width" | "height",
): number | null {
  /** `null`: not told. `unset` stands for no value, and for `keyword`. */
  const read = (property: string, keyword: string, unset: number): number | null => {
    const value = styles[property]?.trim();
    if (value === undefined || value === keyword) return unset;
    return value === "0" ? 0 : lengthPx(value, styles, tokens, mode);
  };
  const size = read(axis, "auto", Number.NaN);
  const min = read(`min-${axis}`, "auto", 0);
  const max = read(`max-${axis}`, "none", Number.POSITIVE_INFINITY);
  if (size === null || Number.isNaN(size) || min === null || max === null) return null;
  let edges = 0;
  for (const property of BOX_EDGES[axis]) {
    const width = property.startsWith("border")
      ? borderPx(styles, property, tokens, mode)
      : read(property, "", 0);
    if (width === null) return null;
    edges += width;
  }
  const limited = Math.max(min, Math.min(max, size));
  return styles["box-sizing"] === "border-box" ? Math.max(limited, edges) : limited + edges;
}

/** The width border `property` (`border-left-width`…) takes: none without a style. */
function borderPx(
  styles: Readonly<Record<string, string>>,
  property: string,
  tokens: Tokens,
  mode: string,
): number | null {
  const style = styles[property.replace("width", "style")] ?? "none";
  if (style === "none" || style === "hidden") return 0;
  if (tokenReference(style) !== undefined) return null;
  const value = styles[property]?.trim() ?? "medium";
  if (value === "0") return 0;
  const width = BORDER_KEYWORDS[value] ?? lengthPx(value, styles, tokens, mode);
  // Chrome snaps a fraction to the pixels of the screen.
  return width !== null && Number.isInteger(width) ? width : null;
}

/**
 * `value` in px in token mode `mode`: a length in `px`, `rem` or `em`, directly or through one
 * token. An `em` is of the font size in `styles` (itself read the same way, without going
 * further), else the root's.
 */
function lengthPx(
  value: string | undefined,
  styles: Readonly<Record<string, string>> | null,
  tokens: Tokens,
  mode: string,
  throughToken = false,
): number | null {
  if (value === undefined) return null;
  const token = tokenReference(value);
  if (token !== undefined) {
    if (throughToken) return null;
    const resolved = resolveToken(tokens, token, mode);
    return resolved.ok ? lengthPx(resolved.value, styles, tokens, mode, true) : null;
  }
  const match = LENGTH.exec(value.trim());
  if (match === null) return null;
  const amount = Number(match[1]);
  const unit = (match[2] as string).toLowerCase();
  if (unit === "px") return amount;
  if (unit === "rem") return amount * ROOT_FONT_SIZE_PX;
  // `em` on `width` is the node's own font size.
  const fontSize = styles === null ? null : lengthPx(styles["font-size"], null, tokens, mode);
  return amount * (fontSize ?? ROOT_FONT_SIZE_PX);
}

/** Places artboards one after the other, to the right of a page's artboards. */
export type ArtboardPlacer = {
  /**
   * The position of the next artboard placed, whose styles are `styles` and whose width is looked
   * for under `key`; `null` when it would pass `MAX_COORDINATE` (nothing is placed then): the
   * command refuses with `noRoomForArtboards`.
   */
  next(styles: Readonly<Record<string, string>>, key: WidthKey): Position | null;
  /** An artboard with these styles was placed at `position` by other means: the next go after it. */
  occupy(position: Position, styles: Readonly<Record<string, string>>, key: WidthKey): void;
};

/**
 * A placer for page `pageId` of `doc`: the first artboard goes `ARTBOARD_GAP_PX` right of the
 * rightmost edge of the page's artboards (the widest they can be, by `widths`), at the top
 * of the last one in page order; each next one right of the previous. On an empty page, the first
 * goes at the origin. `except` are nodes left out of the page's artboards (moved away by the same
 * command). Past `MAX_COORDINATE` there is no slot: clamping would pile every next artboard on the
 * same spot (#117). A width is asked of `widths` only once an artboard goes after it: that of the
 * last one placed is never needed.
 */
export function artboardPlacer(
  doc: Document,
  pageId: PageId,
  widths: ArtboardWidths,
  except: ReadonlySet<NodeId> = new Set(),
): ArtboardPlacer {
  let top = 0;
  let lastKey: string | null = null;
  /** The artboards whose right edge does not count in `right` yet. */
  let ahead: { x: number; styles: Readonly<Record<string, string>>; key: WidthKey }[] = [];
  let right: number | null = null;
  for (const [id, relation] of Object.entries(doc.relations)) {
    if (relation.parent !== pageId || except.has(id) || relation.position === undefined) continue;
    const node = doc.nodes[id];
    if (node === undefined) continue;
    ahead.push({ x: relation.position.x, styles: node.styles, key: id });
    if (lastKey === null || relation.sortKey > lastKey) {
      lastKey = relation.sortKey;
      top = relation.position.y;
    }
  }
  return {
    next(styles, key) {
      for (const each of ahead) {
        const edge = each.x + widths.of(each.styles, each.key);
        right = right === null ? edge : Math.max(right, edge);
      }
      ahead = [];
      const x = right === null ? 0 : right + ARTBOARD_GAP_PX;
      if (!isCoordinate(x)) return null;
      ahead.push({ x, styles, key });
      return { x, y: top };
    },
    occupy(position, styles, key) {
      ahead.push({ x: position.x, styles, key });
      top = position.y;
    },
  };
}

/**
 * Where `count` copies of artboard `id` go (`createVariants`): side by side on its row, at its
 * top, each as wide as it and `ARTBOARD_GAP_PX` apart, in the first free space to its right. The
 * row is free where no other artboard of the page comes within `ARTBOARD_GAP_PX` of it, on either
 * axis, counted with `widths` and `placementHeight` (an artboard of unknown height reaches
 * down without end, and so does the row when the original's height is unknown). `null` when the
 * row would pass `MAX_COORDINATE`. `id` must be an artboard.
 */
export function placeBeside(
  doc: Document,
  id: NodeId,
  count: number,
  widths: ArtboardWidths,
): Position[] | null {
  const relation = doc.relations[id] as Relation;
  const origin = relation.position as Position;
  const { styles } = doc.nodes[id] as Node;
  const width = widths.of(styles, id);
  const top = origin.y;
  const bottom = bottomOf(top, placementHeight(styles, doc.tokens));
  const rowWidth = count * width + (count - 1) * ARTBOARD_GAP_PX;
  // The other artboards whose height crosses the row's, gap included, by their horizontal span.
  const obstacles: [left: number, right: number][] = [];
  for (const [other, each] of Object.entries(doc.relations)) {
    if (other === id || each.parent !== relation.parent || each.position === undefined) continue;
    const node = doc.nodes[other];
    if (node === undefined) continue;
    const otherTop = each.position.y;
    const otherBottom = bottomOf(otherTop, placementHeight(node.styles, doc.tokens));
    if (otherTop >= bottom + ARTBOARD_GAP_PX || top >= otherBottom + ARTBOARD_GAP_PX) continue;
    obstacles.push([each.position.x, each.position.x + widths.of(node.styles, other)]);
  }
  obstacles.sort((a, b) => a[0] - b[0]);
  let x = origin.x + width + ARTBOARD_GAP_PX;
  for (const [left, right] of obstacles) {
    // Wholly behind the row's start, gap included: no matter where the row goes.
    if (right + ARTBOARD_GAP_PX <= x) continue;
    // The row fits before it; every later one starts further right.
    if (x + rowWidth + ARTBOARD_GAP_PX <= left) break;
    x = right + ARTBOARD_GAP_PX;
  }
  const positions = Array.from({ length: count }, (_, i) => ({
    x: x + i * (width + ARTBOARD_GAP_PX),
    y: top,
  }));
  return positions.every((position) => isCoordinate(position.x)) ? positions : null;
}

/** The bottom edge of a box at `top` of height `height`, without end for an unknown height. */
function bottomOf(top: number, height: number | null): number {
  return height === null ? Number.POSITIVE_INFINITY : top + height;
}

/** Why an artboard cannot be placed on page `pageId`: `ArtboardPlacer.next` gave `null`. */
export function noRoomForArtboards(pageId: PageId): string {
  return (
    `There is no room for an artboard right of the artboards of page \`${pageId}\` within ` +
    `${MAX_COORDINATE} px of the origin: move the rightmost ones left or make them narrower ` +
    "first, or use another page."
  );
}

/** True for a node whose parent is a page. */
export function isArtboard(doc: Document, id: NodeId): boolean {
  const relation = Object.hasOwn(doc.relations, id) ? doc.relations[id] : undefined;
  return relation !== undefined && Object.hasOwn(doc.pages, relation.parent);
}

/** The position of artboard `id`, or `null` for a node that is not an artboard. */
export function artboardPosition(doc: Document, id: NodeId): Position | null {
  const relation: Relation | undefined = Object.hasOwn(doc.relations, id)
    ? doc.relations[id]
    : undefined;
  return relation?.position === undefined ? null : { ...relation.position };
}
