import { describe, expect, test } from "bun:test";
import { createDocument, isMvpProperty, serializeDocument } from "@opendesign/core";
import {
  type Bitmap,
  CONTRAST_EDGE_SHARE,
  type ContrastPaint,
  contrastPages,
  contrastRatio,
  groupFindings,
  toHex,
  LARGE_BOLD_TEXT_PX,
  LINT_PROPERTIES,
  type LintFinding,
  type LintNode,
  type LintRule,
  MIN_TAP_TARGET_PX,
  NEAR_MISS_PX,
  OUTSIDE_ARTBOARD_PX,
  parseComputedColor,
  runLint,
  withArtboardWidth,
} from "../src/index.ts";

// The rules of `lint` (#62), each a pure function over measured data: a fixture that triggers it,
// one that does not, and one at its threshold.

/** The computed styles of a node that sets nothing: what Chrome gives a plain `div`. */
const PLAIN: Record<string, string> = {
  display: "block",
  "overflow-x": "visible",
  "overflow-y": "visible",
  opacity: "1",
  visibility: "visible",
  color: "rgb(0, 0, 0)",
  "background-color": "rgba(0, 0, 0, 0)",
  "background-image": "none",
  "background-clip": "border-box",
  "font-size": "16px",
  "font-weight": "400",
  "line-height": "normal",
  "padding-top": "0px",
  "text-overflow": "clip",
  "-webkit-line-clamp": "none",
  "-webkit-text-stroke-width": "0px",
  "-webkit-text-stroke-color": "rgb(0, 0, 0)",
  position: "static",
  transform: "none",
  translate: "none",
  rotate: "none",
  scale: "none",
  "clip-path": "none",
  filter: "none",
  "backdrop-filter": "none",
  "mix-blend-mode": "normal",
  "box-shadow": "none",
  "text-shadow": "none",
  "flex-direction": "row",
  "align-items": "normal",
  "align-self": "auto",
};

type Spec = {
  id: string;
  /** Default: the artboard `board`. */
  parent?: string | null;
  type?: LintNode["type"];
  tag?: string;
  text?: string;
  src?: string;
  /** The `url(asset://…)` of its `background-image`, as the document holds them. */
  backgrounds?: string[];
  /** The family its own `font-family` means. Default none. */
  font?: string;
  /** The families its parts of text mean, after its own. Default none. */
  fonts?: string[];
  /** `[x, y, width, height]` relative to the artboard; `null`: not rendered. */
  box?: [number, number, number, number] | null;
  /** Scroll and client sizes; default both the box's size. */
  scroll?: [number, number];
  client?: [number, number];
  /** `clientLeft` and `clientTop`: its left and top border widths. Default none. */
  border?: [number, number];
  styles?: Record<string, string>;
  /** Whether a part of its text sets its own `color`, `text-shadow` or stroke. Default false. */
  partsPainted?: boolean;
  /** Whether a vertical margin of its own is `auto`. Default false. */
  autoMargin?: boolean;
};

function node(spec: Spec): LintNode {
  const box: [number, number, number, number] | null =
    spec.box === undefined ? [0, 0, 10, 10] : spec.box;
  const type = spec.type ?? (spec.text === undefined ? "Frame" : "Text");
  const client: [number, number] = spec.client ?? (box === null ? [0, 0] : [box[2], box[3]]);
  const scroll: [number, number] = spec.scroll ?? client;
  return {
    id: spec.id,
    parent: spec.parent === undefined ? "board" : spec.parent,
    type,
    tag: spec.tag ?? (type === "Image" ? "img" : "div"),
    text: spec.text ?? (type === "Text" ? "" : null),
    src: spec.src ?? null,
    backgrounds: spec.backgrounds ?? [],
    fonts: [...(spec.font === undefined ? [] : [spec.font]), ...(spec.fonts ?? [])],
    partsPainted: spec.partsPainted ?? false,
    autoMargin: spec.autoMargin ?? false,
    element:
      box === null
        ? null
        : {
            box: { x: box[0], y: box[1], width: box[2], height: box[3] },
            scrollWidth: scroll[0],
            scrollHeight: scroll[1],
            clientWidth: client[0],
            clientHeight: client[1],
            clientLeft: spec.border?.[0] ?? 0,
            clientTop: spec.border?.[1] ?? 0,
            styles: { ...PLAIN, ...spec.styles },
          },
  };
}

/** The artboard: 390×844, white. */
const BOARD: Spec = {
  id: "board",
  parent: null,
  box: [0, 0, 390, 844],
  styles: { "background-color": "rgb(255, 255, 255)" },
};

const HASH = "ab".repeat(32);

/** Fills `box` of `bitmap` with `color`, `#rrggbb`, or a color per column `x` of the bitmap. */
function fill(
  bitmap: Bitmap,
  [x, y, width, height]: [number, number, number, number],
  color: string | ((x: number) => string),
): void {
  for (let row = Math.max(y, 0); row < Math.min(y + height, bitmap.height); row++) {
    for (let column = Math.max(x, 0); column < Math.min(x + width, bitmap.width); column++) {
      const hex = typeof color === "string" ? color : color(column);
      const at = (row * bitmap.width + column) * 4;
      bitmap.data.set(
        [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).concat(255),
        at,
      );
    }
  }
}

/** Each layer, in order, paints `behind` (both renders) and its text, `shown` (the text render). */
type Layer = {
  box: [number, number, number, number];
  behind?: string | ((x: number) => string);
  shown?: string | ((x: number) => string);
};

/** The two contrast renders of a `width` × `height` artboard, white, with `layers` painted. */
function painted(layers: Layer[], [width, height] = [200, 100]): ContrastPaint {
  const background: Bitmap = { width, height, data: new Uint8Array(width * height * 4).fill(255) };
  for (const layer of layers)
    if (layer.behind !== undefined) fill(background, layer.box, layer.behind);
  const text: Bitmap = { width, height, data: background.data.slice() };
  for (const layer of layers) if (layer.shown !== undefined) fill(text, layer.box, layer.shown);
  return { background, text };
}

/** The `#rrggbb` of an opaque computed color style of `each`, else `undefined`. */
function opaqueHex(each: LintNode, property: string): string | undefined {
  const color = parseComputedColor(each.element?.styles[property] ?? "");
  return color?.a === 1 ? toHex(color) : undefined;
}

/**
 * What a flat design paints: the opaque `background-color` of each node that is no Text, then each
 * Text's opaque `color` over its box.
 */
function flatPaint(nodes: LintNode[]): ContrastPaint {
  const layers: Layer[] = [];
  for (const each of nodes) {
    if (each.element === null) continue;
    const { x, y, width, height } = each.element.box;
    const box: [number, number, number, number] = [x, y, width, height];
    if (each.type !== "Text") layers.push({ box, behind: opaqueHex(each, "background-color") });
  }
  for (const each of nodes) {
    if (each.element === null || each.type !== "Text") continue;
    const { x, y, width, height } = each.element.box;
    layers.push({ box: [x, y, width, height], shown: opaqueHex(each, "color") });
  }
  const board = nodes[0]?.element?.box;
  return painted(layers, [Math.ceil(board?.width ?? 0), Math.ceil(board?.height ?? 0)]);
}

/**
 * Runs `rules` on the artboard plus `specs`, every node in scope unless `scope` says otherwise;
 * contrast reads `paint`, by default what a flat design paints.
 */
function lint(
  specs: Spec[],
  rules: LintRule[],
  {
    scope,
    board = BOARD,
    assets = [],
    paint,
    missingFonts,
  }: {
    scope?: string[];
    board?: Spec;
    assets?: string[];
    paint?: ContrastPaint | null;
    missingFonts?: string[];
  } = {},
): LintFinding[] {
  const nodes = [board, ...specs].map(node);
  return runLint(
    {
      nodes,
      scope: new Set(scope ?? nodes.map((each) => each.id)),
      hasAsset: (hash) => assets.includes(hash),
      paint: paint === undefined && rules.includes("contrast") ? flatPaint(nodes) : paint,
      ...(missingFonts === undefined ? {} : { missingFonts: new Set(missingFonts) }),
    },
    rules,
  );
}

const ids = (findings: LintFinding[]) => findings.map((each) => each.nodeId);

/** The vertical overflow lint reports for a 16 px Text whose content is `height` px taller. */
function glyphOverflow(height: number, styles: Record<string, string> = {}): unknown[] {
  return lint(
    [
      {
        id: "t",
        text: "Plans",
        box: [0, 0, 300, 44],
        scroll: [300, 44 + height],
        styles: { "font-size": "16px", ...styles },
      },
    ],
    ["overflow"],
  ).map((each) => each.data.overflowY);
}

/**
 * The severity and `clippedBy` of the overflow of Text `t`, spilling 50 px out of `wrap` (which
 * clips sideways) inside positioned `outer`, with `wrap`'s and `t`'s styles.
 */
function spilling(wrap: Record<string, string>, own: Record<string, string>): unknown[] {
  return lint(
    [
      { id: "outer", box: [0, 0, 300, 100], styles: { position: "relative" } },
      {
        id: "wrap",
        parent: "outer",
        box: [0, 0, 100, 20],
        styles: { "overflow-x": "hidden", ...wrap },
      },
      {
        id: "t",
        parent: "wrap",
        text: "long",
        box: [50, 0, 100, 20],
        scroll: [150, 20],
        styles: own,
      },
    ],
    ["overflow"],
  ).map(({ severity, data }) => [severity, data.clippedBy]);
}

/** What `overflow` finds of a text of 100×40 px whose content is `scroll`: severity, ellipsis. */
const severities = (styles: Record<string, string>, scroll: [number, number] = [100, 120]) =>
  lint([{ id: "t", text: "x", box: [0, 0, 100, 40], scroll, styles }], ["overflow"]).map(
    ({ severity, data }) => [severity, data.ellipsis],
  );

describe("overflow", () => {
  test("content wider than its box, spilling out: a warning with the overflow in px", () => {
    const findings = lint(
      [{ id: "t", text: "long", box: [0, 0, 100, 20], scroll: [150, 20] }],
      ["overflow"],
    );
    expect(findings).toEqual([
      {
        rule: "overflow",
        severity: "warning",
        nodeId: "t",
        message: expect.stringContaining("50 px wider"),
        data: { overflowX: 50, overflowY: 0, clippedBy: null },
      },
    ]);
  });

  test("content that fits: nothing", () => {
    expect(lint([{ id: "t", text: "fits", box: [0, 0, 100, 20] }], ["overflow"])).toEqual([]);
  });

  test("at the threshold: 1 px over is an overflow, 0 is not", () => {
    const at = lint([{ id: "t", box: [0, 0, 100, 20], scroll: [101, 21] }], ["overflow"]);
    expect(at.map((each) => each.data)).toEqual([{ overflowX: 1, overflowY: 1, clippedBy: null }]);
    const under = lint([{ id: "t", box: [0, 0, 100, 20], scroll: [100, 20] }], ["overflow"]);
    expect(under).toEqual([]);
  });

  test("reported on the deepest node it starts from, per direction", () => {
    const findings = lint(
      [
        // The card overflows sideways only because of its text; downwards on its own.
        { id: "card", box: [0, 0, 200, 100], scroll: [250, 140] },
        { id: "t", parent: "card", text: "long", box: [0, 0, 200, 20], scroll: [250, 20] },
      ],
      ["overflow"],
    );
    expect(findings.map(({ nodeId, data }) => [nodeId, data.overflowX, data.overflowY])).toEqual([
      ["card", 0, 40],
      ["t", 50, 0],
    ]);
  });

  test("the artboard itself is never reported: outside-artboard names what leaves it", () => {
    const board: Spec = { ...BOARD, scroll: [390, 900] };
    expect(lint([{ id: "n", box: [0, 800, 10, 100] }], ["overflow"], { board })).toEqual([]);
  });

  test("text cut by its own overflow or by an ancestor's: an error naming what cuts it", () => {
    const own = lint(
      [
        {
          id: "t",
          text: "long",
          box: [0, 0, 100, 20],
          scroll: [150, 20],
          styles: { "overflow-x": "hidden", "text-overflow": "ellipsis" },
        },
      ],
      ["overflow"],
    );
    // The ellipsis shows the cut: a warning.
    expect(own.map(({ severity, data }) => [severity, data])).toEqual([
      ["warning", { overflowX: 50, overflowY: 0, clippedBy: "t", ellipsis: true }],
    ]);
    const ancestor = lint(
      [
        { id: "clip", box: [0, 0, 100, 20], scroll: [150, 20], styles: { "overflow-x": "clip" } },
        { id: "t", parent: "clip", text: "long", box: [0, 0, 100, 20], scroll: [150, 20] },
      ],
      ["overflow"],
    );
    expect(
      ancestor.map(({ nodeId, severity, data }) => [nodeId, severity, data.clippedBy]),
    ).toEqual([["t", "error", "clip"]]);
  });

  test("a clip that cuts no text is a crop: not reported; one that cuts text is", () => {
    const crop = lint(
      [
        {
          id: "card",
          box: [0, 0, 200, 100],
          scroll: [220, 120],
          styles: { "overflow-x": "hidden", "overflow-y": "hidden" },
        },
        { id: "blob", parent: "card", box: [100, 0, 120, 120] },
        { id: "label", parent: "card", text: "Goal", box: [10, 10, 50, 20] },
      ],
      ["overflow"],
    );
    expect(crop).toEqual([]);
    const cut = lint(
      [
        {
          id: "card",
          box: [0, 0, 200, 100],
          scroll: [200, 130],
          styles: { "overflow-y": "hidden" },
        },
        { id: "label", parent: "card", text: "Goal", box: [10, 90, 50, 40] },
      ],
      ["overflow"],
    );
    expect(cut.map(({ nodeId, severity, data }) => [nodeId, severity, data])).toEqual([
      ["card", "error", { overflowX: 0, overflowY: 30, clippedBy: "card" }],
    ]);
  });

  test("glyphs past a tight line-height: under half the font size, unclipped, is not an overflow", () => {
    expect(glyphOverflow(7)).toEqual([]);
    // At the threshold, half the font size: a line that does not fit.
    expect(glyphOverflow(8)).toEqual([8]);
    // Clipped, the glyphs are cut.
    expect(glyphOverflow(1, { "overflow-y": "hidden" })).toEqual([1]);
  });

  test("a descendant's overflow that is not reported does not hide its ancestor's own", () => {
    // `t`'s glyphs pass its box by 3 px (not an overflow), while `tall` makes `card` overflow.
    const glyphs = lint(
      [
        { id: "card", box: [0, 0, 100, 50], scroll: [100, 200] },
        { id: "t", parent: "card", text: "Plans", box: [0, 0, 100, 20], scroll: [100, 23] },
        { id: "tall", parent: "card", box: [0, 30, 100, 170] },
      ],
      ["overflow"],
    );
    expect(glyphs.map(({ nodeId, data }) => [nodeId, data.overflowX, data.overflowY])).toEqual([
      ["card", 0, 150],
    ]);
    // `photo` crops its own content, which so never reaches `row`: `wide` makes `row` overflow.
    const crop = lint(
      [
        { id: "row", box: [0, 0, 100, 50], scroll: [200, 50] },
        {
          id: "photo",
          parent: "row",
          box: [0, 0, 100, 50],
          scroll: [300, 50],
          styles: { "overflow-x": "hidden", "overflow-y": "hidden" },
        },
        { id: "wide", parent: "row", box: [0, 0, 200, 10] },
      ],
      ["overflow"],
    );
    expect(crop.map(({ nodeId, data }) => [nodeId, data.overflowX, data.overflowY])).toEqual([
      ["row", 100, 0],
    ]);
  });

  test("an ancestor overflowing only by what its descendant spills is not reported, borders included", () => {
    // Glyphs passing `t` by 3 px pass `card` too: neither is reported.
    const glyphs = lint(
      [
        { id: "card", box: [0, 0, 100, 20], scroll: [100, 23] },
        { id: "t", parent: "card", text: "Plans", box: [0, 0, 100, 20], scroll: [100, 23] },
      ],
      ["overflow"],
    );
    expect(glyphs).toEqual([]);
    // `t`'s 2 px top border moves its content 2 px down: what it spills reaches 82 px.
    const bordered = lint(
      [
        { id: "card", box: [0, 0, 100, 50], scroll: [100, 82] },
        {
          id: "t",
          parent: "card",
          text: "long",
          box: [0, 0, 100, 24],
          client: [100, 20],
          border: [0, 2],
          scroll: [100, 80],
          styles: { "overflow-y": "visible" },
        },
      ],
      ["overflow"],
    );
    expect(bordered.map(({ nodeId, data }) => [nodeId, data.overflowY])).toEqual([["t", 60]]);
  });

  test("an ellipsis softens only a cut it shows: its own, sideways, and nothing cut downwards", () => {
    const ellipsis = { "text-overflow": "ellipsis" };
    // Cut by an ancestor, its own ellipsis does not show.
    const byAncestor = lint(
      [
        { id: "clip", box: [0, 0, 100, 20], scroll: [150, 20], styles: { "overflow-x": "clip" } },
        {
          id: "t",
          parent: "clip",
          text: "long",
          box: [0, 0, 100, 20],
          scroll: [150, 20],
          styles: ellipsis,
        },
      ],
      ["overflow"],
    );
    expect(byAncestor.map(({ severity, data }) => [severity, data])).toEqual([
      ["error", { overflowX: 50, overflowY: 0, clippedBy: "clip" }],
    ]);
    // Cut downwards too: the lines cut below show no ellipsis.
    const both = lint(
      [
        {
          id: "t",
          text: "long",
          box: [0, 0, 100, 20],
          scroll: [150, 40],
          styles: { ...ellipsis, "overflow-x": "hidden", "overflow-y": "hidden" },
        },
      ],
      ["overflow"],
    );
    expect(both.map(({ severity, data }) => [severity, data])).toEqual([
      ["error", { overflowX: 50, overflowY: 20, clippedBy: "t", ellipsis: true }],
    ]);
  });

  test("an absolutely positioned node is clipped only by its containing block's chain", () => {
    // A static `wrap` does not clip what is positioned against `outer`.
    expect(spilling({}, { position: "absolute" })).toEqual([["warning", null]]);
    // Positioned or transformed, `wrap` is its containing block, and clips it.
    expect(spilling({ position: "relative" }, { position: "absolute" })).toEqual([
      ["error", "wrap"],
    ]);
    expect(spilling({ transform: "matrix(1, 0, 0, 1, 0, 0)" }, { position: "fixed" })).toEqual([
      ["error", "wrap"],
    ]);
    // Fixed: only a transformed ancestor holds it.
    expect(spilling({ position: "relative" }, { position: "fixed" })).toEqual([["warning", null]]);
    // In flow, `wrap` clips it.
    expect(spilling({}, {})).toEqual([["error", "wrap"]]);
  });

  test("a clip that cuts text boxes is reported, even when what it hides is a descendant's glyphs", () => {
    // `heading`'s glyphs (7 px, under half its 40 px) reach as far as `card`'s content does, but
    // `card` cuts both text boxes: the heading's lower part and all of `subtitle`.
    const findings = lint(
      [
        {
          id: "card",
          box: [0, 0, 300, 16],
          scroll: [300, 37],
          styles: { "overflow-y": "hidden", position: "relative" },
        },
        {
          id: "heading",
          parent: "card",
          text: "Plans",
          box: [0, 0, 300, 30],
          scroll: [300, 37],
          styles: { "font-size": "40px" },
        },
        {
          id: "subtitle",
          parent: "card",
          text: "For teams",
          box: [0, 17, 300, 20],
          styles: { position: "absolute" },
        },
      ],
      ["overflow"],
    );
    expect(findings.map(({ nodeId, severity, data }) => [nodeId, severity, data])).toEqual([
      ["card", "error", { overflowX: 0, overflowY: 21, clippedBy: "card" }],
    ]);
  });

  test("a clip cuts at its padding edge, inside its borders", () => {
    // A 40 px box with a 20 px bottom border: content shows on 20 px; `subtitle` starts at 21.
    const findings = lint(
      [
        {
          id: "card",
          box: [0, 0, 300, 40],
          client: [300, 20],
          scroll: [300, 37],
          styles: { "overflow-y": "hidden", position: "relative" },
        },
        {
          id: "heading",
          parent: "card",
          text: "Plans",
          box: [0, 0, 300, 30],
          scroll: [300, 37],
          styles: { "font-size": "40px" },
        },
        {
          id: "subtitle",
          parent: "card",
          text: "For teams",
          box: [0, 21, 300, 16],
          styles: { position: "absolute" },
        },
      ],
      ["overflow"],
    );
    expect(findings.map(({ nodeId, severity, data }) => [nodeId, severity, data])).toEqual([
      ["card", "error", { overflowX: 0, overflowY: 17, clippedBy: "card" }],
    ]);
  });

  test("a line clamp's ellipsis shows the lines it cuts: a warning (#126)", () => {
    const clamp = {
      display: "flow-root",
      "-webkit-line-clamp": "2",
      "overflow-x": "hidden",
      "overflow-y": "hidden",
    };
    expect(severities(clamp)).toEqual([["warning", true]]);
    // A box shorter than the lines kept cuts above the ellipsis (review of #213).
    for (const [styles, severity] of [
      [{ "line-height": "20px" }, "warning"],
      [{ "line-height": "20px", "-webkit-line-clamp": "3" }, "error"],
      [{ "line-height": "20px", "padding-top": "10px" }, "error"],
      [{ "-webkit-line-clamp": "3" }, "error"],
    ] as const) {
      expect(severities({ ...clamp, ...styles }).map(([each]) => each)).toEqual([severity]);
    }
    // Chrome clamps no other box, and the clamp shows nothing of a cut sideways.
    expect(severities({ ...clamp, display: "block" })).toEqual([["error", undefined]]);
    expect(severities({ ...clamp, "-webkit-line-clamp": "none" })).toEqual([["error", undefined]]);
    expect(severities(clamp, [150, 120])).toEqual([["error", true]]);
  });

  test("an ellipsis is a Text's: a frame's text-overflow marks no cut of its blocks", () => {
    const findings = lint(
      [
        {
          id: "frame",
          box: [0, 0, 40, 20],
          scroll: [200, 20],
          styles: { "overflow-x": "hidden", "text-overflow": "ellipsis" },
        },
        { id: "p", parent: "frame", text: "A long line", box: [0, 0, 200, 20] },
      ],
      ["overflow"],
    );
    expect(findings.map(({ nodeId, severity, data }) => [nodeId, severity, data])).toEqual([
      ["frame", "error", { overflowX: 160, overflowY: 0, clippedBy: "frame" }],
    ]);
  });

  test("a crop cuts only the text it clips: text positioned out of the clipping box is not cut", () => {
    const findings = lint(
      [
        { id: "wrap", box: [0, 0, 60, 40], scroll: [150, 40], styles: { "overflow-x": "hidden" } },
        { id: "blob", parent: "wrap", box: [0, 0, 150, 10] },
        {
          id: "label",
          parent: "wrap",
          text: "Escapes",
          box: [120, 10, 50, 20],
          styles: { position: "absolute" },
        },
      ],
      ["overflow"],
    );
    expect(findings).toEqual([]);
  });

  test("an ancestor that clips further out than the content reaches does not cut it", () => {
    const findings = lint(
      [
        { id: "wide", box: [0, 0, 300, 20], styles: { "overflow-x": "hidden" } },
        { id: "t", parent: "wide", text: "long", box: [0, 0, 100, 20], scroll: [150, 20] },
      ],
      ["overflow"],
    );
    expect(findings.map(({ severity, data }) => [severity, data.clippedBy])).toEqual([
      ["warning", null],
    ]);
  });
});

/** Text "Hello" of `color`, 100×20 at 10, 10. */
const textSpec = (color: string, styles: Record<string, string> = {}): Spec => ({
  id: "t",
  text: "Hello",
  box: [10, 10, 100, 20],
  styles: { color, ...styles },
});

/** The box of `textSpec`. */
const TEXT_BOX: [number, number, number, number] = [10, 10, 100, 20];

/** The contrast findings of `textSpec` text whose renders are `layers`. */
const contrastOf = (layers: Layer[], spec: Partial<Spec> = {}) =>
  lint([{ ...textSpec("rgb(0, 0, 0)"), ...spec }], ["contrast"], { paint: painted(layers) });

/** Black text shown in `TEXT_BOX`. */
const BLACK_TEXT: Layer = { box: TEXT_BOX, shown: "#000000" };

/** A horizontal gradient from `from` to `to` gray (0 to 255) across the 200 px of `painted`. */
const gradient = (from: number, to: number) => (x: number) => {
  const gray = Math.round(from + ((to - from) * x) / 199)
    .toString(16)
    .padStart(2, "0");
  return `#${gray}${gray}${gray}`;
};

/** Black text in `TEXT_BOX` whose first `columns` columns show a pale gray. */
const pale = (columns: number) => (x: number) =>
  x >= 10 && x < 10 + columns ? "#eeeeee" : "#000000";

/** The severity and cause of the contrast finding of `spec`, contrast reading `paint`. */
const causes = (spec: Spec, paint?: ContrastPaint | null) =>
  lint([spec], ["contrast"], paint === undefined ? {} : { paint }).map((each) => [
    each.severity,
    each.data.undecided,
  ]);

/** A Text node as measured, with its computed color and background color. */
const measuredText = (id: string, color: string, background: string): LintNode =>
  node({ id, text: id, styles: { color, "background-color": background } });

/** The data of what `contrast` finds of a black text on white with `styles`. */
const contrastWith = (styles: Record<string, string>) =>
  lint([textSpec("rgb(0, 0, 0)", styles)], ["contrast"]).map((each) => each.data);

/** The same of a text of `color` outlined with a `stroke` of `width`. */
const stroked = (color: string, stroke: string, width = "2px") =>
  lint(
    [
      textSpec(color, {
        "-webkit-text-stroke-width": width,
        "-webkit-text-stroke-color": stroke,
      }),
    ],
    ["contrast"],
  ).map((each) => each.data);

describe("contrast", () => {
  test("#777777 on white is 4.48:1, under 4.5 for normal text: an error with the numbers", () => {
    expect(lint([textSpec("rgb(119, 119, 119)")], ["contrast"])).toEqual([
      {
        rule: "contrast",
        severity: "error",
        nodeId: "t",
        message: expect.stringContaining("4.48:1"),
        data: {
          ratio: 4.48,
          minimum: 4.5,
          color: "#777777",
          background: "#ffffff",
          fontSize: 16,
          fontWeight: 400,
          large: false,
        },
      },
    ]);
  });

  test("#767676 on white is 4.54:1: nothing", () => {
    expect(lint([textSpec("rgb(118, 118, 118)")], ["contrast"])).toEqual([]);
  });

  test("at the large-text thresholds: 24 px, or 18.67 px bold, needs 3:1 only", () => {
    // #949494 on white: about 3.03:1.
    const gray = "rgb(148, 148, 148)";
    expect(lint([textSpec(gray, { "font-size": "24px" })], ["contrast"])).toEqual([]);
    expect(ids(lint([textSpec(gray, { "font-size": "23.9px" })], ["contrast"]))).toEqual(["t"]);
    const bold = { "font-size": `${LARGE_BOLD_TEXT_PX}px`, "font-weight": "700" };
    expect(lint([textSpec(gray, bold)], ["contrast"])).toEqual([]);
    expect(ids(lint([textSpec(gray, { ...bold, "font-weight": "600" })], ["contrast"]))).toEqual([
      "t",
    ]);
    // Under 3:1 even large text fails.
    const light = lint([textSpec("rgb(160, 160, 160)", { "font-size": "32px" })], ["contrast"]);
    expect(light.map((each) => [each.data.minimum, each.data.large])).toEqual([[3, true]]);
  });

  test("what Chrome painted decides, not the styles: black text that shows white on white fails", () => {
    // An overlay, a filter, an ancestor's opacity…: whatever made it so, the pixels show it.
    const findings = contrastOf([{ box: TEXT_BOX, shown: "#ffffff" }]);
    expect(findings.map(({ severity, data }) => [severity, data.ratio, data.color])).toEqual([
      ["error", 1, "#ffffff"],
    ]);
    // And dark text that shows black over a dark card painted behind it fails too.
    const dark = contrastOf([
      { box: [0, 0, 200, 100], behind: "#222222" },
      { box: TEXT_BOX, shown: "#000000" },
    ]);
    expect(dark.map(({ data }) => [data.ratio, data.background])).toEqual([[1.32, "#222222"]]);
  });

  test("over a gradient: decided when every pixel passes or every one fails, else undecided", () => {
    const across = contrastOf([{ box: [0, 0, 200, 100], behind: gradient(40, 255) }, BLACK_TEXT]);
    expect(across).toEqual([
      {
        rule: "contrast",
        severity: "info",
        nodeId: "t",
        message: expect.stringContaining("cannot be decided"),
        data: {
          undecided: "varied-background",
          on: "t",
          lowest: expect.any(Number),
          highest: expect.any(Number),
          minimum: 4.5,
        },
      },
    ]);
    const { lowest, highest } = (across[0] as LintFinding).data as {
      lowest: number;
      highest: number;
    };
    expect(lowest < 4.5 && highest >= 4.5).toBe(true);
    // Light all along: passes everywhere.
    expect(contrastOf([{ box: [0, 0, 200, 100], behind: gradient(200, 255) }, BLACK_TEXT])).toEqual(
      [],
    );
    // Dark all along: fails everywhere, with the range.
    const failing = contrastOf([{ box: [0, 0, 200, 100], behind: gradient(0, 60) }, BLACK_TEXT]);
    expect(failing.map(({ severity, data }) => [severity, Object.keys(data)])).toEqual([
      ["error", expect.arrayContaining(["ratio", "lowest", "highest"])],
    ]);
  });

  test(`the pixels at the edges of the range (${CONTRAST_EDGE_SHARE * 100}% at each end) do not decide`, () => {
    // Black text, but four of its 100 columns show a pale gray: 4% of its pixels, an edge.
    expect(contrastOf([{ box: TEXT_BOX, shown: pale(4) }])).toEqual([]);
    // Eight of them: no longer an edge.
    expect(
      contrastOf([{ box: TEXT_BOX, shown: pale(8) }]).map((each) => each.data.undecided),
    ).toEqual(["varied-background"]);
  });

  test("pixels both renders paint alike are not the text's in an inline box: the gaps of its lines", () => {
    // Only the first half of the box holds text (a line that ends early): #777777 there.
    const half = contrastOf([{ box: [10, 10, 50, 20], shown: "#777777" }], { client: [0, 0] });
    expect(half.map((each) => each.data.ratio)).toEqual([4.48]);
  });

  test("in a block, pixels both renders paint alike are text that cannot be seen: 1:1", () => {
    // A veil hides the first half of a block's text: those pixels show nothing of it.
    const veiled = contrastOf([{ box: [60, 10, 50, 20], shown: "#000000" }]);
    expect(
      veiled.map((each) => [each.data.undecided, each.data.lowest, each.data.highest]),
    ).toEqual([["varied-background", 1, 21]]);
  });

  test("text a transform scales is sampled where Chrome draws it; a rotated one cannot be decided", () => {
    // Drawn twice its size: 200×40 at 10, 10, its right half over #222222.
    const scaled: Partial<Spec> = {
      box: [10, 10, 200, 40],
      client: [100, 20],
      styles: { transform: "matrix(2, 0, 0, 2, 0, 0)" },
    };
    const layers: Layer[] = [
      { box: [110, 0, 90, 100], behind: "#222222" },
      { box: [10, 10, 200, 40], shown: "#000000" },
    ];
    expect(contrastOf(layers, scaled).map((each) => each.data.undecided)).toEqual([
      "varied-background",
    ]);
    const rotated = contrastOf(layers, {
      ...scaled,
      styles: { transform: "matrix(0.7071, 0.7071, -0.7071, 0.7071, 0, 0)" },
    });
    expect(rotated.map((each) => each.data)).toEqual([
      { undecided: "transform", on: "t", value: "matrix(0.7071, 0.7071, -0.7071, 0.7071, 0, 0)" },
    ]);
  });

  test("`rotate` turns a text as a transform does; `scale`, `translate` and a full turn do not (#126)", () => {
    expect(contrastWith({ rotate: "45deg" })).toEqual([
      { undecided: "transform", on: "t", value: "45deg" },
    ]);
    expect(contrastWith({ rotate: "360deg" })).toEqual([]);
    expect(contrastWith({ scale: "2", translate: "4px 8px" })).toEqual([]);
    // Drawn twice its size by `scale`: sampled where Chrome draws it, its right half over #222222.
    const findings = contrastOf(
      [
        { box: [110, 0, 90, 100], behind: "#222222" },
        { box: [10, 10, 200, 40], shown: "#000000" },
      ],
      { box: [10, 10, 200, 40], client: [100, 20], styles: { scale: "2" } },
    );
    expect(findings.map((each) => each.data.undecided)).toEqual(["varied-background"]);
  });

  test("a stroke of another color: which one reads is for the eye (#126)", () => {
    // White glyphs outlined in black, on white: no 1:1 error.
    const outlined = [{ undecided: "text-stroke", on: "t", value: "rgb(0, 0, 0)" }];
    expect(stroked("rgb(255, 255, 255)", "rgb(0, 0, 0)")).toEqual(outlined);
    expect(stroked("rgba(0, 0, 0, 0)", "rgb(0, 0, 0)")).toEqual(outlined);
    // Of the same color (bolder glyphs), or drawing nothing: measured.
    expect(stroked("rgb(0, 0, 0)", "rgb(0, 0, 0)")).toEqual([]);
    expect(stroked("rgb(0, 0, 0)", "color(srgb 0 0 0)")).toEqual([]);
    for (const [stroke, width] of [
      ["rgb(0, 0, 0)", "0px"],
      ["rgba(0, 0, 0, 0)", "2px"],
    ] as const) {
      expect(stroked("rgb(255, 255, 255)", stroke, width).map((each) => each.ratio)).toEqual([1]);
    }
  });

  test("a blur or a drop shadow, on the text or an ancestor, spreads glyphs as no filled box does: undecided", () => {
    for (const value of ["blur(5px)", "drop-shadow(rgb(0, 0, 0) 0px 0px 4px)"]) {
      const findings = lint(
        [
          { id: "card", box: [0, 0, 200, 100], styles: { filter: value } },
          { ...textSpec("rgb(0, 0, 0)"), parent: "card" },
        ],
        ["contrast"],
      );
      expect(findings.map((each) => each.data)).toEqual([
        { undecided: "filter", on: "card", value },
      ]);
    }
    // A filter of colors only (invert, brightness…) acts on glyphs and boxes alike: measured.
    const inverted = lint([textSpec("rgb(0, 0, 0)", { filter: "invert(1)" })], ["contrast"]);
    expect(inverted.map((each) => each.data.undecided)).toEqual([]);
    // Faded to nothing by `filter: opacity(0)`: nothing to judge.
    expect(lint([textSpec("rgb(0, 0, 0)", { filter: "opacity(0)" })], ["contrast"])).toEqual([]);
  });

  test("an inset shadow, or a node painted after the text over its box, lies between its box and its glyphs: undecided", () => {
    const inset = lint(
      [textSpec("rgb(255, 255, 255)", { "box-shadow": "rgb(0, 0, 0) 0px 0px 0px 24px inset" })],
      ["contrast"],
    );
    expect(inset.map((each) => each.data.undecided)).toEqual(["inset-shadow"]);
    const later = lint(
      [
        textSpec("rgb(255, 255, 255)"),
        { id: "bar", box: [0, 15, 200, 10], styles: { "background-color": "rgb(0, 0, 0)" } },
      ],
      ["contrast"],
    );
    expect(later.map((each) => each.data)).toEqual([{ undecided: "overlap", on: "bar" }]);
    // Positioned, the text paints over what follows it in the flow; not over a positioned bar.
    const badge = (bar: Record<string, string>) =>
      lint(
        [
          { ...textSpec("rgb(255, 255, 255)", { position: "absolute" }), id: "badge" },
          {
            id: "bar",
            box: [0, 15, 200, 10],
            styles: { "background-color": "rgb(0, 0, 0)", ...bar },
          },
        ],
        ["contrast"],
      ).map((each) => each.data.undecided);
    expect(badge({})).toEqual(["varied-background"]);
    expect(badge({ position: "relative" })).toEqual(["overlap"]);
    // Painted before it, it is under the text's box: the pixels decide.
    const before = lint(
      [
        { id: "bar", box: [0, 15, 200, 10], styles: { "background-color": "rgb(0, 0, 0)" } },
        textSpec("rgb(0, 0, 0)"),
      ],
      ["contrast"],
    );
    expect(before.map((each) => [each.severity, each.data.undecided])).toEqual([
      ["info", "varied-background"],
    ]);
  });

  test("a box outside the capture cannot be decided: an info finding, never silence (#119)", () => {
    // Below the artboard's bottom: Chrome captured none of its pixels.
    const below = lint([{ ...textSpec("rgb(0, 0, 0)"), box: [10, 300, 50, 20] }], ["contrast"], {
      paint: painted([]),
    });
    expect(below).toEqual([
      {
        rule: "contrast",
        severity: "info",
        nodeId: "t",
        message: expect.stringContaining("outside"),
        data: { undecided: "outside-capture", on: "t" },
      },
    ]);
    // Partly inside: the pixels captured decide.
    expect(
      lint([{ ...textSpec("rgb(0, 0, 0)"), box: [10, 90, 50, 20] }], ["contrast"], {
        paint: painted([{ box: [10, 90, 50, 10], shown: "#000000" }]),
      }),
    ).toEqual([]);
  });

  test("transparent text painted by an ancestor's background (`background-clip: text`) cannot be decided", () => {
    const findings = lint(
      [
        { id: "title", box: [0, 0, 200, 100], styles: { "background-clip": "text" } },
        { ...textSpec("rgba(0, 0, 0, 0)"), parent: "title" },
      ],
      ["contrast"],
    );
    expect(findings.map((each) => [each.nodeId, each.data])).toEqual([
      ["t", { undecided: "background-clip-text", on: "title" }],
    ]);
  });

  test("invisible text, or text faded to nothing: no contrast to judge (invisible-text says so)", () => {
    expect(lint([textSpec("rgba(0, 0, 0, 0)")], ["contrast"])).toEqual([]);
    const faded = lint(
      [
        { id: "card", box: [0, 0, 200, 100], styles: { opacity: "0" } },
        { ...textSpec("rgb(255, 255, 255)"), parent: "card" },
      ],
      ["contrast"],
    );
    expect(faded).toEqual([]);
  });

  test("cannot decide on an unreadable color, a text painted by its background, translucent text over its own image, or no capture", () => {
    expect(causes(textSpec("color(display-p3 0 0 0)"))).toEqual([["info", "color-format"]]);
    expect(causes(textSpec("rgba(0, 0, 0, 0)", { "background-clip": "text" }))).toEqual([
      ["info", "background-clip-text"],
    ]);
    expect(
      causes(textSpec("rgba(0, 0, 0, 0.5)", { "background-image": "linear-gradient(red, blue)" })),
    ).toEqual([["info", "background-image"]]);
    expect(causes(textSpec("rgb(0, 0, 0)"), null)).toEqual([["info", "not-captured"]]);
  });

  test("only Text nodes with text, rendered and visible, are checked", () => {
    const findings = lint(
      [
        { id: "empty", text: " ", box: [0, 0, 10, 10], styles: { color: "rgb(255, 255, 255)" } },
        { id: "gone", text: "x", box: null },
        {
          id: "unseen",
          text: "x",
          box: [0, 20, 10, 10],
          styles: { color: "rgb(255, 255, 255)", visibility: "hidden" },
        },
        { id: "frame", box: [0, 40, 10, 10], styles: { color: "rgb(255, 255, 255)" } },
      ],
      ["contrast"],
    );
    expect(findings).toEqual([]);
  });
});

describe("invisible-text", () => {
  test("text of a transparent color paints nothing: a warning (#119)", () => {
    expect(lint([textSpec("rgba(0, 0, 0, 0)")], ["invisible-text"])).toEqual([
      {
        rule: "invisible-text",
        severity: "warning",
        nodeId: "t",
        message: expect.stringContaining("transparent"),
        data: { cause: "transparent", on: "t" },
      },
    ]);
    // A shadow of no color shows nothing either.
    const shadowless = textSpec("rgba(0, 0, 0, 0)", {
      "text-shadow": "rgba(0, 0, 0, 0) 1px 1px 2px",
    });
    expect(ids(lint([shadowless], ["invisible-text"]))).toEqual(["t"]);
  });

  test("text faded to nothing, by itself or an ancestor: a warning naming what fades it", () => {
    const faded = lint(
      [
        { id: "card", box: [0, 0, 200, 100], styles: { opacity: "0" } },
        { ...textSpec("rgb(0, 0, 0)"), parent: "card" },
      ],
      ["invisible-text"],
    );
    expect(faded.map(({ nodeId, severity, data }) => [nodeId, severity, data])).toEqual([
      ["t", "warning", { cause: "faded", on: "card" }],
    ]);
    const filtered = lint([textSpec("rgb(0, 0, 0)", { filter: "opacity(0)" })], ["invisible-text"]);
    expect(filtered.map(({ data }) => data)).toEqual([{ cause: "faded", on: "t" }]);
  });

  test("glyphs something else paints are not invisible: a background clipped to them, a shadow, a part's own color", () => {
    const transparent = "rgba(0, 0, 0, 0)";
    expect(
      lint([textSpec(transparent, { "background-clip": "text" })], ["invisible-text"]),
    ).toEqual([]);
    const clipped = lint(
      [
        { id: "title", box: [0, 0, 200, 100], styles: { "background-clip": "text" } },
        { ...textSpec(transparent), parent: "title" },
      ],
      ["invisible-text"],
    );
    expect(clipped).toEqual([]);
    const shadowed = textSpec(transparent, { "text-shadow": "rgb(0, 0, 0) 0px 0px 4px" });
    expect(lint([shadowed], ["invisible-text"])).toEqual([]);
    const outlined = (color: string) =>
      textSpec(transparent, {
        "-webkit-text-stroke-width": "1px",
        "-webkit-text-stroke-color": color,
      });
    expect(lint([outlined("rgb(0, 0, 0)")], ["invisible-text"])).toEqual([]);
    expect(ids(lint([outlined(transparent)], ["invisible-text"]))).toEqual(["t"]);
    expect(lint([{ ...textSpec(transparent), partsPainted: true }], ["invisible-text"])).toEqual(
      [],
    );
    // Translucent, or a visible text: it shows.
    expect(lint([textSpec("rgba(0, 0, 0, 0.3)")], ["invisible-text"])).toEqual([]);
    expect(lint([textSpec("rgb(0, 0, 0)", { opacity: "0.2" })], ["invisible-text"])).toEqual([]);
  });

  test("hidden, empty, unrendered or out-of-scope text is left out", () => {
    const transparent = { color: "rgba(0, 0, 0, 0)" };
    const findings = lint(
      [
        { id: "empty", text: " ", styles: transparent },
        { id: "gone", text: "x", box: null, styles: transparent },
        { id: "unseen", text: "x", styles: { ...transparent, visibility: "hidden" } },
        { id: "frame", styles: transparent },
        { id: "other", text: "x", styles: transparent },
      ],
      ["invisible-text"],
      { scope: ["board", "empty", "gone", "unseen", "frame"] },
    );
    expect(findings).toEqual([]);
  });
});

describe("invisible-text and contrast together", () => {
  const transparent = "rgba(0, 0, 0, 0)";
  test("a background clipped to the text in several layers (`text, text`) still paints it", () => {
    const own = textSpec(transparent, { "background-clip": "text, text" });
    expect(lint([own], ["contrast", "invisible-text"]).map((each) => each.data)).toEqual([
      { undecided: "background-clip-text", on: "t" },
    ]);
    const inherited = lint(
      [
        { id: "title", box: [0, 0, 200, 100], styles: { "background-clip": "border-box, text" } },
        { ...textSpec(transparent), parent: "title" },
      ],
      ["contrast", "invisible-text"],
    );
    expect(inherited.map((each) => each.data)).toEqual([
      { undecided: "background-clip-text", on: "title" },
    ]);
  });

  test("text faded to nothing is invisible text only: contrast says nothing of it", () => {
    for (const styles of <Record<string, string>[]>[
      { color: transparent, "background-clip": "text" },
      { color: "color(display-p3 0 0 0)" },
    ]) {
      const findings = lint(
        [
          { id: "card", box: [0, 0, 200, 100], styles: { opacity: "0" } },
          { ...textSpec("rgb(0, 0, 0)", styles), parent: "card" },
        ],
        ["contrast", "invisible-text"],
      );
      expect(findings.map(({ rule, data }) => [rule, data])).toEqual([
        ["invisible-text", { cause: "faded", on: "card" }],
      ]);
    }
  });

  test("text in a box of no height still paints its glyphs: it is checked", () => {
    const flat = {
      ...textSpec(transparent),
      box: [10, 10, 100, 0] as [number, number, number, number],
    };
    expect(lint([flat], ["invisible-text"]).map((each) => each.data)).toEqual([
      { cause: "transparent", on: "t" },
    ]);
  });
});

describe("outside-artboard", () => {
  test("a node past the right edge: a warning with how far", () => {
    expect(lint([{ id: "n", box: [380, 10, 20, 20] }], ["outside-artboard"])).toEqual([
      {
        rule: "outside-artboard",
        severity: "warning",
        nodeId: "n",
        message: expect.stringContaining("10 px past the right edge"),
        data: { right: 10 },
      },
    ]);
  });

  test("a node inside: nothing", () => {
    expect(lint([{ id: "n", box: [370, 0, 20, 844] }], ["outside-artboard"])).toEqual([]);
  });

  test(`at the threshold: ${OUTSIDE_ARTBOARD_PX} px past an edge is inside, 1 px is outside`, () => {
    expect(
      lint([{ id: "n", box: [-OUTSIDE_ARTBOARD_PX, 0, 20, 20] }], ["outside-artboard"]),
    ).toEqual([]);
    const out = lint([{ id: "n", box: [-1, 830, 20, 15] }], ["outside-artboard"]);
    expect(out.map((each) => each.data)).toEqual([{ left: 1, bottom: 1 }]);
  });

  test("only the outermost node is reported, and a clipping ancestor inside the artboard hides it", () => {
    const findings = lint(
      [
        { id: "row", box: [0, 0, 600, 40] },
        { id: "cell", parent: "row", box: [400, 0, 200, 40] },
        { id: "rail", box: [0, 100, 390, 40], styles: { "overflow-x": "hidden" } },
        { id: "slide", parent: "rail", box: [300, 100, 200, 40] },
      ],
      ["outside-artboard"],
    );
    expect(ids(findings)).toEqual(["row"]);
  });

  test("a clipping ancestor an absolutely positioned node escapes does not hide it", () => {
    const findings = lint(
      [
        { id: "rail", box: [0, 100, 390, 40], styles: { "overflow-x": "hidden" } },
        {
          id: "badge",
          parent: "rail",
          box: [370, 90, 40, 20],
          styles: { position: "absolute" },
        },
      ],
      ["outside-artboard"],
    );
    expect(findings.map(({ nodeId, data }) => [nodeId, data])).toEqual([["badge", { right: 20 }]]);
  });
});

/** The offsets alignment reports for two stacked siblings whose left edges are `offset` apart. */
function nearMiss(offset: number): unknown[] {
  return lint(
    [
      { id: "a", box: [10, 10, 100, 20] },
      { id: "b", box: [10 + offset, 40, 100, 20] },
    ],
    ["alignment"],
  ).map((each) => each.data.offset);
}

describe("alignment", () => {
  test("siblings whose left edges miss by 1.5 px: a warning on the later one", () => {
    const findings = lint(
      [
        { id: "a", box: [10, 10, 100, 20] },
        { id: "b", box: [11.5, 40, 120, 20] },
      ],
      ["alignment"],
    );
    expect(findings).toEqual([
      {
        rule: "alignment",
        severity: "warning",
        nodeId: "b",
        message: expect.stringContaining("left of `b` misses that of its sibling `a` by 1.5 px"),
        data: { other: "a", direction: "horizontal", edge: "left", offset: 1.5 },
      },
    ]);
  });

  test("siblings aligned on one edge, or far apart: nothing", () => {
    const findings = lint(
      [
        // Left edges equal, right edges 1 px apart: aligned on the left.
        { id: "a", box: [10, 10, 100, 20] },
        { id: "b", box: [10, 40, 101, 20] },
        // Side by side in a row, tops equal.
        { id: "c", box: [200, 10, 50, 21] },
      ],
      ["alignment"],
    );
    expect(findings).toEqual([]);
  });

  test(`at the threshold: ${NEAR_MISS_PX} px is a near miss, 2.5 is apart, 0.5 is aligned`, () => {
    expect(nearMiss(NEAR_MISS_PX)).toEqual([2]);
    expect(nearMiss(2.5)).toEqual([]);
    expect(nearMiss(0.5)).toEqual([]);
  });

  test("one finding per node and direction, against its nearest miss: linear in the siblings", () => {
    // A column whose left edges alternate 1.5 px apart: each row misses half the others.
    const rows = Array.from({ length: 6 }, (_, i): Spec => ({
      id: `r${i}`,
      box: [10 + (i % 2) * 1.5, 10 + i * 30, 100 + i * 7, 20],
    }));
    const findings = lint(rows, ["alignment"]);
    expect(findings.map(({ nodeId, data }) => [nodeId, data.direction, data.offset])).toEqual(
      ["r1", "r2", "r3", "r4", "r5"].map((id) => [id, "horizontal", 1.5]),
    );
    expect(findings[0]?.data.other).toBe("r0");
  });

  test("inline boxes, nodes without area and nodes out of scope are left out", () => {
    const findings = lint(
      [
        { id: "a", box: [10, 10, 100, 20], styles: { display: "inline" } },
        { id: "b", box: [11, 40, 100, 20] },
        { id: "c", box: [12, 70, 0, 20] },
        { id: "d", box: [12, 100, 100, 20] },
      ],
      ["alignment"],
      { scope: ["board", "a", "b", "c"] },
    );
    expect(findings).toEqual([]);
  });
});

/**
 * What alignment reports of a title and a count side by side in `row`, the bottoms of their boxes
 * 1.5 px apart, as `[direction, edge]`.
 */
function titleAndCount(
  row: Record<string, string>,
  title: Record<string, string> = {},
  count: Record<string, string> = title,
  countX = 120,
): unknown[] {
  return lint(
    [
      { id: "row", box: [0, 0, 300, 28], styles: { display: "flex", ...row } },
      { id: "title", parent: "row", text: "Orders", box: [0, 0, 80, 28], styles: title },
      { id: "count", parent: "row", text: "12", box: [countX, 8, 20, 18.5], styles: count },
    ],
    ["alignment"],
  ).map(({ data }) => [data.direction, data.edge]);
}

describe("alignment in a row aligned on its baselines (#207)", () => {
  const MISS = [["vertical", "bottom"]];
  const BASELINE = { "align-items": "baseline" };

  test("its children are not compared vertically, by `align-items` or their own `align-self`", () => {
    expect(titleAndCount(BASELINE)).toEqual([]);
    expect(titleAndCount({ ...BASELINE, display: "inline-flex" })).toEqual([]);
    expect(titleAndCount({ ...BASELINE, "flex-direction": "row-reverse" })).toEqual([]);
    expect(titleAndCount({ "align-items": "last baseline" })).toEqual([]);
    expect(titleAndCount({}, { "align-self": "baseline" })).toEqual([]);
    expect(titleAndCount(BASELINE, {}, { "align-self": "baseline" })).toEqual([]);
  });

  test("a row aligned otherwise still reports its miss", () => {
    for (const value of ["flex-end", "center", "normal"]) {
      expect(titleAndCount({ "align-items": value })).toEqual(MISS);
    }
  });

  test("a child not on the shared baseline is compared: its own `align-self`, or out of the flow", () => {
    expect(titleAndCount(BASELINE, {}, { "align-self": "flex-end" })).toEqual(MISS);
    expect(titleAndCount({}, {}, { "align-self": "baseline" })).toEqual(MISS);
    expect(titleAndCount(BASELINE, {}, { "align-self": "last baseline" })).toEqual(MISS);
    expect(titleAndCount(BASELINE, {}, { position: "absolute" })).toEqual(MISS);
  });

  test("a child with a vertical `auto` margin is compared: the margin places it, not the baseline", () => {
    const findings = lint(
      [
        { id: "row", box: [0, 0, 300, 30], styles: { display: "flex", ...BASELINE } },
        { id: "first", parent: "row", box: [0, 0, 80, 28] },
        { id: "pushed", parent: "row", box: [120, 2, 80, 28], autoMargin: true },
      ],
      ["alignment"],
    );
    expect(findings.map(({ nodeId, data }) => [nodeId, data.edge, data.offset])).toEqual([
      ["pushed", "top", 2],
    ]);
  });

  test("only a flex row aligns its children so: a column or a block does not", () => {
    expect(titleAndCount({ ...BASELINE, "flex-direction": "column" })).toEqual(MISS);
    expect(titleAndCount({ ...BASELINE, display: "block" })).toEqual(MISS);
  });

  test("the horizontal direction is still compared", () => {
    expect(titleAndCount(BASELINE, {}, {}, 1.5)).toEqual([["horizontal", "left"]]);
  });

  test("a child off the baseline is compared with those on it, which are not with each other", () => {
    const findings = lint(
      [
        { id: "row", box: [0, 0, 300, 28], styles: { display: "flex", ...BASELINE } },
        { id: "title", parent: "row", box: [0, 0, 80, 28] },
        { id: "count", parent: "row", box: [120, 8, 20, 18.5] },
        {
          id: "icon",
          parent: "row",
          box: [160, 15, 12, 12],
          styles: { "align-self": "flex-end" },
        },
      ],
      ["alignment"],
    );
    expect(findings.map(({ nodeId, data }) => [nodeId, data.other, data.edge])).toEqual([
      ["icon", "title", "bottom"],
    ]);
  });
});

/** A node of `tag`, at `box`. */
const targetSpec = (tag: string, box: [number, number, number, number], styles = {}): Spec => ({
  id: "t",
  tag,
  box,
  styles,
});

/** The tap targets reported in `p` holding Text `s` (as `sibling` changes it) and link `terms`. */
function beside(sibling: Partial<Spec>): string[] {
  return ids(
    lint(
      [
        { id: "p", box: [0, 0, 300, 20] },
        { id: "s", parent: "p", text: "Read the ", box: [0, 0, 60, 20], ...sibling },
        {
          id: "terms",
          parent: "p",
          tag: "a",
          text: "terms",
          box: [60, 0, 40, 20],
          styles: { display: "inline" },
        },
      ],
      ["tap-target"],
    ),
  );
}

describe("tap-target", () => {
  test("a button 43 px tall: a warning with its size", () => {
    expect(lint([targetSpec("button", [0, 0, 120, 43])], ["tap-target"])).toEqual([
      {
        rule: "tap-target",
        severity: "warning",
        nodeId: "t",
        message: expect.stringContaining("120×43 px"),
        data: { width: 120, height: 43, minimum: MIN_TAP_TARGET_PX },
      },
    ]);
  });

  test("a button of 44×44 (the threshold) or larger, and a div of any size: nothing", () => {
    expect(lint([targetSpec("button", [0, 0, 44, 44])], ["tap-target"])).toEqual([]);
    expect(lint([targetSpec("div", [0, 0, 10, 10])], ["tap-target"])).toEqual([]);
  });

  test("an `a` is a target too, unless it is inline in a sentence", () => {
    expect(
      ids(lint([targetSpec("a", [0, 0, 100, 20], { display: "block" })], ["tap-target"])),
    ).toEqual(["t"]);
    const sentence = lint(
      [
        { id: "p", box: [0, 0, 300, 20] },
        {
          id: "before",
          parent: "p",
          text: "Read the ",
          box: [0, 0, 60, 20],
          styles: { display: "inline" },
        },
        {
          id: "link",
          parent: "p",
          tag: "a",
          text: "terms",
          box: [60, 0, 40, 20],
          styles: { display: "inline" },
        },
      ],
      ["tap-target"],
    );
    expect(sentence).toEqual([]);
  });

  test("the sentence must hold visible text: other links, hidden, empty or block text do not make one", () => {
    expect(beside({ styles: { display: "inline" } })).toEqual([]);
    expect(beside({ tag: "a", styles: { display: "inline" } })).toEqual(["s", "terms"]);
    expect(beside({ tag: "button", styles: { display: "inline" } })).toEqual(["s", "terms"]);
    expect(beside({ box: null })).toEqual(["terms"]);
    expect(beside({ styles: { display: "inline", visibility: "hidden" } })).toEqual(["terms"]);
    expect(beside({ text: " ", styles: { display: "inline" } })).toEqual(["terms"]);
    expect(beside({ styles: { display: "block" } })).toEqual(["terms"]);
    // Faded to nothing, or of a transparent color: not seen.
    expect(beside({ styles: { display: "inline", opacity: "0" } })).toEqual(["terms"]);
    expect(beside({ styles: { display: "inline", color: "rgba(0, 0, 0, 0)" } })).toEqual(["terms"]);
    expect(beside({ styles: { display: "inline", filter: "opacity(0)" } })).toEqual(["terms"]);
  });
});

/** An Image of `HASH` at `box`. */
const imageSpec = (box: Spec["box"] = [0, 0, 10, 10]): Spec => ({
  id: "photo",
  type: "Image",
  src: `asset://${HASH}`,
  box,
});

describe("missing-image", () => {
  test("an Image whose asset is not in the library: an error, rendered or not", () => {
    expect(lint([imageSpec()], ["missing-image"])).toEqual([
      {
        rule: "missing-image",
        severity: "error",
        nodeId: "photo",
        message: expect.stringContaining("not in the library"),
        data: { src: `asset://${HASH}` },
      },
    ]);
    expect(ids(lint([imageSpec(null)], ["missing-image"]))).toEqual(["photo"]);
  });

  test("an Image the library holds: nothing", () => {
    expect(lint([imageSpec()], ["missing-image"], { assets: [HASH] })).toEqual([]);
  });

  test("a background image not in the library: an error naming the property", () => {
    const other = "cd".repeat(32);
    const card: Spec = { id: "card", backgrounds: [`asset://${HASH}`, `asset://${other}`] };
    expect(lint([card], ["missing-image"], { assets: [HASH] })).toEqual([
      {
        rule: "missing-image",
        severity: "error",
        nodeId: "card",
        message: expect.stringContaining("background image"),
        data: { src: `asset://${other}`, property: "background-image" },
      },
    ]);
    expect(lint([card], ["missing-image"], { assets: [HASH, other] })).toEqual([]);
  });
});

describe("missing-font", () => {
  const title: Spec = { id: "title", text: "Hi", font: "Inter" };
  const body: Spec = { id: "body", text: "Yo", font: "Lora", box: null };

  test("a node whose family is missing: a warning where it is set, rendered or not", () => {
    expect(lint([title, body], ["missing-font"], { missingFonts: ["inter", "lora"] })).toEqual([
      {
        rule: "missing-font",
        severity: "warning",
        nodeId: "title",
        message: expect.stringContaining("neither installed nor downloaded"),
        data: { family: "Inter" },
      },
      {
        rule: "missing-font",
        severity: "warning",
        nodeId: "body",
        message: expect.stringContaining("add_google_font"),
        data: { family: "Lora" },
      },
    ]);
  });

  test("each missing family of a text, its own or a part's, is a warning", () => {
    const rich: Spec = { id: "rich", text: "Hi", font: "Inter", fonts: ["Lora"] };
    expect(
      lint([rich], ["missing-font"], { missingFonts: ["inter", "lora"] }).map(({ data }) => data),
    ).toEqual([{ family: "Inter" }, { family: "Lora" }]);
  });

  test("a family there is, a node out of scope, or no font check: nothing", () => {
    expect(
      lint([title, body], ["missing-font"], { missingFonts: ["lora"], scope: ["title"] }),
    ).toEqual([]);
    expect(lint([title], ["missing-font"])).toEqual([]);
    // A node that inherits the family is not reported again.
    const child: Spec = { id: "child", parent: "title", text: "x" };
    expect(ids(lint([title, child], ["missing-font"], { missingFonts: ["inter"] }))).toEqual([
      "title",
    ]);
  });
});

describe("runLint", () => {
  test("every rule by default; findings in document order, then in rule order; only in scope", () => {
    const specs: Spec[] = [
      { id: "a", tag: "button", box: [380, 0, 20, 20] },
      {
        id: "b",
        text: "x",
        box: [0, 100, 50, 20],
        scroll: [60, 20],
        styles: { color: "rgb(200, 200, 200)" },
      },
      { id: "c", type: "Image", src: `asset://${HASH}`, box: [0, 200, 10, 10] },
    ];
    const findings = lint(specs, [
      "overflow",
      "contrast",
      "outside-artboard",
      "alignment",
      "tap-target",
      "missing-image",
    ]);
    expect(findings.map(({ nodeId, rule }) => `${nodeId} ${rule}`)).toEqual([
      "a outside-artboard",
      "a tap-target",
      "b overflow",
      "b contrast",
      "c missing-image",
    ]);
    const scoped = lint(specs, ["overflow", "missing-image"], { scope: ["c"] });
    expect(ids(scoped)).toEqual(["c"]);
  });
});

describe("colors", () => {
  test("Chrome's computed forms are read; anything else is not", () => {
    expect(parseComputedColor("rgb(255, 0, 0)")).toEqual({ r: 1, g: 0, b: 0, a: 1 });
    expect(parseComputedColor("rgba(0, 0, 255, 0.5)")).toEqual({ r: 0, g: 0, b: 1, a: 0.5 });
    expect(parseComputedColor("transparent")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    const white = parseComputedColor("oklch(1 0 0)");
    expect([white?.r, white?.g, white?.b].map((c) => Math.round((c ?? 0) * 255))).toEqual([
      255, 255, 255,
    ]);
    const red = parseComputedColor("oklab(0.628 0.2249 0.1258 / 0.25)");
    expect([red?.r, red?.g, red?.b].map((c) => Math.round((c ?? 0) * 255))).toEqual([255, 0, 0]);
    expect(red?.a).toBe(0.25);
    expect(parseComputedColor("oklch(62.8% 0.2577 29.23)")).toBeDefined();
    for (const value of [
      "color(display-p3 1 0 0)",
      "color(srgb 1 0)",
      "rgb(1, 2)",
      "red",
      "",
      "rgb(a, b, c)",
    ]) {
      expect([value, parseComputedColor(value)]).toEqual([value, undefined]);
    }
  });

  test("what a `color-mix()` computes to is read, clipped to sRGB (#126)", () => {
    expect(parseComputedColor("color(srgb 0.875 0.625 0 / 0.5)")).toEqual({
      r: 0.875,
      g: 0.625,
      b: 0,
      a: 0.5,
    });
    expect(parseComputedColor("color(srgb 1.2 -0.1 none)")).toEqual({ r: 1, g: 0, b: 0, a: 1 });
    const gray = parseComputedColor("color(srgb-linear 0.2140 0.2140 0.2140)");
    expect(gray === undefined ? undefined : toHex(gray)).toBe("#7f7f7f");
  });

  test("the WCAG contrast ratio: 21 for black on white, 1 for a color on itself", () => {
    const black = { r: 0, g: 0, b: 0, a: 1 };
    const white = { r: 1, g: 1, b: 1, a: 1 };
    expect(contrastRatio(black, white)).toBe(21);
    expect(contrastRatio(white, black)).toBe(21);
    expect(contrastRatio(white, white)).toBe(1);
  });
});

test("the measured properties are longhands of the supported list", () => {
  expect(LINT_PROPERTIES.filter((property) => !isMvpProperty(property))).toEqual([]);
});

test("withArtboardWidth changes a copy only, and frees the width from min-width and max-width", () => {
  const doc = createDocument();
  doc.nodes.b = {
    type: "Frame",
    tag: "div",
    name: "Board",
    styles: { width: "390px", "min-width": "300px", "max-width": "400px", height: "844px" },
    hidden: false,
    locked: false,
  };
  doc.relations.b = { parent: "page", sortKey: "a0" };
  const before = serializeDocument(doc);
  const wide = withArtboardWidth(doc, "b", 1440);
  expect(wide.nodes.b?.styles).toEqual({ width: "1440px", height: "844px" });
  expect(serializeDocument(doc)).toBe(before);
});

test("contrastPages: copies only, every text taken away, each in scope filled as its glyphs show", () => {
  const doc = createDocument();
  const text = (id: string, styles: Record<string, string>) => {
    doc.nodes[id] = {
      type: "Text",
      tag: "p",
      name: id,
      text: id,
      styles,
      hidden: false,
      locked: false,
    };
    doc.relations[id] = { parent: "page", sortKey: `a${id}` };
  };
  text("t", { color: "var(--ink)", "text-shadow": "0 0 4px red", "border-top-left-radius": "8px" });
  text("u", { color: "red" });
  const before = serializeDocument(doc);
  const pages = contrastPages(
    doc,
    [
      measuredText("t", "rgba(0, 0, 0, 0.5)", "rgb(0, 0, 255)"),
      measuredText("u", "rgb(255, 0, 0)", "rgba(0, 0, 0, 0)"),
    ],
    new Set(["t"]),
  );
  const SQUARE = {
    "clip-path": "none",
    "border-top-left-radius": "0px",
    "border-top-right-radius": "0px",
    "border-bottom-right-radius": "0px",
    "border-bottom-left-radius": "0px",
  };
  const hidden = {
    color: "rgba(0, 0, 0, 0)",
    "text-shadow": "none",
    "text-decoration-color": "rgba(0, 0, 0, 0)",
    "-webkit-text-stroke-width": "0px",
  };
  // Each keeps the background Chrome computed, even one of `currentColor`, now transparent.
  expect(pages.background.nodes.u?.styles).toEqual({
    ...hidden,
    "background-color": "rgba(0, 0, 0, 0)",
  });
  // Half-black over blue, as a pixel of the glyphs shows it; `u` is out of scope: taken away only.
  // Square in both: the rounded corners of its box hold no glyph, and would show nothing of it.
  expect(pages.background.nodes.t?.styles).toEqual({
    ...hidden,
    "background-color": "rgba(0, 0, 255, 1)",
    ...SQUARE,
  });
  expect(pages.text.nodes.t?.styles).toEqual({
    ...hidden,
    "background-color": "rgba(0, 0, 128, 1)",
    "background-image": "none",
    ...SQUARE,
  });
  expect(pages.text.nodes.u?.styles).toEqual({
    ...hidden,
    "background-color": "rgba(0, 0, 0, 0)",
  });
  expect(serializeDocument(doc)).toBe(before);
});

/** A finding of `groupFindings`'s tests. */
const found = (
  nodeId: string,
  message: string,
  data: Record<string, unknown> = {},
  rule: LintRule = "missing-font",
): LintFinding => ({ rule, severity: "warning", nodeId, message, data });

describe("groupFindings (#129)", () => {
  test("findings alike but for their node are one, with every node, in order", () => {
    const of = (id: string) =>
      found(id, `The font family \`X\` of \`${id}\` is neither installed nor downloaded.`, {
        family: "X",
      });
    expect(groupFindings([of("a"), found("b", "Other."), of("c"), of("d")])).toEqual([
      {
        rule: "missing-font",
        severity: "warning",
        nodeIds: ["a", "c", "d"],
        message:
          "The font family `X` of `a` is neither installed nor downloaded. The same on 2 other " +
          "nodes: `nodeIds`.",
        data: { family: "X" },
      },
      { rule: "missing-font", severity: "warning", nodeIds: ["b"], message: "Other.", data: {} },
    ]);
  });

  test("the node's own ID in `data` counts as the node; other values must be equal", () => {
    const faded = (id: string, on: string) =>
      found(
        id,
        `The text of \`${id}\` shows nothing.`,
        { cause: "transparent", on },
        "invisible-text",
      );
    expect(
      groupFindings([faded("a", "a"), faded("b", "b"), faded("c", "p")]).map(
        (each) => each.nodeIds,
      ),
    ).toEqual([["a", "b"], ["c"]]);
    expect(
      groupFindings([
        found("a", "`a` is 10×10 px.", { width: 10 }, "tap-target"),
        found("b", "`b` is 12×10 px.", { width: 12 }, "tap-target"),
      ]).map((each) => each.nodeIds),
    ).toEqual([["a"], ["b"]]);
  });

  test("the same finding twice on one node lists the node once", () => {
    // Two background layers of the same missing image.
    const card: Spec = { id: "card", backgrounds: [`asset://${HASH}`, `asset://${HASH}`] };
    const [grouped, ...rest] = groupFindings(lint([card], ["missing-image"]));
    expect(rest).toEqual([]);
    expect(grouped?.nodeIds).toEqual(["card"]);
    expect(grouped?.message).not.toContain("other node");
  });

  test("a rule or a severity apart is a finding apart", () => {
    const one = found("a", "`a`.");
    expect(
      groupFindings([one, { ...one, nodeId: "b", message: "`b`.", severity: "error" }]),
    ).toHaveLength(2);
  });

  test("an ID that is part of another word is left as it is", () => {
    // `a` inside `ab` is not the node `a`: the messages differ.
    expect(
      groupFindings([found("a", "`a` and `ab`."), found("b", "`b` and `ab`.")]).map(
        (each) => each.nodeIds,
      ),
    ).toEqual([["a", "b"]]);
    expect(
      groupFindings([found("a", "`a` near `ab`."), found("ab", "`ab` near `ab`.")]).map(
        (each) => each.nodeIds,
      ),
    ).toEqual([["a"], ["ab"]]);
  });
});
