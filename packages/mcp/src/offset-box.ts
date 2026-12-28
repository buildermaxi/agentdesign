import type { Node, NodeId } from "@opendesign/core";
import type { MeasuredElement } from "./renderer.ts";

/**
 * A node's box in the coordinates its `left` and `top` count in, from what Chrome measured of it
 * and of its ancestors: pure geometry, no Chrome needed to test it.
 */

/** A box in CSS pixels. */
export type MeasuredBox = { x: number; y: number; width: number; height: number };

/** Where a node is in its containing block. */
export type OffsetBox = {
  /**
   * The node's box as displayed (its own transform included), from the top left corner of the
   * padding box of `containingBlock`, in that block's own pixels: what a `position: absolute` node
   * there writes as `left` and `top` to be at the same place. Absent when the block is scaled to
   * nothing: no such place exists.
   */
  offsetBox?: MeasuredBox;
  /** The nearest ancestor that is positioned, transformed or filtered, else the artboard. */
  containingBlock: NodeId;
};

/** The properties that transform a box: set to anything but `none`, it contains absolutes. */
export const TRANSFORMING = ["transform", "translate", "rotate", "scale"] as const;
/** The properties that contain absolutes as a transform does, but move nothing. */
export const FILTERING = ["filter", "backdrop-filter"] as const;

/** The computed values `offsetBoxOf` reads of each element. */
export const OFFSET_PROPERTIES = [
  "display",
  "position",
  "border-left-width",
  "border-top-width",
  "margin-left",
  "margin-top",
  ...TRANSFORMING,
  ...FILTERING,
] as const;

/** A node that has a box, as Chrome laid it out, with `OFFSET_PROPERTIES` among its styles. */
export type LaidOutNode = { id: NodeId; type: Node["type"]; element: MeasuredElement };

/** The linear part of a 2D transform, as CSS's `matrix(a, b, c, d, …)`: what moves is left out. */
type Linear = readonly [a: number, b: number, c: number, d: number];

const IDENTITY: Linear = [1, 0, 0, 1];
/** Below this, a term is the noise of a sine or a cosine: zero. */
const NOISE = 1e-9;

const px = (value: string | undefined) => {
  const number = Number.parseFloat(value ?? "");
  return Number.isFinite(number) ? number : 0;
};
const isSet = (node: LaidOutNode, property: string) =>
  !["none", "", undefined].includes(node.element.styles[property]);

/** A term of a product of matrices, noise removed. */
const term = (value: number) => (Math.abs(value) < NOISE ? 0 : value);

/** `m` applied after `n`. */
function multiply(m: Linear, n: Linear): Linear {
  return [
    term(m[0] * n[0] + m[2] * n[1]),
    term(m[1] * n[0] + m[3] * n[1]),
    term(m[0] * n[2] + m[2] * n[3]),
    term(m[1] * n[2] + m[3] * n[3]),
  ];
}

/** Chrome transforms every box but an inline one: text, or a `span`; an image or an icon it does. */
const transformable = ({ type, element }: LaidOutNode) =>
  element.styles.display !== "inline" || type === "Image" || type === "Svg";

/** Whether `node` is the containing block of the absolutely positioned nodes inside it. */
function containsAbsolutes(node: LaidOutNode): boolean {
  return (
    !["static", "", undefined].includes(node.element.styles.position) ||
    FILTERING.some((property) => isSet(node, property)) ||
    (transformable(node) && TRANSFORMING.some((property) => isSet(node, property)))
  );
}

/** The linear part of a node's own transform: `rotate`, then `scale`, then `transform`. */
function linearOf(node: LaidOutNode): Linear {
  if (!transformable(node)) return IDENTITY;
  const { rotate = "", scale = "", transform = "" } = node.element.styles;
  let linear = IDENTITY;
  // As Chrome computes them: `30deg`, `1.5` or `2 0.5`, `matrix(a, b, c, d, e, f)`.
  const angle = /^(\S+)deg$/.exec(rotate);
  if (angle !== null) {
    const radians = (Number(angle[1]) * Math.PI) / 180;
    const [sin, cos] = [Math.sin(radians), Math.cos(radians)];
    linear = multiply(linear, [cos, sin, -sin, cos]);
  }
  const [x, y = x] = scale.split(" ").map(Number);
  if (scale !== "" && Number.isFinite(x) && Number.isFinite(y)) {
    linear = multiply(linear, [x as number, 0, 0, y as number]);
  }
  const matrix = /^matrix\((.*)\)$/.exec(transform)?.[1]?.split(",").map(Number);
  if (matrix?.length === 6 && matrix.every(Number.isFinite)) {
    linear = multiply(linear, matrix.slice(0, 4) as unknown as Linear);
  }
  return linear;
}

/**
 * The size, in coordinates that `outer` turns into the page's, of the box around an element whose
 * own transform is `own`. When `outer` keeps the axes (no transform, a scale, a quarter turn), the
 * page's box says it.
 */
function sizeIn(outer: Linear, element: MeasuredElement, own: Linear): Size {
  const [a, b, c, d] = outer.map(Math.abs) as unknown as Linear;
  const { box } = element;
  if (b === 0 && c === 0) return { width: box.width / a, height: box.height / d };
  if (a === 0 && d === 0) return { width: box.height / b, height: box.width / c };
  return boxAround(own, laidOutSize(multiply(outer, own), element));
}

type Size = { width: number; height: number };

/** The size of the box around a rectangle of this size once `linear` is applied to it. */
function boxAround(linear: Linear, { width, height }: Size): Size {
  const [a, b, c, d] = linear.map(Math.abs) as unknown as Linear;
  return { width: a * width + c * height, height: b * width + d * height };
}

/** Under this part of its terms, a determinant is too small to divide by: near an eighth turn. */
const ILL_CONDITIONED = 0.1;

/**
 * The size an element is laid out at, before `toPage` transforms it: the one whose box around is
 * the page's. Near an eighth turn, where many have the same box around them, and for lines of text,
 * which are no rectangle, it is Chrome's, in whole pixels.
 */
function laidOutSize(toPage: Linear, element: MeasuredElement): Size {
  const { box, offsetWidth, offsetHeight } = element;
  const [a, b, c, d] = toPage.map(Math.abs) as unknown as Linear;
  const determinant = a * d - b * c;
  if (Math.abs(determinant) > ILL_CONDITIONED * (a * d + b * c)) {
    const width = (d * box.width - c * box.height) / determinant;
    const height = (a * box.height - b * box.width) / determinant;
    const near = Math.abs(width - offsetWidth) <= 1 && Math.abs(height - offsetHeight) <= 1;
    if (near) return { width, height };
  }
  return { width: offsetWidth, height: offsetHeight };
}

const centerOf = ({ box }: MeasuredElement) => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
});

/** To a millionth: exact for Chrome's layout units (1/64 px), without the noise of a division. */
const round = (value: number) => Math.round(value * 1e6) / 1e6 + 0;

/** A distance found with `offsetLeft`: within a pixel, it is its rounding, not another line. */
const unrounded = (value: number) => (Math.abs(value) <= 1 ? 0 : value);

/**
 * Where the first line of the first node of `path` starts in the box around all its lines. Only an
 * inline box breaks over lines: Chrome counts `left` and `top` inside it from the first one, which
 * starts where the text before it ends, while the next ones start at the left.
 */
function firstLineOf(path: readonly LaidOutNode[]): { x: number; y: number } {
  const [inline, ...ancestors] = path;
  const none = { x: 0, y: 0 };
  if (inline === undefined || transformable(inline)) return none;
  const around = offsetBoxOf(path)?.offsetBox;
  if (around === undefined) return none;
  // Chrome gives `offsetLeft` from the padding box of a block, but the border box of an inline one.
  const outer = ancestors.find(containsAbsolutes);
  const edge = outer === undefined || transformable(outer) ? {} : outer.element.styles;
  const { offsetLeft, offsetTop } = inline.element;
  return {
    x: unrounded(offsetLeft - px(edge["border-left-width"]) - around.x),
    y: unrounded(offsetTop - px(edge["border-top-width"]) - around.y),
  };
}

/**
 * Where the first node of `path` is in its containing block. `path` goes from the node up to its
 * artboard, through its ancestors that have a box. Nothing for an artboard, which has no block.
 *
 * Nothing between a node and its containing block is transformed, so the page shows the block's
 * coordinates through one linear map, the block's and its ancestors' transforms. It takes the
 * center of a box to the center of the box around its image: centers are compared, whatever the
 * transform, then corners are found from the sizes.
 */
export function offsetBoxOf(path: readonly LaidOutNode[]): OffsetBox | undefined {
  const [node, ...ancestors] = path;
  const board = ancestors.at(-1);
  if (node === undefined || board === undefined) return undefined;
  const at = ancestors.findIndex(containsAbsolutes);
  const block = ancestors[at] ?? board;
  const { styles } = block.element;
  // With no such ancestor, the artboard's slot is the block (`ARTBOARD_SLOT_STYLE`): its corner is
  // that of the artboard's margin box.
  const firstLine = firstLineOf(ancestors.slice(Math.max(at, 0)));
  const corner =
    at === -1
      ? { x: -px(styles["margin-left"]), y: -px(styles["margin-top"]) }
      : {
          x: px(styles["border-left-width"]) + firstLine.x,
          y: px(styles["border-top-width"]) + firstLine.y,
        };
  const toPage = ancestors
    .slice(Math.max(at, 0))
    .reduce((inner, each) => multiply(linearOf(each), inner), IDENTITY);
  const [a, b, c, d] = toPage;
  const determinant = a * d - b * c;
  if (Math.abs(determinant) < NOISE) return { containingBlock: block.id };
  const size = sizeIn(toPage, node.element, linearOf(node));
  const blockSize = sizeIn(toPage, block.element, IDENTITY);
  const [from, to] = [centerOf(block.element), centerOf(node.element)];
  const [dx, dy] = [to.x - from.x, to.y - from.y];
  return {
    offsetBox: {
      x: round((d * dx - c * dy) / determinant + (blockSize.width - size.width) / 2 - corner.x),
      y: round((a * dy - b * dx) / determinant + (blockSize.height - size.height) / 2 - corner.y),
      width: round(size.width),
      height: round(size.height),
    },
    containingBlock: block.id,
  };
}
