import type { Connection } from "./connection.ts";
import {
  DEFAULT_BREAKPOINTS,
  MAX_BREAKPOINT_WIDTH,
  MAX_BREAKPOINTS,
  MAX_LINT_FINDINGS,
} from "./lint.ts";
import { INHERITED_TEXT_PROPERTIES, RARE_TEXT_PROPERTIES } from "./measure.ts";

/** Names as a list of code. */
export const code = (items: Iterable<string>) => [...items].map((item) => `\`${item}\``).join(", ");

/**
 * The guide's `lint` topic (#204): how to read its findings, and what the other tools that measure a
 * design answer. What a rule found, with its threshold, and why it could not decide are each finding's
 * to say (#120): `lint.test.ts` reads those messages.
 */
export function lintTopic({ writes, services }: Connection): string[] {
  return [
    "# Reading lint",
    "lint measures the node in Chrome, away from the user's screen: a rule reads what is drawn, never the " +
      "styles as written. Each finding's `message` says what was measured, and against what.",
    "",
    "## Findings",
    "- `error` is broken, `warning` probably a mistake, `info` something the rule could not decide: " +
      "`data.undecided` says why, and `data.on` the node it comes from. Judge it from a screenshot.",
    `- Findings alike but for their node are one, with every node in \`nodeIds\`. At most ${MAX_LINT_FINDINGS} ` +
      "come back: `total` counts them all, and `cut` is true when some were left out.",
    '- `minSeverity` (`"error"`, `"warning"`) leaves out what is under it, counted in `filtered` and not in ' +
      "`total`. `rules` runs a few rules only.",
    "- `notChecked` names the rules this server cannot check: nothing is known of them.",
    "- `mode` checks with a token mode's values: run it in each one, for contrast.",
    ...(writes && services.has("fonts")
      ? [
          "- `missing-font` on a Google Fonts family: its download failed, and add_google_font says why.",
        ]
      : []),
    "",
    "## The other tools that measure",
    "- **get_computed_styles**: `box` is the border box, counted from the node's artboard. `offsetBox` is the " +
      "same box counted from where `left` and `top` count: the padding box of `containingBlock`, in its own " +
      "pixels. An artboard has neither. A node placed by `grid-column` or `grid-row` counts its `left` and " +
      "`top` from its grid area instead. `overflows` is true when the content is larger than the box, " +
      "clipped or not. Without `properties`, `styles` holds what the node sets and " +
      `${code(INHERITED_TEXT_PROPERTIES)}, and ${code(RARE_TEXT_PROPERTIES)} where the node or an ancestor ` +
      "sets them.",
    "- **render_breakpoints** lays the artboard out at each width, its `min-width` and `max-width` set aside: " +
      `${DEFAULT_BREAKPOINTS.join(", ")} px by default, at most ${MAX_BREAKPOINTS} widths, up to ` +
      `${MAX_BREAKPOINT_WIDTH} px. \`renderedWidth\` over \`width\` means that borders or content hold it ` +
      "wider; `contentHeight` is the height its content needs.",
    "- **get_accessibility_tree** leaves out what Chrome ignores, with its children in its place, and a text " +
      "its parent is already named by. An Image is decorative and left out, and an `a` is not a link: no " +
      'attribute is stored. A root of `role` "none" is a node Chrome ignores.',
  ];
}
