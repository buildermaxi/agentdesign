import type { BoxMetrics, NodeId, Sides } from "@opendesign/core";
import { type Axes, product, SCENE_AXES, transformAxes } from "./axes.ts";
import type { Rect, Size } from "./camera.ts";

/**
 * What a gesture reads of a node as Chrome computed it, besides its box: the translation's inputs
 * (`BoxMetrics` of `core`), its margins, its gaps, how its parent's lengths show in the scene, and
 * for an absolute node where it is placed. Lengths in the node's own CSS pixels.
 */
export type NodeMetrics = {
  box: BoxMetrics;
  margins: Sides;
  /** `column-gap` and `row-gap`, `0` for `normal`. */
  gap: { column: number; row: number };
  /**
   * How a length of the node's parent shows in the scene: the transforms of its ancestors, those
   * of its containing block included (the scene's axes for none). A pointer's move in the scene is
   * a move along them.
   */
  axes: Axes;
  /** Where an absolute node is placed in its containing block: `null` for another, or unknown. */
  placement: Placement | null;
};

/** Where an absolute node is, in its containing block's own CSS pixels: what its offsets say. */
export type Placement = {
  /** The size of the containing block: its padding box, or a grid item's grid area. */
  block: Size;
  /**
   * The node's border box as laid out, before any transform of its own, from the block's top left
   * corner: `left: 0; top: 0` puts its margin box there.
   */
  box: Rect;
};

/** What the panel reads of a computed style: one property at a time. */
export type ComputedStyle = Pick<CSSStyleDeclaration, "getPropertyValue">;

/** Reads node `id`'s metrics, or `null` when it does not render. */
export type MetricsReader = (id: NodeId) => NodeMetrics | null;

const ZERO: Sides = { top: 0, right: 0, bottom: 0, left: 0 };

/** Metrics of nothing: no padding, border, margin, gap or limit. */
export const EMPTY_METRICS: NodeMetrics = {
  box: {
    padding: ZERO,
    border: ZERO,
    boxSizing: "content-box",
    min: { width: 0, height: 0 },
    max: { width: Infinity, height: Infinity },
  },
  margins: ZERO,
  gap: { column: 0, row: 0 },
  axes: SCENE_AXES,
  placement: null,
};

function px(value: string): number {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}

function sides(style: CSSStyleDeclaration, prefix: string, suffix = ""): Sides {
  return {
    top: px(style.getPropertyValue(`${prefix}-top${suffix}`)),
    right: px(style.getPropertyValue(`${prefix}-right${suffix}`)),
    bottom: px(style.getPropertyValue(`${prefix}-bottom${suffix}`)),
    left: px(style.getPropertyValue(`${prefix}-left${suffix}`)),
  };
}

/**
 * The DOM's reader: `getComputedStyle` of each element and of its ancestors (the nodes', for their
 * transforms), and for an absolute element, its offset parent's padding box or its grid area.
 */
export function domMetrics(elements: () => ReadonlyMap<NodeId, Element>): MetricsReader {
  return (id) => {
    const element = elements().get(id);
    const view = element?.ownerDocument.defaultView;
    if (element === undefined || view === null || view === undefined) return null;
    if (element.getClientRects().length === 0) return null;
    const style = view.getComputedStyle(element);
    const padding = sides(style, "padding");
    const border = sides(style, "border", "-width");
    const boxSizing =
      style.getPropertyValue("box-sizing") === "border-box" ? "border-box" : "content-box";
    // Limits in the node's own box-sizing, as border-box sizes.
    const extra = (axis: "x" | "y") =>
      boxSizing === "border-box"
        ? 0
        : axis === "x"
          ? padding.left + padding.right + border.left + border.right
          : padding.top + padding.bottom + border.top + border.bottom;
    const placement =
      style.getPropertyValue("position") === "absolute"
        ? placementOf(element, style, view, extra)
        : null;
    // A limit Chrome computes in px is read as it is; a width limit in % is of the containing
    // block's width (see `percentBase`). Anything else (`calc()` with a %, a height in %, whose
    // base may not be definite, `fit-content`…) is no limit rather than a wrong one: Chrome still
    // applies it to the box.
    const limit = (value: string, axis: "x" | "y", none: number) => {
      const length = /^(-?\d*\.?\d+(?:e[+-]?\d+)?)px$/i.exec(value);
      if (length !== null) return Number(length[1]) + extra(axis);
      const percent = /^(\d*\.?\d+(?:e[+-]?\d+)?)%$/i.exec(value);
      // Only a percentage reads its base: a grid area's costs a layout.
      if (percent === null || axis !== "x") return none;
      const base = percentBase(element, style, view, placement);
      return base === null ? none : (Number(percent[1]) / 100) * base + extra(axis);
    };
    return {
      box: {
        padding,
        border,
        boxSizing,
        min: {
          width: limit(style.getPropertyValue("min-width"), "x", 0),
          height: limit(style.getPropertyValue("min-height"), "y", 0),
        },
        max: {
          width: limit(style.getPropertyValue("max-width"), "x", Infinity),
          height: limit(style.getPropertyValue("max-height"), "y", Infinity),
        },
      },
      margins: sides(style, "margin"),
      gap: {
        column: gapPx(style.getPropertyValue("column-gap")),
        row: gapPx(style.getPropertyValue("row-gap")),
      },
      axes: axesOf(element, view),
      placement,
    };
  };
}

/** True when a computed style transforms its element. */
function isTransformed(style: CSSStyleDeclaration): boolean {
  return TRANSFORMS.some((name) => !["", "none"].includes(style.getPropertyValue(name)));
}

const TRANSFORMS = ["transform", "translate", "rotate", "scale"] as const;

/**
 * How a length of `element`'s parent shows in the scene: the transforms of its ancestors that are
 * nodes, the innermost applied first. The scene's own (the camera) is not one of them.
 */
function axesOf(element: Element, view: Window): Axes {
  let axes = SCENE_AXES;
  for (let at = element.parentElement; at?.hasAttribute("data-od-id"); at = at.parentElement) {
    const style = view.getComputedStyle(at);
    if (!isTransformed(style)) continue;
    const own = transformAxes(
      style.getPropertyValue("transform"),
      style.getPropertyValue("rotate"),
      style.getPropertyValue("scale"),
    );
    axes = product(own, axes);
  }
  return axes;
}

/**
 * Where absolute `element`, whose computed style is `style`, is placed: in its containing block
 * (see `containingBlock`), the box its offsets give, as Chrome computes them (the used ones, from
 * that block, a grid area included). With both offsets of an axis set and room left between them,
 * Chrome reports them as written: the box is where its `justify-self` or `align-self` puts it in
 * that room. `extra` is what the width and height do not hold of the border box. Its `block` is
 * read when first asked for (a grid area costs a layout). `null` when the block is unknown.
 */
function placementOf(
  element: Element,
  style: CSSStyleDeclaration,
  view: Window,
  extra: (axis: "x" | "y") => number,
): Placement | null {
  const block = containingBlock(element, view);
  if (block === null) return null;
  const value = (name: string) => px(style.getPropertyValue(name));
  const box = {
    x: value("left") + value("margin-left"),
    y: value("top") + value("margin-top"),
    width: value("width") + extra("x"),
    height: value("height") + extra("y"),
  };
  // A grid area is measured only when asked: a hover reads the metrics, and needs none.
  let size: Size | undefined;
  const sized = () => (size ??= blockSize(element, style, block, view));
  const horizontal = selfAlignment(style.getPropertyValue("justify-self"));
  if (horizontal.factor !== 0) {
    const room = sized().width - value("right") - value("margin-right") - box.width - box.x;
    if (!(horizontal.safe && room < 0)) box.x += horizontal.factor * room;
  }
  const vertical = selfAlignment(style.getPropertyValue("align-self"));
  if (vertical.factor !== 0) {
    const room = sized().height - value("bottom") - value("margin-bottom") - box.height - box.y;
    if (!(vertical.safe && room < 0)) box.y += vertical.factor * room;
  }
  return {
    get block() {
      return sized();
    },
    box,
  };
}

/**
 * Where a computed `justify-self` or `align-self` puts a box in the room left to it: `factor` of
 * that room from its start (0 at the start, the left or top here, 1 at its end). A `safe` one goes
 * to the start when the box overflows.
 */
function selfAlignment(value: string): { factor: number; safe: boolean } {
  const words = value.trim().split(/\s+/);
  const position = words.at(-1) ?? "";
  const factor =
    position === "center"
      ? 0.5
      : ["end", "flex-end", "self-end", "right"].includes(position)
        ? 1
        : 0;
  return { factor, safe: words[0] === "safe" };
}

/**
 * The containing block of an absolute element: its offset parent; for an element that has none
 * (an `svg`, which is no `HTMLElement`), its nearest ancestor that contains absolutes (see
 * `containsAbsolutes`).
 */
function containingBlock(element: Element, view: Window): HTMLElement | null {
  return "offsetParent" in element
    ? ((element as HTMLElement).offsetParent as HTMLElement | null)
    : positionedAncestor(element, view);
}

/**
 * The size of absolute `element`'s containing block `block`, in the block's CSS pixels: its padding
 * box, or for an item of a grid, its grid area. Chrome tells no grid area: a probe placed in the
 * same one, filling it, measures it, and goes before anything is drawn.
 */
function blockSize(
  element: Element,
  style: CSSStyleDeclaration,
  block: HTMLElement,
  view: Window,
): Size {
  const padding = { width: block.clientWidth, height: block.clientHeight };
  if (element.parentElement !== block) return padding;
  if (!/^(inline-)?grid$/.test(view.getComputedStyle(block).getPropertyValue("display"))) {
    return padding;
  }
  const line = (name: string) => style.getPropertyValue(name) || "auto";
  const probe = block.ownerDocument.createElement("div");
  probe.style.cssText =
    "position: absolute; inset: 0; margin: 0; padding: 0; border: 0; box-sizing: border-box; " +
    "min-width: 0; min-height: 0; max-width: none; max-height: none; visibility: hidden; " +
    `grid-area: ${line("grid-row-start")} / ${line("grid-column-start")} / ` +
    `${line("grid-row-end")} / ${line("grid-column-end")}`;
  block.append(probe);
  try {
    const probed = view.getComputedStyle(probe);
    return {
      width: px(probed.getPropertyValue("width")),
      height: px(probed.getPropertyValue("height")),
    };
  } finally {
    probe.remove();
  }
}

/** True when a computed style makes its element a containing block for absolute descendants. */
function containsAbsolutes(style: CSSStyleDeclaration): boolean {
  const set = (name: string, ...none: string[]) => {
    const value = style.getPropertyValue(name);
    return value !== "" && !none.includes(value);
  };
  const contain = style.getPropertyValue("contain").split(/\s+/);
  const willChange = style.getPropertyValue("will-change").split(/\s*,\s*/);
  return (
    set("position", "static") ||
    isTransformed(style) ||
    set("filter", "none") ||
    set("backdrop-filter", "none") ||
    set("perspective", "none") ||
    set("container-type", "normal") ||
    set("content-visibility", "visible") ||
    ["layout", "paint", "strict", "content"].some((value) => contain.includes(value)) ||
    ["transform", "perspective", "filter", "backdrop-filter"].some((value) =>
      willChange.includes(value),
    )
  );
}

/** The nearest ancestor of `element` that is a containing block for absolute descendants. */
function positionedAncestor(element: Element, view: Window): HTMLElement | null {
  for (let at = element.parentElement; at !== null; at = at.parentElement) {
    if (containsAbsolutes(view.getComputedStyle(at))) return at;
  }
  return null;
}

/**
 * The width a width limit in % of `element` is of, when it is known: its containing block's for
 * an absolute element (`placement`), its parent's content box in flow. A grid item's in flow is
 * its grid area, a fixed element's the viewport: `null`, no limit rather than a wrong one.
 */
function percentBase(
  element: Element,
  style: CSSStyleDeclaration,
  view: Window,
  placement: Placement | null,
): number | null {
  const position = style.getPropertyValue("position");
  if (position === "fixed") return null;
  if (position === "absolute") return placement === null ? null : placement.block.width;
  const parent = element.parentElement;
  if (parent === null) return null;
  const parentStyle = view.getComputedStyle(parent);
  if (/^(inline-)?grid$/.test(parentStyle.getPropertyValue("display"))) return null;
  return (
    parent.clientWidth -
    px(parentStyle.getPropertyValue("padding-left")) -
    px(parentStyle.getPropertyValue("padding-right"))
  );
}

/** A computed gap in pixels: `normal` is none. */
function gapPx(value: string): number {
  return value === "normal" ? 0 : px(value);
}
