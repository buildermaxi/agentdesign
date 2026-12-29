import {
  artboardOf,
  assetHash,
  backgroundAssetReferences,
  childrenIndex,
  type Document,
  exportRenderPage,
  firstNamedFamily,
  fontFamilyKey,
  resolveStyleValue,
  type Node,
  type NodeId,
  type ParentId,
} from "@opendesign/core";
import { over, parseComputedColor, relativeLuminance, type Rgba, sameColor } from "./color.ts";
import { FILTERING, type MeasuredBox, TRANSFORMING } from "./offset-box.ts";
import type { AssetStore } from "./assets.ts";
import type { FontService } from "./fonts.ts";
import { type Bitmap, decodePng } from "./png.ts";
import type { CaptureFailure, Renderer, RenderPage } from "./renderer.ts";

/**
 * `lint` and `render_breakpoints`: Chrome measures an artboard in the hidden render window, then
 * pure rules read the measurement. Only the measurement needs Chrome: every rule is tested on
 * measured data alone.
 */

/** The rules, in the order their findings are listed for one node. */
export const LINT_RULES = [
  "overflow",
  "contrast",
  "invisible-text",
  "outside-artboard",
  "alignment",
  "tap-target",
  "missing-image",
  "missing-font",
] as const;
export type LintRule = (typeof LINT_RULES)[number];

/**
 * How much a finding matters, least first. `error`: the design is broken there. `warning`: probably
 * a mistake. `info`: the rule could not decide.
 */
export const LINT_SEVERITIES = ["info", "warning", "error"] as const;
export type LintSeverity = (typeof LINT_SEVERITIES)[number];

export type LintFinding = {
  rule: LintRule;
  severity: LintSeverity;
  nodeId: NodeId;
  message: string;
  /** The numbers behind the finding; `undecided` (the cause) when the rule could not decide. */
  data: Record<string, unknown>;
};

/**
 * Findings alike but for their node, as `lint` lists them (#129): `nodeIds` every node, in document
 * order, `message` the first one's, saying how many others there are.
 */
export type GroupedFinding = Omit<LintFinding, "nodeId"> & { nodeIds: NodeId[] };

/** Stands for a finding's own node in what `groupFindings` compares: no message or value holds it. */
const OWN_NODE = "\u0000node\u0000";

/**
 * Merges the findings that differ only by their node: the same rule, severity, message and `data`
 * once the node's own ID (`\`id\`` in the message, an equal value in `data`) stands for any node.
 * Groups come in the order of their first finding.
 */
export function groupFindings(findings: readonly LintFinding[]): GroupedFinding[] {
  const groups = new Map<string, GroupedFinding>();
  // Per group, the nodes it lists: the same finding twice on one node (two layers of one image)
  // is that node once.
  const listed = new Map<string, Set<NodeId>>();
  for (const { nodeId, rule, severity, message, data } of findings) {
    const template = message.split(`\`${nodeId}\``).join(OWN_NODE);
    const values = JSON.stringify(data, (_, value: unknown) =>
      value === nodeId ? OWN_NODE : value,
    );
    const key = JSON.stringify([rule, severity, template, values]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { rule, severity, nodeIds: [nodeId], message, data });
      listed.set(key, new Set([nodeId]));
    } else if (!listed.get(key)?.has(nodeId)) {
      group.nodeIds.push(nodeId);
      listed.get(key)?.add(nodeId);
    }
  }
  for (const group of groups.values()) {
    const others = group.nodeIds.length - 1;
    if (others === 0) continue;
    const nodes = others === 1 ? "node" : "nodes";
    group.message = `${group.message} The same on ${others} other ${nodes}: \`nodeIds\`.`;
  }
  return [...groups.values()];
}

/** WCAG 2 AA: the least contrast ratio of normal text. */
export const MIN_CONTRAST = 4.5;
/** WCAG 2 AA: the least contrast ratio of large text. */
export const MIN_CONTRAST_LARGE = 3;
/** Text this size or larger is large (18 pt). */
export const LARGE_TEXT_PX = 24;
/** Bold text this size or larger is large (14 pt). */
export const LARGE_BOLD_TEXT_PX = (14 * 4) / 3;
/** The least `font-weight` that is bold. */
export const BOLD_WEIGHT = 700;
/** The least width and height of a `button` or an `a`. */
export const MIN_TAP_TARGET_PX = 44;
/** Two edges or centers this close or closer are aligned. */
export const ALIGNED_PX = 0.5;
/** Two edges or centers further apart than `ALIGNED_PX`, up to this, nearly miss each other. */
export const NEAR_MISS_PX = 2;
/** Content at least this many pixels larger than its box overflows it (scroll sizes are whole pixels). */
export const OVERFLOW_PX = 1;
/**
 * A Text node's unclipped content taller than its box by less than this part of its font size is
 * its glyphs passing a tight `line-height`, not a line that does not fit.
 */
export const GLYPH_OVERFLOW = 0.5;
/** A box leaves its artboard when it passes an edge by more than this. */
export const OUTSIDE_ARTBOARD_PX = 0.5;
/** Most findings one call returns; `total` counts them all. */
export const MAX_LINT_FINDINGS = 200;

/** The computed styles the rules read: longhands of the supported list, checked by a test. */
export const LINT_PROPERTIES = [
  "display",
  "overflow-x",
  "overflow-y",
  "opacity",
  "visibility",
  "color",
  "background-color",
  "background-image",
  "background-clip",
  "font-size",
  "font-weight",
  "line-height",
  "padding-top",
  "text-overflow",
  "-webkit-line-clamp",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
  "position",
  "transform",
  "translate",
  "rotate",
  "scale",
  "clip-path",
  "filter",
  "backdrop-filter",
  "mix-blend-mode",
  "box-shadow",
  "text-shadow",
  "flex-direction",
  "align-items",
  "align-self",
] as const;

/** A node as Chrome laid it out: its box relative to its artboard, scroll and client sizes, styles. */
export type LintElement = {
  box: MeasuredBox;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  /** Its left and top border widths: where its padding box, which scrolls, starts in `box`. */
  clientLeft: number;
  clientTop: number;
  styles: Record<string, string>;
};

/** A node of the artboard, with what the rules read of the document and of Chrome. */
export type LintNode = {
  id: NodeId;
  /** Its parent in the artboard; `null` for the artboard. */
  parent: NodeId | null;
  type: Node["type"];
  tag: string;
  /** A Text node's text, else `null`. */
  text: string | null;
  /** An Image's `src`, else `null`. */
  src: string | null;
  /** The `url(asset://…)` of its `background-image` style, as the document holds them. */
  backgrounds: string[];
  /**
   * The families its own `font-family` style means, then those of its parts of text (`fontsOf`):
   * none when it sets none, or only generic families.
   */
  fonts: string[];
  /**
   * Whether a part of its text (a range) sets its own `color`, `text-shadow` or stroke: those
   * glyphs may show whatever the node's own color.
   */
  partsPainted: boolean;
  /**
   * Whether its own `margin-top` or `margin-bottom` is `auto`: in a flex row, that margin places
   * it, not its `align-self`. Read in the document: Chrome computes it in px.
   */
  autoMargin: boolean;
  /** `null` when it has no layout box: it or an ancestor is hidden. */
  element: LintElement | null;
};

export type LintInput = {
  /** Every node of the artboard, in document order (depth first): the artboard first. */
  nodes: readonly LintNode[];
  /** The nodes whose findings are reported: the asked node and everything inside it. */
  scope: ReadonlySet<NodeId>;
  /** Whether the image library holds the image of SHA-256 `hash`, as `heldAssets` found it. */
  hasAsset: (hash: string) => boolean;
  /** False when who asks can add no image: a finding then sends to no tool for it. */
  addsImages?: boolean;
  /**
   * The families, by `fontFamilyKey`, that are neither installed nor cached, as `missingFonts`
   * found them. Absent: no font is checked.
   */
  missingFonts?: ReadonlySet<string>;
  /**
   * What Chrome painted, from `paintArtboard`, for `contrast`: `null` (or absent) when the
   * artboard could not be captured, and contrast cannot decide.
   */
  paint?: ContrastPaint | null;
};

/** What every rule reads: the nodes by ID, their children, and their ancestors. */
type Context = LintInput & {
  byId: Map<NodeId, LintNode>;
  children: Map<NodeId, LintNode[]>;
  /** The artboard's width and height. */
  board: { width: number; height: number };
};

const round = (value: number) => Math.round(value * 100) / 100;
const style = (node: LintNode, property: string) => node.element?.styles[property] ?? "";
const px = (value: string) => Number.parseFloat(value);
const hasArea = (element: LintElement) => element.box.width > 0 && element.box.height > 0;
const visible = (node: LintNode) => style(node, "visibility") === "visible";
const clips = (value: string) => value !== "visible" && value !== "";
/** Faded to nothing, by `opacity` or by `filter: opacity(0)`. */
const fadedOut = (node: LintNode) =>
  px(style(node, "opacity")) === 0 || /(?:^|\s)opacity\(0(?:\.0*)?%?\)/.test(style(node, "filter"));

/** Its background is painted only through its text: `text` in any of its layers' `background-clip`. */
const clipsToText = (node: LintNode) =>
  style(node, "background-clip")
    .split(",")
    .some((layer) => layer.trim() === "text");

/** Whether `property` of a node is set to anything but `none`. */
const isSet = (node: LintNode, property: string) => !["none", ""].includes(style(node, property));

/** Whether a stroke paints the outline of its glyphs. */
const strokes = (node: LintNode) =>
  px(style(node, "-webkit-text-stroke-width")) > 0 &&
  (colorOf(node, "-webkit-text-stroke-color")?.a ?? 1) > 0;

/** Where `element` clips what it holds: its padding box, inside its borders. */
function clipBoxOf(element: LintElement): MeasuredBox {
  if (element.clientWidth === 0 && element.clientHeight === 0) return element.box;
  return {
    x: element.box.x + element.clientLeft,
    y: element.box.y + element.clientTop,
    width: element.clientWidth,
    height: element.clientHeight,
  };
}

/** The ancestors of `node`, nearest first, up to the artboard. */
function ancestors(context: Context, node: LintNode): LintNode[] {
  const chain: LintNode[] = [];
  let parent = node.parent === null ? undefined : context.byId.get(node.parent);
  while (parent !== undefined) {
    chain.push(parent);
    parent = parent.parent === null ? undefined : context.byId.get(parent.parent);
  }
  return chain;
}

/** Everything inside `node`, depth first. */
function descendants(context: Context, node: LintNode): LintNode[] {
  const found: LintNode[] = [];
  const stack = [...(context.children.get(node.id) ?? [])];
  for (let each = stack.pop(); each !== undefined; each = stack.pop()) {
    found.push(each);
    stack.push(...(context.children.get(each.id) ?? []));
  }
  return found;
}

/**
 * The ancestors whose `overflow` can clip `node`, nearest first: those of its chain of containing
 * blocks. An absolutely positioned node skips the static ancestors up to its containing block (the
 * nearest positioned or transformed one), and a fixed one every ancestor up to a transformed one;
 * an ancestor with no box (`display: contents`) clips nothing.
 */
function clippingAncestors(context: Context, node: LintNode): LintNode[] {
  const found: LintNode[] = [];
  let position = style(node, "position");
  for (const each of ancestors(context, node)) {
    if (each.element === null) continue;
    const transformed = [...TRANSFORMING, ...FILTERING].some((property) => isSet(each, property));
    const positioned = transformed || !["static", ""].includes(style(each, "position"));
    if (position === "fixed" ? !transformed : position === "absolute" && !positioned) continue;
    found.push(each);
    position = style(each, "position");
  }
  return found;
}

function finding(
  rule: LintRule,
  severity: LintSeverity,
  nodeId: NodeId,
  message: string,
  data: Record<string, unknown>,
): LintFinding {
  return { rule, severity, nodeId, message, data };
}

/** How far a node's content reaches, on each axis, in the artboard: its padding box plus its scroll size. */
function reachOf(element: LintElement): { x: number; y: number } {
  return {
    x: element.box.x + element.clientLeft + element.scrollWidth,
    y: element.box.y + element.clientTop + element.scrollHeight,
  };
}

const AXES = ["x", "y"] as const;

/**
 * Whether the ellipsis of `-webkit-line-clamp` shows: Chrome applies it to a vertical `-webkit-box`
 * alone, whose `display` then computes to `flow-root`, and draws it at the end of the last line
 * kept. A box shorter than those lines (a fixed height, a flex item shrunk) cuts above it. A
 * `normal` line is taken to be as tall as its font size, its least in common fonts.
 */
function clamped(node: LintNode, element: LintElement): boolean {
  if (!isSet(node, "-webkit-line-clamp") || style(node, "display") !== "flow-root") return false;
  const lineHeight = px(style(node, "line-height"));
  const line = Number.isNaN(lineHeight) ? px(style(node, "font-size")) : lineHeight;
  const room = element.clientHeight - px(style(node, "padding-top"));
  // Client sizes are whole pixels.
  return room > px(style(node, "-webkit-line-clamp")) * line - 1;
}

/**
 * `overflow`: content larger than its box (`scrollWidth > clientWidth`, or the height). Each
 * direction is reported on the deepest node it starts from: a node whose overflow goes no further
 * than what a node inside it spills (its unclipped overflow, which Chrome counts in the scroll size
 * of its containing block) is not reported again. `clippedBy` names the node that cuts the content
 * (itself, or an ancestor of its containing-block chain whose `overflow` is not `visible`), and
 * makes it an `error`, or a `warning` when its own ellipsis (`text-overflow`, or
 * `-webkit-line-clamp` for the lines below) shows the only cut. Clipped content that
 * holds no text past the clip is a crop (a decoration, a picture) and is not reported; nor is a
 * Text node's unclipped vertical overflow under `GLYPH_OVERFLOW` of its font size, its glyphs
 * passing a tight `line-height`. The artboard is not reported: what passes its edges is
 * `outside-artboard`'s, which names the node.
 */
function overflowRule(context: Context): LintFinding[] {
  const clippers = new Map<NodeId, LintNode[]>();
  // How far what spills out of the nodes each node contains reaches, on each axis.
  const spilled = new Map<NodeId, { x: number; y: number }>();
  for (const node of context.nodes) {
    const element = node.element;
    if (element === null) continue;
    const chain = clippingAncestors(context, node);
    clippers.set(node.id, chain);
    const container = chain[0];
    if (container === undefined) continue;
    const reach = reachOf(element);
    const spill = spilled.get(container.id) ?? { x: -Infinity, y: -Infinity };
    if (
      element.scrollWidth - element.clientWidth >= OVERFLOW_PX &&
      !clips(style(node, "overflow-x"))
    ) {
      spill.x = Math.max(spill.x, reach.x);
    }
    if (
      element.scrollHeight - element.clientHeight >= OVERFLOW_PX &&
      !clips(style(node, "overflow-y"))
    ) {
      spill.y = Math.max(spill.y, reach.y);
    }
    spilled.set(container.id, spill);
  }
  /**
   * Whether `clipper`'s box cuts, on `axis`, the box of a Text inside `within` that it clips (one
   * whose chain of containing blocks holds it: a positioned one may escape it).
   */
  const cutsTextBox = (within: LintNode, clipper: LintNode, axis: "x" | "y") => {
    const clip = clipBoxOf(clipper.element as LintElement);
    return descendants(context, within).some((each) => {
      if (each.type !== "Text" || each.element === null || !hasArea(each.element)) return false;
      if (!(clippers.get(each.id) ?? []).includes(clipper)) return false;
      const box = each.element.box;
      return axis === "x"
        ? box.x < clip.x - 0.5 || box.x + box.width > clip.x + clip.width + 0.5
        : box.y < clip.y - 0.5 || box.y + box.height > clip.y + clip.height + 0.5;
    });
  };
  const findings: LintFinding[] = [];
  for (const node of context.nodes) {
    const element = node.element;
    if (!context.scope.has(node.id) || element === null || node.parent === null) continue;
    const reach = reachOf(element);
    const spill = spilled.get(node.id) ?? { x: -Infinity, y: -Infinity };
    // An overflow is its own when it reaches further than anything inside it spills, or when it
    // clips text boxes: what it hides is not only what spills out of a node inside it.
    const ownOverflow = (amount: number, axis: "x" | "y") => {
      if (amount < OVERFLOW_PX) return 0;
      if (spill[axis] < reach[axis] - OVERFLOW_PX) return amount;
      const overflow = axis === "x" ? "overflow-x" : "overflow-y";
      return clips(style(node, overflow)) && cutsTextBox(node, node, axis) ? amount : 0;
    };
    const x = ownOverflow(element.scrollWidth - element.clientWidth, "x");
    let y = ownOverflow(element.scrollHeight - element.clientHeight, "y");
    const glyphs = GLYPH_OVERFLOW * px(style(node, "font-size"));
    if (node.type === "Text" && !clips(style(node, "overflow-y")) && y < glyphs) y = 0;
    if (x === 0 && y === 0) continue;
    const amounts = { x, y };
    /** Whether `each`, itself or an ancestor that clips it, cuts the content on `axis`. */
    const cuts = (each: LintNode, axis: "x" | "y") => {
      const box = clipBoxOf(each.element as LintElement);
      const overflow = axis === "x" ? "overflow-x" : "overflow-y";
      if (amounts[axis] === 0 || !clips(style(each, overflow))) return false;
      if (each === node) return true;
      return axis === "x" ? reach.x > box.x + box.width : reach.y > box.y + box.height;
    };
    const chain = [node, ...(clippers.get(node.id) ?? [])];
    const clipper = chain.find((each) => AXES.some((axis) => cuts(each, axis)));
    if (clipper !== undefined && node.type !== "Text") {
      const cutsText =
        (x > 0 && cutsTextBox(node, clipper, "x")) || (y > 0 && cutsTextBox(node, clipper, "y"));
      if (!cutsText) continue;
    }
    // An ellipsis shows a cut of a Text's own line, sideways, and the one of a line clamp the lines
    // it cuts below: not blocks a frame cuts.
    const shownAside =
      node.type === "Text" &&
      x > 0 &&
      clips(style(node, "overflow-x")) &&
      style(node, "text-overflow") === "ellipsis";
    const shownBelow =
      node.type === "Text" && y > 0 && clips(style(node, "overflow-y")) && clamped(node, element);
    const unshown =
      (!shownAside && chain.some((each) => cuts(each, "x"))) ||
      (!shownBelow && chain.some((each) => cuts(each, "y")));
    const ellipsis = shownAside || shownBelow;
    const parts: string[] = [];
    if (x > 0) parts.push(`${x} px wider`);
    if (y > 0) parts.push(`${y} px taller`);
    const cut =
      clipper === undefined
        ? "it spills out"
        : clipper === node
          ? "it is cut"
          : `it is cut by \`${clipper.id}\``;
    findings.push(
      finding(
        "overflow",
        unshown ? "error" : "warning",
        node.id,
        `The content of \`${node.id}\` is ${parts.join(" and ")} than its box: ${cut}` +
          (ellipsis ? ", with an ellipsis." : "."),
        {
          overflowX: x,
          overflowY: y,
          clippedBy: clipper?.id ?? null,
          ...(ellipsis ? { ellipsis: true } : {}),
        },
      ),
    );
  }
  return findings;
}

/** The color of a style, or the reason the rule cannot read it. */
function colorOf(node: LintNode, property: string): Rgba | undefined {
  return parseComputedColor(style(node, property));
}

/** What Chrome painted of the artboard, from `paintArtboard`: with no text, and with it. */
export type ContrastPaint = {
  /** Every Text node's text taken away: what is behind it. */
  background: Bitmap;
  /** The same, each Text node of the scope a box filled with its text's color, as its glyphs show. */
  text: Bitmap;
};

/** Of the pixels sampled, the share left out at each end as edges: what the ratio range is read from. */
export const CONTRAST_EDGE_SHARE = 0.05;

/** Why `contrast` cannot decide, as its findings' `data.undecided` says. */
export type UndecidedCause =
  | "varied-background"
  | "background-clip-text"
  | "background-image"
  | "text-stroke"
  | "color-format"
  | "filter"
  | "transform"
  | "inset-shadow"
  | "overlap"
  | "outside-capture"
  | "not-captured";

type Sample = {
  lowest: number;
  highest: number;
  median: number;
  /** The most common text and background pixels, `#rrggbb`. */
  color: string;
  background: string;
};

const hex24 = (value: number) => `#${value.toString(16).padStart(6, "0")}`;

/**
 * The contrast ratios of the pixels of `element`'s padding box (its border box when it has none,
 * inline, or when a transform scales it: then only that box is where Chrome draws it), the text's
 * against the background's, from both renders. In an inline box, pixels both renders paint alike
 * are not the text's (the gaps between its lines) unless all are; in a block, they are text that
 * cannot be told from what is behind it, a ratio of 1. `undefined` when the box is outside the
 * capture. Pixels are counted by pair of colors, so the work does not grow with the area beyond
 * the one pass over it.
 */
function sampleContrast(
  paint: ContrastPaint,
  element: LintElement,
  transformed: boolean,
): Sample | undefined {
  const { background, text } = paint;
  const inline = element.clientWidth === 0 || element.clientHeight === 0;
  const area = inline || transformed ? element.box : clipBoxOf(element);
  const { x: left, y: top, width, height } = area;
  // The pixels the box covers whole; the ones it touches when it covers none whole.
  let [x0, x1, y0, y1] = [
    Math.ceil(left),
    Math.floor(left + width),
    Math.ceil(top),
    Math.floor(top + height),
  ];
  if (x1 <= x0) [x0, x1] = [Math.floor(left), Math.ceil(left + width)];
  if (y1 <= y0) [y0, y1] = [Math.floor(top), Math.ceil(top + height)];
  [x0, x1] = [Math.max(x0, 0), Math.min(x1, background.width)];
  [y0, y1] = [Math.max(y0, 0), Math.min(y1, background.height)];
  if (x1 <= x0 || y1 <= y0) return undefined;
  /** Pixels by pair of colors: the text's × 2^24 + the background's. */
  const pairs = new Map<number, number>();
  let same = -1;
  const b = background.data;
  const t = text.data;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const at = (y * background.width + x) * 4;
      const behind =
        ((b[at] as number) << 16) | ((b[at + 1] as number) << 8) | (b[at + 2] as number);
      const shown =
        ((t[at] as number) << 16) | ((t[at + 1] as number) << 8) | (t[at + 2] as number);
      if (behind === shown && inline) {
        same = behind;
        continue;
      }
      const key = shown * 0x1_00_00_00 + behind;
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
    }
  }
  if (pairs.size === 0) {
    return { lowest: 1, highest: 1, median: 1, color: hex24(same), background: hex24(same) };
  }
  let total = 0;
  let common = { key: 0, count: 0 };
  const ratios = [...pairs].map(([key, count]) => {
    total += count;
    if (count > common.count) common = { key, count };
    const one = pixelLuminance(Math.floor(key / 0x1_00_00_00));
    const other = pixelLuminance(key % 0x1_00_00_00);
    return { ratio: (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05), count };
  });
  ratios.sort((p, q) => p.ratio - q.ratio);
  /** The ratio of the pixel at `share` of them, from the lowest. */
  const at = (share: number) => {
    const index = Math.floor(share * (total - 1));
    let seen = 0;
    for (const { ratio, count } of ratios) {
      seen += count;
      if (seen > index) return ratio;
    }
    return (ratios.at(-1) as { ratio: number }).ratio;
  };
  return {
    lowest: at(CONTRAST_EDGE_SHARE),
    highest: at(1 - CONTRAST_EDGE_SHARE),
    median: at(0.5),
    color: hex24(Math.floor(common.key / 0x1_00_00_00)),
    background: hex24(common.key % 0x1_00_00_00),
  };
}

/** The relative luminance of a 24-bit `0xrrggbb` pixel. */
function pixelLuminance(rgb: number): number {
  const channel = (shift: number) => ((rgb >> shift) & 0xff) / 255;
  return relativeLuminance({ r: channel(16), g: channel(8), b: channel(0), a: 1 });
}

/** A filter that moves pixels (a blur, a shadow): glyphs and a filled box spread apart. */
const SPATIAL_FILTER = /\b(?:blur|drop-shadow)\(/;

/** Whether a computed `transform` only scales and moves: its matrix has no rotation or skew. */
function scalesOnly(transform: string): boolean {
  const matrix = /^matrix\(([^)]*)\)$/.exec(transform);
  if (matrix === null) return false;
  const [, b, c] = (matrix[1] as string).split(",").map(Number);
  return Math.abs(b ?? 1) < 1e-6 && Math.abs(c ?? 1) < 1e-6;
}

/** The properties that move, turn or scale a box once it is laid out. */
const TRANSFORMS = ["transform", "translate", "rotate", "scale"] as const;

/** The transform of a node that turns or skews it, if any: not one that only moves or scales. */
function turning(node: LintNode): (typeof TRANSFORMS)[number] | undefined {
  if (isSet(node, "transform") && !scalesOnly(style(node, "transform"))) return "transform";
  if (!isSet(node, "rotate")) return undefined;
  const angle = /^(-?[\d.]+(?:e[+-]?\d+)?)deg$/.exec(style(node, "rotate"));
  const straight = angle !== null && Math.abs(Math.sin((Number(angle[1]) * Math.PI) / 180)) < 1e-6;
  return straight ? undefined : "rotate";
}

/** Two boxes share an area wider and taller than half a pixel. */
function overlaps(a: MeasuredBox, b: MeasuredBox): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0.5 && height > 0.5;
}

/** A node Chrome paints in the layer of positioned ones, over the flow: positioned, or a stacking context. */
function layered(node: LintNode): boolean {
  return (
    !["static", ""].includes(style(node, "position")) ||
    TRANSFORMS.some((property) => isSet(node, property)) ||
    isSet(node, "clip-path") ||
    isSet(node, "filter") ||
    px(style(node, "opacity")) < 1
  );
}

/**
 * Whether `later`, after a Text in the document, may paint over it: unless it is one of the Text's
 * ancestors (`chain`, the Text first), or the Text's side of their common ancestor is layered and
 * `later`'s side is not (the flow paints under positioned nodes).
 */
function paintsAbove(context: Context, later: LintNode, chain: readonly LintNode[]): boolean {
  const index = new Map(chain.map((each, at) => [each.id, at]));
  if (index.has(later.id)) return false;
  const side = [later];
  for (const each of ancestors(context, later)) {
    const common = index.get(each.id);
    if (common !== undefined) return side.some(layered) || !chain.slice(0, common).some(layered);
    side.push(each);
  }
  return true;
}

/** Whether a node paints where it is: a background, an image, an icon, a Text's filled box. */
function paints(context: Context, node: LintNode): boolean {
  if (node.element === null || !visible(node) || !hasArea(node.element)) return false;
  if (node.type === "Image" || node.type === "Svg") return true;
  if (node.type === "Text" && context.scope.has(node.id)) return true;
  if (style(node, "background-image") !== "none") return true;
  return (colorOf(node, "background-color")?.a ?? 1) > 0;
}

/**
 * `contrast`: the WCAG AA contrast of each Text node against what Chrome painted behind it. The
 * artboard is captured twice: once with every text taken away, once with each Text node a box filled
 * as its glyphs show; each pixel of the box gives a ratio, so whatever Chrome paints (backgrounds,
 * opacity, overlays in any stacking order, filters, blend modes, backdrop filters) is counted. The
 * ratios between the edges (`CONTRAST_EDGE_SHARE` left out at each end) decide: all over the
 * threshold passes, all under it fails; across it, over a gradient or an image say, the rule
 * cannot decide (a finding of severity `info`). Nor can it for `background-clip: text`, a stroke of
 * another color, a color it cannot read, translucent text over its own background image, an artboard too large to capture,
 * or a box outside the capture.
 */
function contrastRule(context: Context): LintFinding[] {
  const findings: LintFinding[] = [];
  const order = new Map(context.nodes.map((node, index) => [node.id, index]));
  for (const node of context.nodes) {
    const element = node.element;
    if (!context.scope.has(node.id) || element === null || node.type !== "Text") continue;
    if ((node.text ?? "").trim() === "" || !visible(node) || !hasArea(element)) continue;
    const undecided = (cause: UndecidedCause, on: NodeId, message: string, extra = {}) =>
      finding("contrast", "info", node.id, `The contrast of \`${node.id}\` ${message}`, {
        undecided: cause,
        on,
        ...extra,
      });
    const chain = [node, ...ancestors(context, node)].filter((each) => each.element !== null);
    // Faded to nothing, it shows nothing: there is no contrast to judge (`invisible-text`).
    if (chain.some(fadedOut)) continue;
    const color = colorOf(node, "color");
    // Its glyphs show its own background, or a transparent text an ancestor's.
    const clipping = chain.find((each) => clipsToText(each) && (each === node || color?.a === 0));
    if (clipping !== undefined) {
      findings.push(
        undecided(
          "background-clip-text",
          clipping.id,
          clipping === node
            ? "cannot be measured: its text is painted by its background."
            : `cannot be measured: its text is painted by \`${clipping.id}\`'s background.`,
        ),
      );
      continue;
    }
    if (color === undefined) {
      const value = style(node, "color");
      findings.push(
        undecided(
          "color-format",
          node.id,
          `cannot be measured: Chrome's color \`${value}\` cannot be read.`,
          { value },
        ),
      );
      continue;
    }
    // The outline of its glyphs is of another color: which one is read against the background is
    // for the eye.
    const stroke = style(node, "-webkit-text-stroke-color");
    const strokeColor = colorOf(node, "-webkit-text-stroke-color");
    if (strokes(node) && (strokeColor === undefined || !sameColor(strokeColor, color))) {
      findings.push(
        undecided(
          "text-stroke",
          node.id,
          `cannot be measured: its \`-webkit-text-stroke\` draws its glyphs in another color.`,
          { value: stroke },
        ),
      );
      continue;
    }
    // Nothing is shown: there is no contrast to judge (`invisible-text` reports it).
    if (color.a === 0) continue;
    // What the filled box cannot stand for: glyphs spread by a filter, turned by a transform, or
    // painted over a shadow or a node that lies over the box.
    const spread = chain.find((each) => SPATIAL_FILTER.test(style(each, "filter")));
    if (spread !== undefined) {
      const value = style(spread, "filter");
      findings.push(
        undecided(
          "filter",
          spread.id,
          `cannot be measured: \`${spread.id}\`'s \`filter: ${value}\` spreads its glyphs.`,
          { value },
        ),
      );
      continue;
    }
    const transformed = chain.some((each) => TRANSFORMS.some((property) => isSet(each, property)));
    const turned = chain.find((each) => turning(each) !== undefined);
    if (turned !== undefined) {
      const property = turning(turned) ?? "transform";
      const value = style(turned, property);
      findings.push(
        undecided(
          "transform",
          turned.id,
          `cannot be measured: \`${turned.id}\`'s \`${property}\` turns it.`,
          { value },
        ),
      );
      continue;
    }
    if (/\binset\b/.test(style(node, "box-shadow"))) {
      findings.push(
        undecided(
          "inset-shadow",
          node.id,
          "cannot be measured: its inset shadow lies between its background and its glyphs.",
        ),
      );
      continue;
    }
    const at = order.get(node.id) ?? 0;
    const lying = context.nodes.find(
      (each) =>
        (order.get(each.id) ?? 0) > at &&
        paints(context, each) &&
        overlaps((each.element as LintElement).box, element.box) &&
        paintsAbove(context, each, chain),
    );
    if (lying !== undefined) {
      findings.push(
        undecided(
          "overlap",
          lying.id,
          `cannot be measured: \`${lying.id}\`, after it in the document, lies over its box ` +
            "and may be painted between its background and its glyphs.",
        ),
      );
      continue;
    }
    if (color.a < 1 && style(node, "background-image") !== "none") {
      findings.push(
        undecided(
          "background-image",
          node.id,
          "cannot be measured: its translucent text sits over its own gradient or image.",
        ),
      );
      continue;
    }
    if (context.paint === undefined || context.paint === null) {
      findings.push(
        undecided(
          "not-captured",
          node.id,
          "cannot be measured: the artboard could not be captured (too large).",
        ),
      );
      continue;
    }
    const sample = sampleContrast(context.paint, element, transformed);
    if (sample === undefined) {
      findings.push(
        undecided(
          "outside-capture",
          node.id,
          "cannot be measured: its box lies outside the artboard, where nothing was captured.",
        ),
      );
      continue;
    }
    const size = px(style(node, "font-size"));
    const weight = px(style(node, "font-weight"));
    const large = size >= LARGE_TEXT_PX || (size >= LARGE_BOLD_TEXT_PX && weight >= BOLD_WEIGHT);
    const minimum = large ? MIN_CONTRAST_LARGE : MIN_CONTRAST;
    const range =
      sample.highest - sample.lowest > 0.05
        ? { lowest: round(sample.lowest), highest: round(sample.highest) }
        : {};
    if (sample.lowest >= minimum) continue;
    if (sample.highest >= minimum) {
      findings.push(
        undecided(
          "varied-background",
          node.id,
          `cannot be decided: it ranges from ${round(sample.lowest)}:1 to ` +
            `${round(sample.highest)}:1 over what is behind it (a gradient, an image), across ` +
            `the ${minimum}:1 WCAG AA asks for.`,
          { ...range, minimum },
        ),
      );
      continue;
    }
    findings.push(
      finding(
        "contrast",
        "error",
        node.id,
        `The text of \`${node.id}\` has a contrast of ${round(sample.median)}:1 against its ` +
          `background, under the ${minimum}:1 WCAG AA asks for ${large ? "large" : "normal"} text.`,
        {
          ratio: round(sample.median),
          minimum,
          color: sample.color,
          background: sample.background,
          fontSize: size,
          fontWeight: weight,
          large,
          ...range,
        },
      ),
    );
  }
  return findings;
}

/** A computed color in a `text-shadow`: `rgb()`, `rgba()`, `oklch()`… or `transparent`. */
const SHADOW_COLOR = /\b(?:transparent|[a-z-]+\([^()]*\))/g;

/** Whether a computed `text-shadow` paints: a color in it that is not transparent, or unread. */
function shadowPaints(value: string): boolean {
  if (value === "none" || value === "") return false;
  const colors = value.match(SHADOW_COLOR) ?? [];
  return colors.length === 0 || colors.some((each) => (parseComputedColor(each)?.a ?? 1) > 0);
}

/**
 * `invisible-text`: a Text node with text, rendered and visible (of any size: glyphs spill out of a
 * box of no height), whose glyphs paint nothing: of a
 * transparent color with nothing else painting them (a background clipped to the text, on it or an
 * ancestor, a shadow, a stroke, a part of its text of its own color), or faded to nothing by `opacity` or
 * `filter: opacity(0)`, on it or an ancestor. Text no one can see is almost always a mistake.
 */
function invisibleTextRule(context: Context): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const node of context.nodes) {
    const element = node.element;
    if (!context.scope.has(node.id) || element === null || node.type !== "Text") continue;
    if ((node.text ?? "").trim() === "" || !visible(node)) continue;
    const chain = [node, ...ancestors(context, node)].filter((each) => each.element !== null);
    const faded = chain.find(fadedOut);
    if (faded !== undefined) {
      findings.push(
        finding(
          "invisible-text",
          "warning",
          node.id,
          faded === node
            ? `The text of \`${node.id}\` shows nothing: it is faded to nothing.`
            : `The text of \`${node.id}\` shows nothing: \`${faded.id}\` is faded to nothing.`,
          { cause: "faded", on: faded.id },
        ),
      );
      continue;
    }
    if (colorOf(node, "color")?.a !== 0 || node.partsPainted) continue;
    if (chain.some(clipsToText)) continue;
    if (shadowPaints(style(node, "text-shadow")) || strokes(node)) continue;
    findings.push(
      finding(
        "invisible-text",
        "warning",
        node.id,
        `The text of \`${node.id}\` shows nothing: its color is transparent and nothing else ` +
          "paints its glyphs.",
        { cause: "transparent", on: node.id },
      ),
    );
  }
  return findings;
}

/**
 * `outside-artboard`: a node whose box passes an edge of its artboard. Only the outermost such
 * node is reported, and a direction in which an ancestor inside the artboard clips it does not
 * count: that ancestor's `overflow` is what shows. An ancestor clips it only along its chain of
 * containing blocks: an absolutely positioned node escapes a static ancestor's `overflow`.
 */
function outsideRule(context: Context): LintFinding[] {
  const findings: LintFinding[] = [];
  const reported = new Set<NodeId>();
  const { width, height } = context.board;
  for (const node of context.nodes) {
    const element = node.element;
    if (!context.scope.has(node.id) || node.parent === null || element === null) continue;
    if (!hasArea(element) || !visible(node)) continue;
    const up = ancestors(context, node);
    if (up.some((each) => reported.has(each.id))) continue;
    const inside = clippingAncestors(context, node).filter((each) => each.parent !== null);
    const clippedX = inside.some((each) => clips(style(each, "overflow-x")));
    const clippedY = inside.some((each) => clips(style(each, "overflow-y")));
    const { x, y } = element.box;
    const beyond: Record<string, number> = {};
    if (!clippedX && -x > OUTSIDE_ARTBOARD_PX) beyond.left = round(-x);
    if (!clippedX && x + element.box.width - width > OUTSIDE_ARTBOARD_PX) {
      beyond.right = round(x + element.box.width - width);
    }
    if (!clippedY && -y > OUTSIDE_ARTBOARD_PX) beyond.top = round(-y);
    if (!clippedY && y + element.box.height - height > OUTSIDE_ARTBOARD_PX) {
      beyond.bottom = round(y + element.box.height - height);
    }
    const edges = Object.entries(beyond);
    if (edges.length === 0) continue;
    reported.add(node.id);
    findings.push(
      finding(
        "outside-artboard",
        "warning",
        node.id,
        `\`${node.id}\` leaves its artboard: ` +
          `${edges.map(([edge, amount]) => `${amount} px past the ${edge} edge`).join(", ")}.`,
        beyond,
      ),
    );
  }
  return findings;
}

const EDGES = {
  horizontal: [
    ["left", (b: MeasuredBox) => b.x],
    ["center", (b: MeasuredBox) => b.x + b.width / 2],
    ["right", (b: MeasuredBox) => b.x + b.width],
  ],
  vertical: [
    ["top", (b: MeasuredBox) => b.y],
    ["middle", (b: MeasuredBox) => b.y + b.height / 2],
    ["bottom", (b: MeasuredBox) => b.y + b.height],
  ],
} as const;

/**
 * The baseline that `child`, laid out by `container`, shares with its siblings (#207): `baseline`
 * or `last baseline`, as Chrome computes its `align-self` or, when that is `auto`, the container's
 * `align-items`. `null` when the container is not a flex row, or `child` is out of its flow or
 * placed by an `auto` margin.
 */
function sharedBaseline(container: LintNode, child: LintNode): string | null {
  const row =
    ["flex", "inline-flex"].includes(style(container, "display")) &&
    style(container, "flex-direction").startsWith("row");
  if (!row || style(child, "position") === "absolute" || child.autoMargin) return null;
  const own = style(child, "align-self");
  const value = own === "auto" ? style(container, "align-items") : own;
  return value === "baseline" || value === "last baseline" ? value : null;
}

/**
 * `alignment`: two siblings whose left edges, centers or right edges (or top edges, middles or
 * bottom edges) miss each other by more than `ALIGNED_PX` and at most `NEAR_MISS_PX`. Siblings
 * already aligned on one of the three in a direction are aligned in that direction. Each node is
 * reported once per direction at most, against the earlier sibling it misses by least. Inline boxes
 * (runs of text) are left out: they follow the line, not a layout. Two siblings on one baseline
 * (`sharedBaseline`) are aligned vertically, whatever the edges of their boxes.
 */
function alignmentRule(context: Context): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const node of context.nodes) {
    const siblings = (context.children.get(node.id) ?? []).filter(
      (child) =>
        context.scope.has(child.id) &&
        child.element !== null &&
        hasArea(child.element) &&
        visible(child) &&
        style(child, "display") !== "inline",
    );
    const baselines = siblings.map((each) => sharedBaseline(node, each));
    for (const [j, second] of siblings.entries()) {
      const b = (second.element as LintElement).box;
      for (const [direction, edges] of Object.entries(EDGES)) {
        let nearest: { other: LintNode; edge: string; offset: number } | undefined;
        for (const [i, first] of siblings.slice(0, j).entries()) {
          const onBaseline = baselines[j] !== null && baselines[i] === baselines[j];
          if (direction === "vertical" && onBaseline) continue;
          const a = (first.element as LintElement).box;
          const gaps = edges.map(([edge, at]) => ({ edge, offset: Math.abs(at(a) - at(b)) }));
          if (gaps.some(({ offset }) => offset <= ALIGNED_PX)) continue;
          for (const { edge, offset } of gaps) {
            if (offset > NEAR_MISS_PX || (nearest !== undefined && offset >= nearest.offset)) {
              continue;
            }
            nearest = { other: first, edge, offset };
          }
        }
        if (nearest === undefined) continue;
        const { other, edge, offset } = nearest;
        findings.push(
          finding(
            "alignment",
            "warning",
            second.id,
            `The ${edge} of \`${second.id}\` misses that of its sibling \`${other.id}\` ` +
              `by ${round(offset)} px.`,
            { other: other.id, direction, edge, offset: round(offset) },
          ),
        );
      }
    }
  }
  return findings;
}

/** Tags that are tap targets. */
const TARGETS = new Set(["button", "a"]);

/**
 * `tap-target`: a `button` or an `a` narrower or shorter than `MIN_TAP_TARGET_PX`. An inline one
 * next to text is part of a sentence, which WCAG exempts: a sibling Text that is inline, rendered,
 * visible (not faded to nothing, not of a transparent color with no stroke), not empty, and not a target itself.
 */
function tapTargetRule(context: Context): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const node of context.nodes) {
    const element = node.element;
    if (!context.scope.has(node.id) || element === null || !visible(node)) continue;
    if (!TARGETS.has(node.tag)) continue;
    if (style(node, "display") === "inline" && node.parent !== null) {
      const siblings = context.children.get(node.parent) ?? [];
      const sentence = siblings.some(
        (each) =>
          each !== node &&
          each.type === "Text" &&
          !TARGETS.has(each.tag) &&
          (each.text ?? "").trim() !== "" &&
          each.element !== null &&
          hasArea(each.element) &&
          visible(each) &&
          !fadedOut(each) &&
          ((colorOf(each, "color")?.a ?? 1) > 0 || strokes(each)) &&
          style(each, "display") === "inline",
      );
      if (sentence) continue;
    }
    const { width, height } = element.box;
    if (width >= MIN_TAP_TARGET_PX && height >= MIN_TAP_TARGET_PX) continue;
    findings.push(
      finding(
        "tap-target",
        "warning",
        node.id,
        `The \`${node.tag}\` \`${node.id}\` is ${round(width)}×${round(height)} px: a tap target ` +
          `needs at least ${MIN_TAP_TARGET_PX}×${MIN_TAP_TARGET_PX}.`,
        { width: round(width), height: round(height), minimum: MIN_TAP_TARGET_PX },
      ),
    );
  }
  return findings;
}

/**
 * `missing-image`: an Image, or a `background-image`, whose asset the library does not hold,
 * rendered or not.
 */
function missingImageRule(context: Context): LintFinding[] {
  const findings: LintFinding[] = [];
  const addAgain =
    context.addsImages === false ? ": it shows as missing." : ": add it again with add_image.";
  const held = (src: string) => {
    const hash = assetHash(src);
    return hash !== undefined && context.hasAsset(hash);
  };
  for (const node of context.nodes) {
    if (!context.scope.has(node.id)) continue;
    if (node.type === "Image" && !held(node.src ?? "")) {
      findings.push(
        finding(
          "missing-image",
          "error",
          node.id,
          `The image of \`${node.id}\` is not in the library${addAgain}`,
          { src: node.src ?? "" },
        ),
      );
    }
    for (const src of node.backgrounds) {
      if (held(src)) continue;
      findings.push(
        finding(
          "missing-image",
          "error",
          node.id,
          `The background image \`${src}\` of \`${node.id}\` is not in the library${addAgain}`,
          { src, property: "background-image" },
        ),
      );
    }
  }
  return findings;
}

/**
 * `missing-font`: a node whose own `font-family` means a family that is neither installed nor
 * cached, rendered or not. Reported where the family is set, not on each node that inherits it.
 */
function missingFontRule(context: Context): LintFinding[] {
  const findings: LintFinding[] = [];
  const missing = context.missingFonts;
  if (missing === undefined) return findings;
  for (const node of context.nodes) {
    if (!context.scope.has(node.id)) continue;
    for (const font of node.fonts) {
      if (!missing.has(fontFamilyKey(font))) continue;
      findings.push(
        finding(
          "missing-font",
          "warning",
          node.id,
          `The font family \`${font}\` of \`${node.id}\` is neither installed nor downloaded: ` +
            "its text shows a fallback font. Add a Google Fonts family with add_google_font.",
          { family: font },
        ),
      );
    }
  }
  return findings;
}

/** The family a node's own `font-family` means in `doc`'s first mode, as `LintNode.font`. */
export function fontOf(doc: Document, node: Node): string | null {
  return familyOf(doc, node.styles["font-family"]);
}

/**
 * The families a node means, by its own `font-family` then by its parts of text's, each once (by
 * `fontFamilyKey`), in that order.
 */
export function fontsOf(doc: Document, node: Node): string[] {
  const values = [node.styles["font-family"]];
  if (node.type === "Text") {
    for (const { styles } of node.ranges ?? []) values.push(styles["font-family"]);
  }
  const families = new Map<string, string>();
  for (const value of values) {
    const family = familyOf(doc, value);
    if (family !== null && !families.has(fontFamilyKey(family))) {
      families.set(fontFamilyKey(family), family);
    }
  }
  return [...families.values()];
}

/** The family a `font-family` value means in `doc`'s first mode, as `fontOf`. */
function familyOf(doc: Document, written: string | undefined): string | null {
  if (written === undefined) return null;
  const value = resolveStyleValue("font-family", written, doc.tokens);
  return value === undefined ? null : (firstNamedFamily(value) ?? null);
}

/**
 * The families, by `fontFamilyKey`, that nodes `ids` of `doc` mean and `fonts` does not have:
 * asked once, before the pure rules run.
 */
export async function missingFonts(
  doc: Document,
  ids: readonly NodeId[],
  fonts: Pick<FontService, "missing">,
): Promise<Set<string>> {
  const families = new Map<string, string>();
  for (const id of ids) {
    const node = doc.nodes[id];
    for (const family of node === undefined ? [] : fontsOf(doc, node)) {
      families.set(fontFamilyKey(family), family);
    }
  }
  if (families.size === 0) return new Set();
  return new Set((await fonts.missing([...families.values()])).map(fontFamilyKey));
}

/** The images of the library a node shows: an Image's `src`, its background images. */
function imagesOf(node: Node): Pick<LintNode, "src" | "backgrounds"> {
  return {
    src: node.type === "Image" ? node.src : null,
    backgrounds: backgroundAssetReferences(node),
  };
}

/**
 * The hashes of the images nodes `ids` of `doc` show that the library holds: asked once each,
 * before the pure rules run.
 */
export async function heldAssets(
  doc: Document,
  ids: readonly NodeId[],
  assets: Pick<AssetStore, "has">,
): Promise<Set<string>> {
  const hashes = new Set<string>();
  for (const id of ids) {
    const node = doc.nodes[id];
    if (node === undefined) continue;
    const { src, backgrounds } = imagesOf(node);
    for (const each of [src ?? "", ...backgrounds]) {
      const hash = assetHash(each);
      if (hash !== undefined) hashes.add(hash);
    }
  }
  const answers = await Promise.all(
    [...hashes].map(async (hash) => [hash, await assets.has(hash)] as const),
  );
  return new Set(answers.filter(([, has]) => has).map(([hash]) => hash));
}

const RULES: Record<LintRule, (context: Context) => LintFinding[]> = {
  overflow: overflowRule,
  contrast: contrastRule,
  "invisible-text": invisibleTextRule,
  "outside-artboard": outsideRule,
  alignment: alignmentRule,
  "tap-target": tapTargetRule,
  "missing-image": missingImageRule,
  "missing-font": missingFontRule,
};

/**
 * Runs `rules` (default: all) on measured nodes. Findings come in document order of their node,
 * then in `LINT_RULES` order.
 */
export function runLint(input: LintInput, rules: readonly LintRule[] = LINT_RULES): LintFinding[] {
  const byId = new Map(input.nodes.map((node) => [node.id, node]));
  const children = new Map<NodeId, LintNode[]>();
  for (const node of input.nodes) {
    if (node.parent === null) continue;
    const siblings = children.get(node.parent);
    if (siblings === undefined) children.set(node.parent, [node]);
    else siblings.push(node);
  }
  const box = input.nodes[0]?.element?.box;
  const context: Context = {
    ...input,
    byId,
    children,
    board: { width: box?.width ?? 0, height: box?.height ?? 0 },
  };
  const order = new Map(input.nodes.map((node, index) => [node.id, index]));
  const findings = LINT_RULES.filter((rule) => rules.includes(rule)).flatMap((rule) =>
    RULES[rule](context),
  );
  // Stable: within a node, rules keep their order.
  return findings.toSorted((a, b) => (order.get(a.nodeId) ?? 0) - (order.get(b.nodeId) ?? 0));
}

/**
 * Every node of `doc` from `rootId` down, in document order: depth first, iteratively. `index` is
 * `childrenIndex(doc)`, built once by a caller that walks several subtrees.
 */
export function subtree(
  doc: Document,
  rootId: NodeId,
  index: ReadonlyMap<ParentId, readonly NodeId[]> = childrenIndex(doc),
): NodeId[] {
  const ids: NodeId[] = [];
  const stack: NodeId[] = [rootId];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    ids.push(id);
    const own = index.get(id) ?? [];
    for (let i = own.length - 1; i >= 0; i--) stack.push(own[i] as NodeId);
  }
  return ids;
}

/** Every node of the artboards holding those of `ids` that `doc` has: what a capture renders. */
export function artboardNodes(doc: Document, ids: readonly string[]): string[] {
  const boards = new Set(
    ids.filter((each) => Object.hasOwn(doc.nodes, each)).map((each) => artboardOf(doc, each)),
  );
  const children = childrenIndex(doc);
  return [...boards].flatMap((board) => subtree(doc, board, children));
}

/** What may paint the glyphs of a part of a text, whatever the color of its node. */
const PART_PAINTERS = [
  "color",
  "text-shadow",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
] as const;

export type MeasuredArtboard =
  | {
      ok: true;
      /** The render page that was measured. */
      page: RenderPage;
      nodes: LintNode[];
    }
  | ({ kind: "render" } & CaptureFailure);

/**
 * Renders artboard `artboardId` of `doc` once and measures every node in it with
 * `LINT_PROPERTIES`: structured requests only, as `get_computed_styles` does.
 */
export async function measureArtboard(
  doc: Document,
  artboardId: NodeId,
  renderer: Renderer,
): Promise<MeasuredArtboard> {
  const exported = exportRenderPage(doc, artboardId);
  if (!exported.ok)
    return { kind: "render", ok: false, reason: "render-failed", message: exported.message };
  const page = { html: exported.html, assets: exported.assets };
  const ids = subtree(doc, artboardId);
  const result = await renderer.measure({
    ...page,
    nodeIds: ids,
    properties: [...LINT_PROPERTIES],
  });
  if (!result.ok) return { kind: "render", ...result };
  const origin = result.elements[0] ?? null;
  const nodes = ids.map((id, index): LintNode => {
    const node = doc.nodes[id] as Node;
    const element = origin === null ? null : (result.elements[index] ?? null);
    const { src, backgrounds } = imagesOf(node);
    return {
      id,
      parent: id === artboardId ? null : (doc.relations[id]?.parent ?? null),
      type: node.type,
      tag: node.tag,
      text: node.type === "Text" ? node.text : null,
      src,
      backgrounds,
      fonts: fontsOf(doc, node),
      partsPainted:
        node.type === "Text" &&
        (node.ranges ?? []).some(({ styles }) =>
          PART_PAINTERS.some((property) => styles[property] !== undefined),
        ),
      autoMargin: ["margin-top", "margin-bottom"].some((property) => {
        const value = node.styles[property];
        return value !== undefined && resolveStyleValue(property, value, doc.tokens) === "auto";
      }),
      element:
        element === null || origin === null
          ? null
          : {
              box: {
                x: element.box.x - origin.box.x,
                y: element.box.y - origin.box.y,
                width: element.box.width,
                height: element.box.height,
              },
              scrollWidth: element.scrollWidth,
              scrollHeight: element.scrollHeight,
              clientWidth: element.clientWidth,
              clientHeight: element.clientHeight,
              clientLeft: element.clientLeft,
              clientTop: element.clientTop,
              styles: element.styles,
            },
    };
  });
  return { ok: true, page, nodes };
}

/** What takes a Text node's text away in the contrast renders, its layout unchanged. */
const NO_TEXT: Record<string, string> = {
  color: "rgba(0, 0, 0, 0)",
  "text-shadow": "none",
  "text-decoration-color": "rgba(0, 0, 0, 0)",
  "-webkit-text-stroke-width": "0px",
};

/** A whole box: corners that are not rounded, no shape cut out of it. */
const SQUARE: Record<string, string> = {
  "clip-path": "none",
  "border-top-left-radius": "0px",
  "border-top-right-radius": "0px",
  "border-bottom-right-radius": "0px",
  "border-bottom-left-radius": "0px",
};

/** A channel of 0 to 1 as 0 to 255, rounded as a screen shows it. */
const channel255 = (c: number) => Math.round(Math.min(Math.max(c, 0), 1) * 255);

/** A color as CSS `rgba()`. */
function cssColor({ r, g, b, a }: Rgba): string {
  return `rgba(${channel255(r)}, ${channel255(g)}, ${channel255(b)}, ${Math.round(a * 1000) / 1000})`;
}

/**
 * The two copies of `doc` the contrast rule captures, never `doc` itself: `background`, every
 * Text node's text taken away; `text`, the same, each measured Text node of `scope` filled instead
 * with its text's color over its own background, as a pixel of its glyphs shows it.
 */
export function contrastPages(
  doc: Document,
  nodes: readonly LintNode[],
  scope: ReadonlySet<NodeId>,
): { background: Document; text: Document } {
  const background: Record<NodeId, Node> = { ...doc.nodes };
  const text: Record<NodeId, Node> = { ...doc.nodes };
  for (const node of nodes) {
    const source = doc.nodes[node.id];
    if (node.type !== "Text" || source === undefined) continue;
    const color = colorOf(node, "color");
    const own = colorOf(node, "background-color");
    // The background Chrome computed is kept as it was: one of `currentColor` would follow the
    // text's color away.
    const kept: Record<string, string> =
      own === undefined ? {} : { "background-color": cssColor(own) };
    const hidden: Node = { ...source, styles: { ...source.styles, ...NO_TEXT, ...kept } };
    background[node.id] = hidden;
    text[node.id] = hidden;
    if (!scope.has(node.id) || node.element === null || color === undefined || own === undefined) {
      continue;
    }
    // Square in both: the rounded corners of its box, or what its `clip-path` cuts, hold no glyph,
    // and would show nothing of it.
    const square: Node = { ...hidden, styles: { ...hidden.styles, ...SQUARE } };
    background[node.id] = square;
    text[node.id] = {
      ...square,
      styles: {
        ...square.styles,
        "background-color": cssColor(over(color, own)),
        "background-image": "none",
      },
    };
  }
  return { background: { ...doc, nodes: background }, text: { ...doc, nodes: text } };
}

/**
 * Captures the two contrast renders of artboard `artboardId` (`contrastPages`) at scale 1 on
 * white, and reads their pixels. `paint` is `null` when the artboard is too large to capture: the
 * contrast rule then says it cannot decide.
 */
export async function paintArtboard(
  doc: Document,
  artboardId: NodeId,
  nodes: readonly LintNode[],
  scope: ReadonlySet<NodeId>,
  renderer: Renderer,
): Promise<{ ok: true; paint: ContrastPaint | null } | ({ kind: "render" } & CaptureFailure)> {
  const pages = contrastPages(doc, nodes, scope);
  const shots = await Promise.all(
    [pages.background, pages.text].map(async (page) => {
      const exported = exportRenderPage(page, artboardId);
      if (!exported.ok) {
        return { ok: false as const, reason: "render-failed" as const, message: exported.message };
      }
      return renderer.capture({
        html: exported.html,
        assets: exported.assets,
        nodeId: artboardId,
        scale: 1,
        background: "white",
      });
    }),
  );
  const bitmaps: Bitmap[] = [];
  for (const shot of shots) {
    if (!shot.ok && shot.reason === "too-large") return { ok: true, paint: null };
    if (!shot.ok) return { kind: "render", ...shot };
    const bitmap = decodePng(shot.bytes);
    if (bitmap === undefined) {
      return {
        kind: "render",
        ok: false,
        reason: "render-failed",
        message: "The render window's capture could not be read.",
      };
    }
    bitmaps.push(bitmap);
  }
  const [background, text] = bitmaps as [Bitmap, Bitmap];
  if (background.width !== text.width || background.height !== text.height) {
    return {
      kind: "render",
      ok: false,
      reason: "render-failed",
      message: "The two contrast captures of the artboard differ in size.",
    };
  }
  return { ok: true, paint: { background, text } };
}

/**
 * A copy of `doc` in which artboard `artboardId` is `width` px wide, its `min-width` and
 * `max-width` removed so nothing holds it to another width. `doc` is never changed.
 */
export function withArtboardWidth(doc: Document, artboardId: NodeId, width: number): Document {
  const node = doc.nodes[artboardId] as Node;
  const { "min-width": _min, "max-width": _max, ...styles } = node.styles;
  return {
    ...doc,
    nodes: { ...doc.nodes, [artboardId]: { ...node, styles: { ...styles, width: `${width}px` } } },
  };
}

/** The breakpoints `render_breakpoints` renders when none are asked: a phone, a tablet, a desktop. */
export const DEFAULT_BREAKPOINTS = [390, 768, 1440] as const;
/** Most widths one call renders, and the widest. */
export const MAX_BREAKPOINTS = 8;
export const MAX_BREAKPOINT_WIDTH = 4096;
