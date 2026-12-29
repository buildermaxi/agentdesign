import type { Connection } from "./connection.ts";
import {
  ALIGNED_PX,
  CONTRAST_EDGE_SHARE,
  DEFAULT_BREAKPOINTS,
  GLYPH_OVERFLOW,
  LARGE_BOLD_TEXT_PX,
  LARGE_TEXT_PX,
  LINT_RULES,
  MAX_BREAKPOINT_WIDTH,
  MAX_BREAKPOINTS,
  MAX_LINT_FINDINGS,
  MIN_CONTRAST,
  MIN_CONTRAST_LARGE,
  MIN_TAP_TARGET_PX,
  NEAR_MISS_PX,
  OUTSIDE_ARTBOARD_PX,
  type UndecidedCause,
} from "./lint.ts";
import { INHERITED_TEXT_PROPERTIES, RARE_TEXT_PROPERTIES } from "./measure.ts";

/**
 * The guide's `lint` topic (#204): what each rule checks, with its thresholds read from `lint.ts`,
 * and what the other tools that measure a design answer. Their descriptions point here.
 */

/** What each rule reports. Typed by rule, so a new rule cannot go without its line. */
const RULES: Record<(typeof LINT_RULES)[number], string> = {
  overflow:
    "content larger than its box (scrollWidth over clientWidth, or the height), on the deepest " +
    "node it starts from. An `error` when something cuts it (`data.clippedBy`, the node or an " +
    "ancestor that clips it), a `warning` when it spills out, or when the text's own ellipsis is " +
    "the only cut. Left out: the artboard itself (see `outside-artboard`), a clip that cuts no " +
    "text (a crop), and glyphs that pass a tight line height by less than " +
    `${GLYPH_OVERFLOW} of the font size.`,
  contrast:
    `a text whose WCAG contrast ratio with what Chrome paints behind it is under ${MIN_CONTRAST}:1, ` +
    `or ${MIN_CONTRAST_LARGE}:1 for large text (at least ${LARGE_TEXT_PX} px, or ` +
    `${Math.round(LARGE_BOLD_TEXT_PX * 100) / 100} px and bold). It is read from pixels, so ` +
    "overlays, images and filters count: each pixel of the text's box gives a ratio, the " +
    `${CONTRAST_EDGE_SHARE * 100}% at each end are left out as edges, and the rest must all pass, ` +
    "or all fail.",
  "invisible-text":
    "a text whose glyphs paint nothing, a `warning`: its color is transparent, with no " +
    "`background-clip: text`, shadow or stroke to paint them, or it is faded to nothing by `opacity: 0` " +
    "or `filter: opacity(0)`, on it or an ancestor.",
  "outside-artboard": `a node whose box passes an edge of its artboard by more than ${OUTSIDE_ARTBOARD_PX} px.`,
  alignment:
    `two siblings whose edges or centers miss each other by more than ${ALIGNED_PX} px and at ` +
    `most ${NEAR_MISS_PX} px: once per node and direction, against its nearest miss. ` +
    "The children of a flex row aligned on one baseline (`align-items: baseline`, or their own " +
    "`align-self`) are not compared vertically.",
  "tap-target":
    `a \`button\` or an \`a\` smaller than ${MIN_TAP_TARGET_PX} × ${MIN_TAP_TARGET_PX} px. One ` +
    "inline next to visible text is exempt.",
  "missing-image": "an Image or a `background-image` whose asset is not in the library.",
  "missing-font":
    "a node whose `font-family` means a family (its first one that is not generic) neither " +
    "installed nor downloaded.",
};

/** Why `contrast` could not decide. Typed by cause, as `RULES` is by rule. */
const UNDECIDED: Record<UndecidedCause, string> = {
  "varied-background":
    "the ratios fall on both sides of the threshold, over a gradient or an image.",
  "background-clip-text": "a background paints the glyphs.",
  "background-image": "a translucent text over its own gradient or image.",
  "text-stroke": "a stroke outlines the glyphs in another color.",
  "color-format": "Chrome's color for the text cannot be read.",
  filter: "a blur or a drop shadow, on the text or an ancestor, spreads the glyphs.",
  transform: "the text, or an ancestor, is turned or skewed.",
  "inset-shadow": "a shadow lies between its background and its glyphs.",
  overlap: "a later node lies over its box.",
  "outside-capture": "its box is outside the artboard.",
  "not-captured": "the artboard is too large to capture.",
};

/** The end of `missing-font`: its first sentence is for a caller who can ask why. */
const fontDownloads = (asks: boolean) =>
  (asks
    ? " When it is a Google Fonts family, its download failed: add_google_font says why."
    : "") + " One still being downloaded is not missing.";

export function lintTopic({ writes, services }: Connection): string[] {
  return [
    "# What lint checks",
    "lint renders the node's artboard away from the user's screen, in Chrome, and measures it: " +
      "each rule reads that measurement, never the styles as written.",
    "",
    "## Findings",
    "- `error` is broken, `warning` probably a mistake, `info` something a rule could not decide.",
    "- `data` holds the numbers. Findings alike but for their node are one, whose `nodeIds` lists " +
      `every node in document order. At most ${MAX_LINT_FINDINGS} come back: \`total\` counts them ` +
      "all, and `cut` is true when some were left out. `rules` runs a few rules only.",
    '- `minSeverity: "error"` lists what is broken first, `"warning"` leaves the undecided out. ' +
      "`filtered` then counts, by severity, the findings left out, which `total` does not.",
    "- `notChecked` names the rules this server cannot check: nothing is known of them.",
    "- `mode` checks the design with a token mode's values: run it in each one, for contrast.",
    "- It fails with `not-rendered` when the node or an ancestor is hidden.",
    "",
    "## Rules",
    ...LINT_RULES.map((rule) => {
      const more = rule === "missing-font" ? fontDownloads(writes && services.has("fonts")) : "";
      return `- \`${rule}\`: ${RULES[rule]}${more}`;
    }),
    "",
    "## Undecided",
    "`contrast` says why in `data.undecided`, and the node it comes from in `data.on`: judge the " +
      "text from a screenshot.",
    ...Object.entries(UNDECIDED).map(([cause, why]) => `- \`${cause}\`: ${why}`),
    "",
    "## The other tools that measure",
    "- **get_computed_styles**: `box` is the border box, as getBoundingClientRect gives it, " +
      "relative to the node's artboard. `overflows` is true when the content is larger than the " +
      "box, clipped or not. `offsetBox` is the same box, the node's own transform included, counted " +
      "from the corner `left` and `top` count from: the padding box of `containingBlock`, the nearest " +
      "ancestor that is positioned, transformed or filtered, else the artboard. It is in that " +
      "ancestor's own pixels, whatever rotates or scales it, and missing where that scales it to " +
      "nothing. An artboard has neither. A node with a `grid-column` or a `grid-row` counts its own " +
      "`left` and `top` from that grid area instead. Without `properties`, `styles` holds what the " +
      "node sets and " +
      `${INHERITED_TEXT_PROPERTIES.map((property) => `\`${property}\``).join(", ")}, and the rarer ` +
      `${RARE_TEXT_PROPERTIES.map((property) => `\`${property}\``).join(", ")} where the node or ` +
      "an ancestor sets them. A node that " +
      "cannot be measured gets `error` (`unknown-node`, or `not-rendered` when it or an ancestor " +
      "is hidden), and the others are answered. A property outside the supported list refuses " +
      "the call.",
    "- **render_breakpoints**: each width lays the artboard out as if its `width` were that many " +
      "px, its `min-width` and `max-width` set aside. " +
      `Widths go up to ${MAX_BREAKPOINT_WIDTH} px, at most ${MAX_BREAKPOINTS} in a call, ` +
      `${DEFAULT_BREAKPOINTS.join(", ")} by default. \`renderedWidth\` is larger than \`width\` ` +
      "when borders or content hold the artboard wider; `contentHeight` is the height its " +
      "content needs. A `region` outside the artboard at one width fails the call, naming it.",
    "- **get_accessibility_tree**: what Chrome ignores is left out, its children in its place, and " +
      "so are hidden nodes and a run of text its parent is already named by (a heading, a " +
      "button). An Image is decorative and left out, and an `a` is not a link. When Chrome " +
      'ignores the node asked for, the root has `role` "none" and holds what is inside it.',
  ];
}
