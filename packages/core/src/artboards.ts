import { tokenReference } from "./css-styles.ts";
import type { Document, Node, NodeId, PageId, Position, Relation } from "./document.ts";
import type { Tokens } from "./tokens.ts";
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
 * laying it out (`auto`, a percentage, a `calc()`…). Placement cannot measure: `core` has no DOM.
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

const LENGTH = /^(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|rem|em)$/i;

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
   * The position of the next artboard placed, whose styles are `styles`; `null` when it would pass
   * `MAX_COORDINATE` (nothing is placed then): the command refuses with `noRoomForArtboards`.
   */
  next(styles: Readonly<Record<string, string>>): Position | null;
  /** An artboard with these styles was placed at `position` by other means: the next go after it. */
  occupy(position: Position, styles: Readonly<Record<string, string>>): void;
};

/**
 * A placer for page `pageId` of `doc`: the first artboard goes `ARTBOARD_GAP_PX` right of the
 * rightmost edge of the page's artboards (the widest they can be, by `placementWidth`), at the top
 * of the last one in page order; each next one right of the previous. On an empty page, the first
 * goes at the origin. `except` are nodes left out of the page's artboards (moved away by the same
 * command). Past `MAX_COORDINATE` there is no slot: clamping would pile every next artboard on the
 * same spot (#117).
 */
export function artboardPlacer(
  doc: Document,
  pageId: PageId,
  except: ReadonlySet<NodeId> = new Set(),
): ArtboardPlacer {
  let right: number | null = null;
  let top = 0;
  let lastKey: string | null = null;
  for (const [id, relation] of Object.entries(doc.relations)) {
    if (relation.parent !== pageId || except.has(id) || relation.position === undefined) continue;
    const node = doc.nodes[id];
    if (node === undefined) continue;
    const edge = relation.position.x + placementWidth(node.styles, doc.tokens);
    right = right === null ? edge : Math.max(right, edge);
    if (lastKey === null || relation.sortKey > lastKey) {
      lastKey = relation.sortKey;
      top = relation.position.y;
    }
  }
  return {
    next(styles) {
      const x = right === null ? 0 : right + ARTBOARD_GAP_PX;
      if (!isCoordinate(x)) return null;
      right = x + placementWidth(styles, doc.tokens);
      return { x, y: top };
    },
    occupy(position, styles) {
      const edge = position.x + placementWidth(styles, doc.tokens);
      right = right === null ? edge : Math.max(right, edge);
      top = position.y;
    },
  };
}

/**
 * Where `count` copies of artboard `id` go (`createVariants`): side by side on its row, at its
 * top, each as wide as it and `ARTBOARD_GAP_PX` apart, in the first free space to its right. The
 * row is free where no other artboard of the page comes within `ARTBOARD_GAP_PX` of it, on either
 * axis, counted with `placementWidth` and `placementHeight` (an artboard of unknown height reaches
 * down without end, and so does the row when the original's height is unknown). `null` when the
 * row would pass `MAX_COORDINATE`. `id` must be an artboard.
 */
export function placeBeside(doc: Document, id: NodeId, count: number): Position[] | null {
  const relation = doc.relations[id] as Relation;
  const origin = relation.position as Position;
  const { styles } = doc.nodes[id] as Node;
  const width = placementWidth(styles, doc.tokens);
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
    obstacles.push([each.position.x, each.position.x + placementWidth(node.styles, doc.tokens)]);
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
