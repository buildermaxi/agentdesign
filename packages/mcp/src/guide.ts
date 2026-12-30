import {
  ALLOWED_FUNCTIONS,
  ALLOWED_KEYWORDS,
  ALLOWED_UNITS,
  CLONE_TAG,
  CLONE_TEXT_TAG,
  HISTORY_LIMIT,
  MAX_CHECKPOINTS,
  MAX_VARIANTS,
  MIX_SPACES,
  MVP_PROPERTIES,
  SHORTHANDS,
  TOKEN_SHORTHANDS,
  TOKEN_TYPES,
  URL_PROPERTY,
  WORKING_MARK_TTL_MS,
} from "@opendesign/core";
import { type Connection, FULL_CONNECTION } from "./connection.ts";
import { FONT_WAIT_MS } from "./fonts.ts";
import { accessTopic } from "./guide-access.ts";
import { codeTopic } from "./guide-code.ts";
import { importTopic } from "./guide-import.ts";
import { code, lintTopic } from "./guide-lint.ts";
import { HOW_TO_LOOK, HOW_TO_READ, readingWorkflow } from "./guide-reading.ts";
import { TRANSACTION_IDLE_MS } from "./transactions.ts";

/**
 * The guide `get_guide` returns, in topics (#176). Without one: how to work in agentdesign, and the list
 * of the topics. An agent designs well and knows HTML and CSS: the guide holds what is particular to
 * agentdesign, and leaves out what a refusal or `lint` says where it matters (#120). So a text added here
 * is one no message can give. The lists of the `css` topic are generated from `core`, so the guide cannot
 * drift from the validator; a test reads them back, and another inserts every snippet of the guide.
 *
 * It is written for one `Connection`: a caller who may only read has a guide to inspect, and one
 * whose host lacks a service is told so where the guide would send to its tools (#20).
 */

/** The topics of `get_guide`, and what each holds. */
export const GUIDE_TOPICS = {
  workflow: "how to work here, and what a document holds",
  css: "every property, unit, function and shorthand a style may use, and how it takes a token",
  review: "how to check a design with the tools here, and what they do not see",
  lint: "how to read lint's findings, and what the other measuring tools answer",
  import:
    "porting HTML or JSX from another tool, and what insert_html does with names, clones, images " +
    "and icons",
  code: "handing a design to a codebase: what get_jsx and get_tailwind return and count on",
  access: "short: where you are connected, what you may do now, how to go on when that changed",
} as const;
export type GuideTopic = keyof typeof GUIDE_TOPICS;
export const GUIDE_TOPIC_NAMES = Object.keys(GUIDE_TOPICS) as GuideTopic[];

/** The topics of a caller who may only read, where they hold something else; `null`: none. */
const READING_TOPICS: Partial<Record<GuideTopic, string | null>> = {
  workflow: "how to inspect a design here",
  css: null,
  import: null,
};

/** The topics `connection` is served, and what each holds for it. */
export function guideTopics({ writes }: Connection): Map<GuideTopic, string> {
  const topics = new Map<GuideTopic, string>();
  for (const name of GUIDE_TOPIC_NAMES) {
    const holds = writes ? GUIDE_TOPICS[name] : (READING_TOPICS[name] ?? GUIDE_TOPICS[name]);
    if (writes || READING_TOPICS[name] !== null) topics.set(name, holds);
  }
  return topics;
}

/** The headings the tests read back. */
export const GUIDE_SECTIONS = {
  topics: "## Topics",
  requests: "## Requests from the user",
  variants: "## Exploring directions",
  properties: "## Properties",
  keywords: "## Keywords",
  shorthands: "## Shorthands",
} as const;

/** What is refused, and what to write instead, is each diagnostic's to say: `guide.test.ts` checks it. */
function supportedCss({ services }: Connection): string[] {
  return [
    "# Supported CSS",
    "Anything else is refused, and its diagnostic says what to write instead.",
    "",
    GUIDE_SECTIONS.properties,
    code(MVP_PROPERTIES),
    "",
    GUIDE_SECTIONS.keywords,
    ...Object.entries(ALLOWED_KEYWORDS).map(
      ([property, allowed]) => `- \`${property}\`: ${code(allowed)} only.`,
    ),
    "",
    "## Values",
    `- Units: ${code(ALLOWED_UNITS)}, and \`%\`. \`rem\` is 16px.`,
    `- Functions: ${code([...ALLOWED_FUNCTIONS].map((name) => `${name}()`))}. \`color-mix()\` mixes in ` +
      `${code(MIX_SPACES)}.`,
    `- \`url()\` only in \`${URL_PROPERTY}\` or \`background\`, for ` +
      (services.has("assets")
        ? "`asset://<sha256>`, as add_image returns it, or an `https` or `data:` URL, downloaded into " +
          "the library and rewritten to that."
        : "`asset://<sha256>`, an image a design here has already."),
    "",
    GUIDE_SECTIONS.shorthands,
    "Stored as longhands, which is what reads give:",
    code(SHORTHANDS),
    "",
    "## Tokens",
    `A token is one of ${code(TOKEN_TYPES)}. \`var(--name)\` is a whole value or any part of one ` +
      "(`calc(var(--s) * 2)`, `box-shadow: 0 1px 2px var(--line)`, `border-top: 1px solid " +
      "var(--line)`). No `var()` in these shorthands, whose longhands take one: " +
      `${code(SHORTHANDS.filter((name) => !TOKEN_SHORTHANDS.has(name)))}.`,
  ];
}

const FONTS_DOWNLOADED =
  "- **Fonts**: any installed family or Google Fonts family, by its name in `font-family`. One the app " +
  "lacks is downloaded by itself, and captures wait for it up to " +
  `${FONT_WAIT_MS / 1000} s. The first family of the list that is not generic is the one that counts.`;

/** On a server that has no fonts service (`folder`, `remote`). */
const FONTS_AS_THEY_ARE =
  "- **Fonts**: this server downloads none and cannot tell which it has: get_document_info gives `null` " +
  "for each, lint puts `missing-font` in `notChecked`, and a family it lacks shows the next of the list " +
  "**with no diagnostic**. Keep to those the design uses or the user names, with a generic one after, and " +
  "look at a screenshot.";

/** Which design a call is for, and where new ones go. */
function files({ references, place }: Connection): string {
  if (references) {
    return (
      "**Designs.** Several may be open at once. Pass `file`, the `opendesign://…` that " +
      "list_files, open_file or create_file returned, to every call about a design: one without is " +
      "refused (`file-required`), and it still holds once the design is renamed. No path is " +
      "taken, of your machine or of the server's. create_file makes a design in `project`, under the " +
      "`name` you give. list_files finds the one the user names (`query`), and says which is in view " +
      "(`active`), if anyone looks; open_file opens it."
    );
  }
  const folder = place?.kind === "folder";
  return (
    "**Files.** Several may be open at once, and the user may look at another than yours. " +
    "Pass `file`, the path open_file or create_file returned, to every call about a document: it " +
    "still holds once they rename or move it. Without `file`, a call with IDs reaches the only open file " +
    "holding them, and one that could mean several is refused (`file-required`). " +
    (folder
      ? "To see a file, the user opens it in their browser: opening it here shows them nothing. "
      : "Yours open in the background, each in a tab the user goes to when they want. ") +
    "list_files finds the one the user names (`query`), and open_file opens it. " +
    (folder
      ? "create_file without `path` makes one in the folder this server serves: a path outside it is " +
        "refused."
      : "create_file without `path` makes one in the user's projects folder.")
  );
}

/** Where an image comes from. */
function images({ references, services }: Connection): string {
  if (!services.has("assets")) {
    return (
      '- **Images**: `<img src="asset://…">`, only one a design here has already (`src` in get_node). ' +
      "This server adds none: draw a placeholder, and tell the user."
    );
  }
  return (
    '- **Images**: `<img src="…">` with an `https` or `data:` URL, copied into the library as ' +
    "`asset://<sha256>`. " +
    (references
      ? "A file of your machine is uploaded, as the `access` topic says."
      : "A local file goes through add_image, which returns the `src`.")
  );
}

const workflow = (connection: Connection) => [
  "## How to work",
  `1. **Read before you write.** ${HOW_TO_READ}`,
  "2. **Write one section at a time** with insert_html, and read the `diagnostics` of every write: what " +
    "was refused is left out, with the reason and what to write instead. Fix it, or tell the user.",
  "3. **Styles are inline, and nothing else**: no class, no stylesheet, no `@media`, no `:hover`. A state " +
    "(hover, pressed, an error) is its own artboard. No viewport unit, no `inherit`, no animation, no " +
    "named grid area. The `css` topic lists what a style may use.",
  "4. **Tokens** are typed CSS variables, `var(--name)`: create them first, with set_tokens. One may point " +
    "to another (`--surface: var(--brand)`). Dark mode and brands are **token modes**: add_mode copies the " +
    "first mode's values, set_tokens with `mode` changes them, and a style must be valid in every mode.",
  "5. **Name** sections, repeated items and the texts inside them with `data-od-name`: names are how you " +
    "and the user find nodes again, and how a clone changes its texts.",
  `6. **Reuse what exists.** In insert_html, \`<${CLONE_TAG} node="ID"></${CLONE_TAG}>\` copies node ID with ` +
    "all it holds. Write a repeated item once, then clone it: " +
    `\`<${CLONE_TAG} node="ID" data-od-name="Key 7">7</${CLONE_TAG}>\` when it has one text, ` +
    `\`<${CLONE_TAG} node="ID"><${CLONE_TEXT_TAG} name="Value">99%</${CLONE_TEXT_TAG}>` +
    `<${CLONE_TEXT_TAG} name="Label">uptime</${CLONE_TEXT_TAG}></${CLONE_TAG}>\` when it has several, by ` +
    "their names; `style` is merged into its root's. `copies` in the answer gives, for each copy, the " +
    "`{ sourceId, id }` of the named nodes inside it, so you can edit them without a read.",
  "7. **Many changes are one call**: `updates` in set_styles, set_text and set_node_props " +
    '(`{ "updates": [{ "nodeIds": ["4-a"], "style": "padding: 8px" }, { "nodeIds": ["5-a"], "style": ' +
    '"font-weight: 700" }] }`) is one undo step. An unknown node in one refuses them all; a refused ' +
    "declaration only drops itself.",
  "8. **Check each section** before the next: screenshot, where the app has it, then lint, and fix with small " +
    `writes, never by starting over (the \`review\` topic). ${HOW_TO_LOOK}`,
  "9. **Undo your own work** with undo_my_changes: it leaves everyone else's, and undoes nothing if one of " +
    "theirs came after on the same thing. " +
    (connection.caller === undefined
      ? "You are your client's name: clients sharing a name, or sending none, count as one author. "
      : `You are \`${connection.caller}\`, whatever your client calls itself: every client that ` +
        "connects with this access counts as one author, and undoes or rolls back the others' work " +
        "as its own. ") +
    "So call it with `preview` first: if some of what it lists is not yours, undo a comment's task alone " +
    "(undo_comment_changes) or ask the user. checkpoint before a step you may regret, and `to` goes back " +
    `there, as long as the change it follows is among the last ${HISTORY_LIMIT}, fewer than ${MAX_CHECKPOINTS} newer ones ` +
    "were set in the file, by anyone, and it stays open.",
  "10. **Transactions** apply several writes as one undo step, or none: begin_transaction, then its " +
    "`transactionId` in every read and write (a read without it sees the document), then " +
    "commit_transaction or rollback_transaction. The user sees nothing until the commit: to be watched " +
    `while you work, do without. It is dropped after ${TRANSACTION_IDLE_MS / 60_000} minutes without a ` +
    "call, and undo_my_changes and checkpoint are refused while it is open.",
  "",
  "## Files and saves",
  files(connection),
  "",
  "**A lost answer.** `save-failed`: the write was not made. `save-unknown`, `outcome-unknown` or no answer " +
    "at all: it may have been. Open the file again and read the design before you make it again. " +
    "`drafts` in get_document_info are versions that could not be saved, which open_file opens; a new " +
    "`session` `id` means that the undo steps and checkpoints from before are gone.",
  "",
  "## With the user",
  '- "This", "the selection": get_selection.',
  "- start_working_on_nodes before a set of writes shows them where you work, until " +
    "finish_working_on_nodes.",
  "- When they settle something later work must follow, write it in the notes, in a line or two, and say " +
    "so. set_notes replaces them all: get_notes just before, and keep what still holds.",
  "",
  GUIDE_SECTIONS.requests,
  "They ask with comments pinned to nodes. Loop:",
  "1. **wait_for_changes** waits for one, instead of polling: its `cursor` is the next call's `since`.",
  "2. **get_comments** with `unresolvedOnly`. Leave those another agent has (`claimedBy`).",
  "3. **claim_comment** before you touch anything. It lasts " +
    `${WORKING_MARK_TTL_MS / 60_000} minutes after your last write in that file: after a longer pause, ` +
    "claim it again.",
  "4. **Do the work**, with the comment's ID as `forComment` in every write, or in commit_transaction " +
    "alone: the user can then undo it all from the comment's thread. undo_comment_changes undoes your " +
    "part, while the file stays open. `stillResolved` in its answer: offer once to reopen the comment " +
    "(resolve_comment with `resolved` false).",
  "5. **reply_to_comment** with what you did or need to know, after the commit if there is one.",
  "6. **resolve_comment** once it is done, or release_comment if you stop before that.",
  "",
  GUIDE_SECTIONS.variants,
  `create_variants copies an artboard 1 to ${MAX_VARIANTS} times beside it, with a name for each direction. ` +
    "Change each copy, compare them in one screenshot (`nodeIds`), and once the user has chosen, " +
    "delete_nodes the others: never the original without being asked.",
  "",
  "## The document",
  "- **Pages hold artboards**, frames placed on the canvas. create_artboard makes a white flex column, " +
    "`box-sizing: border-box` and `position: relative`, of a fixed size: for a page as tall as its " +
    "content, set `height: fit-content` and a `min-height`. insert_html with a page as `parent` makes each " +
    "top-level element an artboard, with only the styles it writes: give it a `width` and a background.",
  "- **Nodes** are HTML elements: a Frame, a Text, an Image or an Svg. No attribute is stored (`href`, " +
    "`class`, `alt`), a tag that is not kept becomes a `div` or a `span`, and form controls are drawn.",
  "- **A Text is one node with its inline formatting**: `<p>Send <b>now</b><br>or later</p>`. A `span` with " +
    "padding or a `display` is a node of its own. get_node gives `text` and `ranges` " +
    "(`{ start, end, styles }`); set_text with `text` keeps the ranges, set_text_styles styles a part.",
  images(connection),
  "- **Icons**: an inline `<svg>` is one node. Draw with `currentColor`, and color it by the node's `color`, " +
    "which takes a token.",
  connection.services.has("fonts") ? FONTS_DOWNLOADED : FONTS_AS_THEY_ARE,
  "- **Overlays** (a badge, a menu): get_computed_styles on the target gives `offsetBox` and " +
    "`containingBlock`. Insert the overlay in that node, `position: absolute`, its `left` and `top` counted " +
    "from `offsetBox`.",
];

/** The review loop, in this app's tools, and what they leave to a look. */
const REVIEW_LOOP = [
  "# Reviewing a design",
  "Section by section, then once on the whole artboard.",
  "",
  "## The loop",
  "1. **screenshot** the section by its ID, and look at the image: what you meant is not always what " +
    "Chrome drew.",
  "2. **lint** it. Fix each `error` and `warning`, or know why you keep it. An `info` is undecided: judge it " +
    "from the image.",
  "3. **Fix with targeted writes**: set_styles, set_text, move_nodes, or insert_html with `replace` for one " +
    "block. Never delete the artboard to write it again: what the user changed would go too.",
  "4. **screenshot again.** If the same point resists two or three tries, tell the user.",
];

/** The same for a caller who may only read: what it finds is told, not fixed. */
const READING_LOOP = [
  "# Reviewing a design",
  "Section by section, then once on the whole artboard. You may not change it: what you find goes in your " +
    "answer.",
  "",
  "## The loop",
  "1. **screenshot** the section by its ID, and look at the image.",
  "2. **lint** it. An `info` is undecided: judge it from the image.",
  "3. **Report** each point with the node's name and ID, what is wrong and the value you suggest, the worst " +
    "first. Say what you could not check.",
];

const notSeen = ({ writes }: Connection) => [
  "## What lint does not see",
  "- The contrast of icons, borders and control states, and what is tapped but is neither a `button` nor " +
    "an `a`.",
  "- Alignment beyond siblings, and an empty band under the content: " +
    (writes ? "set" : "suggest") +
    " `height: fit-content` on an artboard as tall as its content.",
  "- **Other widths**: render_breakpoints, which changes nothing. A `contentHeight` over `height` does not " +
    "fit.",
  "- **Other modes**: render_modes, and lint with `mode`.",
  "- **Structure**: get_accessibility_tree, for headings, buttons and names.",
  "",
  writes
    ? "Tell the user what you checked, and what you left as it is and why."
    : "Tell the user what you checked, and what you could not.",
];

const WORKFLOW_TITLE = "# Working in agentdesign";

const TOPIC_TEXT: Record<GuideTopic, (connection: Connection) => string[]> = {
  workflow: (connection) =>
    connection.writes
      ? [WORKFLOW_TITLE, "", ...workflow(connection)]
      : ["# Inspecting a design in agentdesign", "", ...readingWorkflow(connection)],
  css: supportedCss,
  review: (connection) => [
    ...(connection.writes ? REVIEW_LOOP : READING_LOOP),
    "",
    ...notSeen(connection),
  ],
  lint: lintTopic,
  import: importTopic,
  code: codeTopic,
  access: accessTopic,
};

/** The guide for agents, as Markdown, for `connection`: `topic` alone, or the workflow and the topics. */
export function buildGuide(topic?: GuideTopic, connection: Connection = FULL_CONNECTION): string {
  if (topic !== undefined) return TOPIC_TEXT[topic](connection).join("\n");
  const [title = "", , ...text] = TOPIC_TEXT.workflow(connection);
  const others = [...guideTopics(connection)].filter(([name]) => name !== "workflow");
  return [
    title,
    "",
    GUIDE_SECTIONS.topics,
    "This is `workflow`. Call get_guide with `topic` for the others when you need them:",
    ...others.map(([name, holds]) => `- \`${name}\`: ${holds}.`),
    "",
    ...text,
  ].join("\n");
}
