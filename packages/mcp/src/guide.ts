import {
  ALLOWED_FUNCTIONS,
  ALLOWED_KEYWORDS,
  ALLOWED_UNITS,
  CLONE_TAG,
  CLONE_TEXT_TAG,
  CSS_WIDE_KEYWORDS,
  EXCLUDED_PROPERTIES,
  EXPLAINED_FUNCTIONS,
  EXPLAINED_KEYWORDS,
  HISTORY_LIMIT,
  IMAGE_TAG,
  MAX_BATCH_ENTRIES,
  MAX_CHECKPOINTS,
  MAX_MOVED_CHILDREN,
  MAX_NAMED_NODES,
  MAX_VARIANTS,
  MIX_SPACES,
  MVP_PROPERTIES,
  OTHER_NAMES,
  SHORTHAND_LONGHANDS,
  SHORTHANDS,
  TOKEN_SHORTHANDS,
  SVG_TAG,
  TAGS,
  TOKEN_TYPES,
  URL_PROPERTY,
  WORKING_MARK_TTL_MS,
} from "@opendesign/core";
import { FONT_WAIT_MS } from "./fonts.ts";
import { type Connection, FULL_CONNECTION } from "./connection.ts";
import { accessTopic } from "./guide-access.ts";
import { codeTopic } from "./guide-code.ts";
import { devicesTopic } from "./guide-devices.ts";
import { importTopic } from "./guide-import.ts";
import { lintTopic } from "./guide-lint.ts";
import { HOW_TO_LOOK, HOW_TO_READ, readingWorkflow } from "./guide-reading.ts";
import {
  DEFAULT_BREAKPOINTS,
  MIN_CONTRAST,
  MIN_CONTRAST_LARGE,
  MIN_TAP_TARGET_PX,
} from "./lint.ts";
import { TRANSACTION_IDLE_MS } from "./transactions.ts";

/**
 * The guide `get_guide` returns, in topics (#176). Without one: how to work in agentdesign, then
 * what the document accepts, and the list of the topics. Every list of the `css` topic is
 * generated from `core`, so the guide cannot drift from the validator; a test reads them back, and
 * another inserts every snippet of the guide.
 *
 * It is written for one `Connection`: a caller who may only read has a guide to inspect, and one
 * whose host lacks a service is told so where the guide would send to its tools (#20).
 */

/** The topics of `get_guide`, and what each holds. */
export const GUIDE_TOPICS = {
  workflow: "how to work here, step by step, exploring directions, and what a document holds",
  css: "the exact supported CSS: properties, keywords, values, shorthands, tokens",
  review: "the loop that checks a design after each section: what to look for, how to fix it",
  lint: "what each lint rule checks, its thresholds, and what the other measuring tools answer",
  devices: "artboard sizes, safe areas, a phone's status bar and home indicator",
  import:
    "porting HTML or JSX from another tool: what is accepted, what to rewrite, and what " +
    "insert_html does with clones, images and icons",
  code: "handing a design to a codebase: what get_jsx and get_tailwind return and count on",
  access: "short: where you are connected, what you may do now, how to go on when that changed",
} as const;
export type GuideTopic = keyof typeof GUIDE_TOPICS;
export const GUIDE_TOPIC_NAMES = Object.keys(GUIDE_TOPICS) as GuideTopic[];

/** The topics of a caller who may only read, where they hold something else; `null`: none. */
const READING_TOPICS: Partial<Record<GuideTopic, string | null>> = {
  workflow: "how to inspect a design here, step by step",
  css: null,
  review: "how to check a design: what to look for, and what to report",
  devices: "screen sizes and safe areas",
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

/** The headings of the generated lists, which the guide test reads back. */
export const GUIDE_SECTIONS = {
  topics: "## Topics",
  requests: "## Requests from the user",
  variants: "## Exploring directions",
  properties: "### Properties",
  keywords: "### Keywords",
  shorthands: "### Shorthands",
  excluded: "### Left out on purpose",
} as const;

const code = (items: Iterable<string>) => [...items].map((item) => `\`${item}\``).join(", ");

/** Names grouped by the reason they share, in order: a reason is then said once. */
function byReason(reasons: Readonly<Record<string, string>>): [names: string[], reason: string][] {
  const groups = Map.groupBy(Object.entries(reasons), ([, reason]) => reason);
  return [...groups].map(([reason, entries]) => [entries.map(([name]) => name), reason]);
}

function supportedCss(connection: Connection): string[] {
  const addsImages = connection.services.has("assets");
  const keywords = Object.entries(ALLOWED_KEYWORDS).map(
    ([property, allowed]) => `- \`${property}\`: ${code(allowed)} only.`,
  );
  const shorthands = SHORTHANDS.filter((shorthand) => !Object.hasOwn(OTHER_NAMES, shorthand)).map(
    (shorthand) => `- \`${shorthand}\` sets ${code(SHORTHAND_LONGHANDS[shorthand])}.`,
  );
  const otherNames = Object.entries(OTHER_NAMES).map(
    ([name, longhand]) => `\`${name}\` is \`${longhand}\``,
  );
  const explainedFunctions = byReason(EXPLAINED_FUNCTIONS).map(
    ([names, reason]) => `- ${code(names.map((name) => `${name}()`))}: ${reason}`,
  );
  // One line per property and reason: keywords that share a reason share a line.
  const explainedKeywords = Object.entries(EXPLAINED_KEYWORDS).flatMap(([property, reasons]) =>
    byReason(reasons).map(([names, reason]) => `- \`${property}\`: not ${code(names)}: ${reason}`),
  );
  const excluded = byReason(EXCLUDED_PROPERTIES).map(
    ([names, reason]) => `- ${code(names)}: ${reason}`,
  );
  return [
    "## Supported CSS",
    "Styles are inline (`style` attributes) and limited to this subset. Anything else is not " +
      "applied and comes back in `diagnostics`, with the reason: it is never silently dropped. " +
      "So does one that would render worse alone (`depends-on-refused`): a `color` whose " +
      "`background` was refused, `color: transparent` without its text stroke or " +
      "`background-clip: text`, what a box paints without its `clip-path`. Fix the refused one and " +
      "set both again. " +
      "No classes, no stylesheets, no `<style>`, no `@media`, no `:hover`.",
    "",
    GUIDE_SECTIONS.properties,
    "The only properties a node stores, as longhands in kebab-case:",
    code(MVP_PROPERTIES),
    "",
    GUIDE_SECTIONS.keywords,
    ...keywords,
    `- Never ${code(CSS_WIDE_KEYWORDS)}: write the value itself.`,
    "",
    "### Values",
    `- Units: ${code(ALLOWED_UNITS)}, and \`%\`; \`0\` needs none; \`auto\` where CSS allows it. ` +
      "`rem` is 16px. No viewport unit (`vw`, `vh`…): a canvas has no viewport.",
    "- Colors: hexadecimal, `rgb()`, `hsl()`, `oklch()`, `oklab()`, a CSS color name, " +
      "`transparent`, `currentColor`, and `color-mix()` of two of them or of tokens " +
      `(\`color-mix(in oklab, var(--brand) 20%, white)\`), in ${code(MIX_SPACES)}.`,
    `- Functions: ${code([...ALLOWED_FUNCTIONS].map((name) => `${name}()`))} only. Transforms ` +
      "are 2D: a 3D one that changes nothing is dropped (`translateZ(0)`) or stored in 2D " +
      "(`translate3d(x, y, 0)`). `translate`, `rotate` and `scale` are properties too, applied " +
      "before `transform`.",
    "- Shapes: `clip-path` with `inset()`, `circle()`, `ellipse()` or `polygon()`. It cuts the " +
      "box's shadow and border too; draw any other shape as an inline `<svg>`.",
    "- Several lines, then an ellipsis: on the Text node, `display: -webkit-box; " +
      "-webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden`, the four together.",
    `- \`url()\` only in \`${URL_PROPERTY}\` (or \`background\`), and only for an image of the ` +
      (addsImages
        ? "library: `url(asset://<sha256>)`, as add_image returns it. An `https`/`http` or `data:` " +
          "`url()` given to insert_html, set_styles or create_artboard is downloaded into the library and rewritten " +
          "to that first; one that cannot be added drops its declaration (`image-not-added`). An " +
          "`asset://` the library lacks is kept, with an `unknown-asset` diagnostic."
        : "library: `url(asset://<sha256>)`, as a design here has it already. Any other `url()` drops " +
          "its declaration (`unsupported-value`): this server adds no image."),
    "- Grid lines by number and `span`: no named lines or areas.",
    "- `box-sizing` defaults to `content-box`, as in CSS, everywhere but on a new artboard: set " +
      "`box-sizing: border-box` where padding and borders must stay inside a width.",
    "",
    GUIDE_SECTIONS.shorthands,
    "Accepted as input and expanded, in reading order, into longhands (`padding: 8px; " +
      "padding-left: 0` keeps the left side at 0). `font` in its common form only, " +
      "`[style] [weight] size[/line-height] family`: a system font, `small-caps` or a width " +
      "is refused. The writing mode is horizontal, left to right: `-inline` is left and right, " +
      "`-block` top and bottom.",
    ...shorthands,
    `Other names of one longhand: ${otherNames.join(", ")}.`,
    "",
    GUIDE_SECTIONS.excluded,
    "Rejected with this reason, whatever the value:",
    ...excluded,
    "Rejected for these values only:",
    ...explainedKeywords,
    "Functions rejected in any property:",
    ...explainedFunctions,
    "",
    "### Tokens",
    `A token is a typed CSS variable (${code(TOKEN_TYPES)}), set with set_token. Use it in a ` +
      "style as `var(--name)`: the whole value, or anywhere in it (`calc(var(--s) * 2)`, " +
      "`box-shadow: 0 1px 2px var(--line)`, a gradient stop, `font-family: var(--body), serif`). " +
      "The token must exist, and the value it leaves fit the property in every mode. A `0` " +
      "token does not add in `calc()`: write it `0px`. A token used by a style cannot be deleted.",
    `Of the shorthands, ${code([...TOKEN_SHORTHANDS].filter((name) => !Object.hasOwn(OTHER_NAMES, name)))} ` +
      "and the other names of one longhand take a `var()`, as a part of the " +
      "value or inside one (`padding: var(--s) calc(var(--s) * 2)`, `border: 1px solid " +
      "var(--line)`, `background: var(--brand)`): each longhand it lands on stores it. In any " +
      "other, write the longhands out.",
    "A fallback is not stored: `var(--x, 8px)` stores `var(--x)` when `--x` exists, and `8px` " +
      "otherwise, with a `var-fallback-used` diagnostic: create the token first to use it.",
  ];
}

const FONTS_DOWNLOADED =
  "9. **Fonts**: write a family by name in `font-family`, an installed one or any Google Fonts " +
  "family. Of a list, the first that is not generic counts: one the app " +
  "lacks is downloaded in the background (the write's diagnostics say `font-downloading`), " +
  "and screenshot, lint and the other captures wait for it, up to " +
  `${FONT_WAIT_MS / 1000} s: one still on its way then shows a fallback font and is in their ` +
  "`diagnostics`. Opening a file downloads the families it uses the same way. list_fonts " +
  "with `query` gives a Google family's weights without downloading it. A family that is " +
  "nowhere, or whose download failed, is `missing-font` and shows a fallback font; " +
  "add_google_font downloads a family ahead, all its weights but 1 and 1000, or says why it " +
  "cannot.";

/** On a server that has no fonts service (`folder`, `remote`). */
const FONTS_AS_THEY_ARE =
  "9. **Fonts**: write a family by name in `font-family`, with a generic one after it. This server " +
  "downloads none and cannot tell which it has: get_document_info gives `null` for each, lint puts " +
  "`missing-font` in `notChecked`, and a family it lacks shows the next of the list with no " +
  "diagnostic. Keep to those the design uses, or that the user names, and look at a screenshot.";

/** Which design a call is for, and where new ones go. */
function files({ references, place }: Connection): string {
  if (references) {
    return (
      "12. **Designs**: several may be open at once. Pass `file`, the `opendesign://…` that " +
      "list_files, open_file or create_file returned, to every call about a design: it reaches that " +
      "one, and still does once it is renamed. No path is taken, of your machine or of the " +
      "server's. create_file makes a design in this project, under the `name` you give. Without " +
      "`file`, a call with IDs reaches the only open design holding them, and one that could mean " +
      "several is refused (`file-required`, with the open ones in `files`). list_files lists the " +
      "designs of the project, the latest changed first, with `query` to find the one the user " +
      "names by part of its name; open_file its `path` to work in it. A `missing` one is no " +
      "longer there. get_document_info lists those open, and the one in view, if anyone looks."
    );
  }
  const made =
    place?.kind === "folder"
      ? "create_file without `path` makes a new file in the folder this server serves, and a path " +
        "outside it is refused. "
      : "create_file without `path` makes a new file in the user's projects folder. ";
  // Only the app gives a file its tab: a browser's page has those the person opened there.
  const seen =
    place?.kind === "folder"
      ? "To see one, the user opens it in their browser: opening it here shows them nothing. "
      : "Each has a tab, and yours open in the background: the user goes on with what they look at, " +
        "and goes to your tab when they want to. ";
  const known =
    place?.kind === "folder"
      ? "list_files lists the designs of that folder, the "
      : "list_files lists the user's design " +
        "files, as their Home shows them (the projects folder and every file the app knows), the ";
  return (
    "12. **Files**: several may be open at once. " +
    seen +
    "Pass `file`, the path open_file or create_file returned, to every call about a document: it " +
    "reaches that file whatever the user looks at, and still does once they rename or move it. " +
    made +
    "Without `file`, a call with IDs reaches the only open file holding them, and one that " +
    "could mean several files is refused (`file-required`). get_document_info lists the open " +
    "files and the one the user looks at, which it reads without `file` when several are open: it " +
    "may not be yours. " +
    known +
    "latest changed first, with `query` to find the one the user names by part of its name; " +
    "open_file its `path` to work in it. A `missing` file is no longer on disk."
  );
}

/** How to place an image, and where one comes from. */
function images({ references, services }: Connection): string {
  const source = !services.has("assets")
    ? "Only an `asset://<sha256>` a design here has already: copy its `src` from get_node. This " +
      "server adds none, and an `<img>` with any other `src` is dropped " +
      "(`unsupported-image-source`): draw a placeholder there, and tell the user. "
    : "An `https` or `data:` `src` is " +
      "downloaded into the local image library and rewritten to `asset://<sha256>`, so the design " +
      "never depends on the internet. " +
      (references
        ? "A file of your machine is uploaded, as the `access` topic says, then used by the `src` answered. "
        : "A local file goes through add_image, which returns the `src` to write. ");
  return (
    `- **Images**: \`<img src="${services.has("assets") ? "…" : "asset://…"}" style="width: …; height: …">\`. ` +
    source +
    "Give it a width and a height, or it takes its natural size (in a flex column, such " +
    "as a new artboard, an image with no width stretches to the column's: `align-self: " +
    "flex-start` keeps its own); `object-fit` and `object-position` set how it fills its box."
  );
}

const workflow = (connection: Connection) => [
  "## How to work",
  `1. **Read before you write.** ${HOW_TO_READ} After move_nodes, its answer is the new ` +
    `order (\`affectedParents\`: at most ${MAX_MOVED_CHILDREN} \`children\` in all, \`childrenCut\` past that), ` +
    "so no get_tree.",
  "2. **Write in small pieces.** Insert one section with insert_html, read the result, then go on. " +
    "A large page written in one call is hard to fix. A piece is one logical step, not one call " +
    "per node: set_styles, set_text and set_node_props take `updates`, a list of different " +
    "changes, and set_tokens a list of tokens, as one undo step: set_styles " +
    '`{ "updates": [{ "nodeIds": ["4-a"], "style": "padding: 8px" }, ' +
    '{ "nodeIds": ["5-a", "6-a"], "style": "font-weight: 700" }] }`, set_text ' +
    '`{ "updates": [{ "nodeId": "7-a", "text": "Paid" }, { "nodeId": "8-a", "text": "Due" }] }`, ' +
    'set_node_props `{ "updates": [{ "nodeId": "4-a", "name": "Card" }] }`. ' +
    `At most ${MAX_BATCH_ENTRIES} entries, each over what those before it did. An unknown node ` +
    "in one refuses them all, and the message names each with its entry (`updates[3]`); a declaration " +
    "outside the subset only drops itself: `update` in its diagnostic is the entry's index.",
  "3. **Read the diagnostics** insert_html and set_styles return, every time: anything outside the " +
    "supported subset is listed there. Fix it, or tell the user. An `index` past the end places " +
    "at the end, with an `index-clamped` diagnostic.",
  "4. **Use tokens** for colors and sizes that repeat (get_tokens, set_token, or set_tokens for a " +
    "whole palette), as `var(--name)`. " +
    "A token may point to another of its type (`--surface: var(--white)`). Dark mode and brands " +
    "are **token modes**, not media queries: add_mode adds one with every token's first-mode " +
    "value, `mode` in set_token or set_tokens changes a value there, and render_modes shows an artboard in " +
    "every mode. A style must be valid in every mode.",
  "5. **Name sections and repeated items** with `data-od-name`, or set_node_props later: names are " +
    "how you and the user find nodes again. Texts need none, but in an item you will clone: a Text " +
    "layer names itself after its text, and follows it. Without a name, an icon shows its `<title>` or Icon, a frame its tag " +
    "(Button, List…) or only Frame: find_nodes matches these too, and reads say `named` false.",
  `6. **Reuse what exists.** \`<${CLONE_TAG} node="ID"></${CLONE_TAG}>\` inside insert_html's HTML ` +
    "is a copy of node ID's subtree, cheaper than writing it again; duplicate_nodes copies nodes " +
    "as they are. Repeated items that differ only by a label (keys, rows, tabs, chips) are one " +
    `item written once, then clones with overrides: \`<${CLONE_TAG} node="ID" data-od-name="Key 7">7</${CLONE_TAG}>\` ` +
    "names the copy and replaces the text of its one Text node, and a `style` attribute is " +
    "merged into its root's styles (the `import` topic has the rest). When the item has several " +
    "texts (a value and its label), give each a `data-od-name` where you write it, and its clones " +
    `change them by that name: \`<${CLONE_TAG} node="ID"><${CLONE_TEXT_TAG} name="Value">99%</${CLONE_TEXT_TAG}>` +
    `<${CLONE_TEXT_TAG} name="Label">uptime</${CLONE_TEXT_TAG}></${CLONE_TAG}>\`. insert_html, duplicate_nodes ` +
    "and create_variants return `copies`, to edit inside a copy without reading the tree: for " +
    "each copy `{ sourceId, id, named }`, `named` the `{ sourceId, id }` of each node inside it " +
    "that was given a name, so name its icons " +
    `too. At most ${MAX_NAMED_NODES} in all (\`namedCut\` past ` +
    "that); a copy with none is not listed. insert_html with `replace` swaps a node for new HTML in one " +
    "step.",
  "7. **Deleting** (delete_nodes, delete_page, insert_html with `replace`) answers with a count, " +
    "`deletedCount`, not every ID removed: what was inside a deleted node is gone with it, " +
    "however large.",
  "8. **Check your work** after each section, with the loop of the `review` topic: screenshot, " +
    "when the app offers it, then lint, which lists overflowing or cut text, weak contrast, nodes outside the artboard, " +
    "near-miss alignments, small tap targets, missing images and fonts neither installed nor " +
    `downloaded. ${HOW_TO_LOOK}`,
  connection.services.has("fonts") ? FONTS_DOWNLOADED : FONTS_AS_THEY_ARE,
  "10. Every write can be undone by the user in the app. To take back all of your own work, " +
    "call undo_my_changes: it leaves the user's and other agents' changes alone, and undoes " +
    "nothing if one of theirs came after one of yours on the same thing. Of nodes one inside the " +
    "other, its answer names only the outermost, and a count of all: an artboard `removed` took " +
    "what it held with it. " +
    (connection.caller === undefined
      ? "You are your client's name: clients sharing a name, or sending none, count as one author. "
      : `You are \`${connection.caller}\`, whatever your client calls itself: every client that ` +
        "connects with this access counts as one author, and undoes or rolls back the others' work " +
        "as its own. ") +
    "Before you undo that much, call it with `preview` true: nothing changes, `whose` says whose " +
    "work it is and `changes` what would go. If some of it is not yours, undo a comment's task " +
    "alone (undo_comment_changes) or ask the user. A checkpoint does not narrow whose, only since " +
    "when. To take back only the " +
    "last part, call checkpoint before each step you may regret (a new direction, a restyle), " +
    "then undo_my_changes with `to`, its `checkpointId`: your changes after it are undone, those " +
    "before it stay. What an earlier undo_my_changes took back stays undone. A checkpoint is " +
    `\`expired\` once the change it follows has left the history (${HISTORY_LIMIT} entries), and ` +
    `gone once the file is closed or ${MAX_CHECKPOINTS} newer ones are set in it; ` +
    "list_checkpoints gives yours.",
  "11. **Transactions**: to prepare several writes and apply them as one undo step, or drop " +
    "them, call begin_transaction and pass its `transactionId` to every read and write of the " +
    "block (while it is open, a read without it sees the document, and a write without it is " +
    "refused). Check with get_transaction_diff " +
    "and screenshot, then commit_transaction (refused if the document changed meanwhile: read " +
    "again and start over) or rollback_transaction. The user sees nothing until the commit; " +
    "to be watched while you work, write without one. A transaction is bound to the document it " +
    `began on, one at a time there per ${connection.caller === undefined ? "client name" : "access"}, and is rolled back after ` +
    `${TRANSACTION_IDLE_MS / 60_000} minutes without a call naming it, or when that document ` +
    "closes. undo_my_changes is refused until then, as is checkpoint: commit or roll back first.",
  files(connection),
  "    **Saves with no window** (a server started on a folder): a write answers once it is on disk. " +
    "`save-failed`: it was not made, and once what the message names is fixed you can make it " +
    "again. `save-unknown`, or `outcome-unknown` after a lost connection: it may have been made: " +
    "open the file with open_file, then read the design before you make it again. " +
    "get_document_info has `drafts`, the paths of the versions that could not be saved, newest " +
    "first, which open_file opens; and " +
    "`session`, with `canUndo` and your `checkpoints`: a new `id` means that the file was opened " +
    "again and that the undo steps and checkpoints from before are gone.",
  '13. **With the user**: when they say "this" or "the selection", call get_selection. Before a ' +
    "set of writes, start_working_on_nodes shows them which artboards you work on, until " +
    "finish_working_on_nodes. They ask for changes with comments pinned to nodes: see " +
    `"${GUIDE_SECTIONS.requests.slice(3)}" below.`,
  "14. **Keep the notes true**: when the user settles a decision that later work must follow (a " +
    "typeface, a tone, a thing they refused), write it with set_notes, in a line or two, and say so. " +
    "It replaces all the notes, and the user may have edited them since you read them: call " +
    "get_notes just before, and keep every line that still holds. Write what was decided, not a " +
    "log of your work.",
  "",
  GUIDE_SECTIONS.requests,
  "A comment is a request, and its pin shows who works on it. To serve them, loop:",
  "1. **wait_for_changes** waits for a change or a comment of the user, instead of polling. Pass " +
    "its `cursor` as the next call's `since`, so nothing is missed while you work.",
  "2. **get_comments** with `unresolvedOnly` lists what is left to do. Skip those with a " +
    "`claimedBy` that is not you: another agent has them.",
  "3. **claim_comment** before you touch anything: the pin shows your name and that you work on " +
    "it. Refused with `already-claimed`, take another one. The claim lasts " +
    `${WORKING_MARK_TTL_MS / 60_000} minutes after your last write in that file: in a longer ` +
    "pause (reading, screenshots), claim it again.",
  "4. **Do the work**, checked as any other. Pass the comment's ID as `forComment` to every " +
    "write that does it, or to commit_transaction alone for a transaction: the user can then " +
    "undo everything agents did for this comment, and nothing else, from its thread. If they " +
    "dislike it, undo_comment_changes undoes only your own part. `stillResolved` in its " +
    "answer: the comment still says done, so offer the user to reopen it (resolve_comment with " +
    "`resolved` false), once, and leave it if they decline; its replies stay either way. Both undo nothing if something " +
    "changed the same things since, your work for another comment included; both work only while the file stays open, " +
    `and on the history's last ${HISTORY_LIMIT} entries.`,
  "5. **reply_to_comment** to say what you did, or to ask what you need to know. A reply keeps " +
    "your claim. It takes no `forComment`, nor does resolve_comment. After a transaction, send " +
    "both after the commit: inside it, they would be part of what the user undoes.",
  "6. **resolve_comment** once it is done, which ends the claim. If you stop before that (you " +
    "wait for an answer, say), release_comment gives it back.",
  "",
  GUIDE_SECTIONS.variants,
  "When the user asks for several directions, or you are unsure which one fits:",
  `1. **Copy** the artboard with create_variants (\`count\` 1 to ${MAX_VARIANTS}, \`names\` to say ` +
    "what each explores). The copies go side by side to its right on the canvas, in one " +
    "undoable step; nothing links them to the original, so each is an artboard like any other.",
  "2. **Change each variant on its own**, in small pieces as always: one direction per copy " +
    "(a layout, a type scale, a color scheme), and name it after that direction with " +
    "set_node_props if `names` did not.",
  "3. **Compare** them with one screenshot of the original and its variants (`nodeIds`): one " +
    "image per artboard, in that order. lint each one before showing the user.",
  "4. **Delete the ones not kept** with delete_nodes once the user has chosen, or leave them " +
    "for the user to compare on the canvas. Never delete the original without being asked.",
  "",
  "## The document",
  "- A document has pages. A page holds artboards: frames directly under the page, each at its " +
    "own place on the canvas. Create one with create_artboard: a new artboard goes to the right " +
    "of the page's others, and the user drags it where they want. Its `style` sets more styles " +
    "in the same call (`padding: 24px; gap: 16px`), so no set_styles is needed after it. Or " +
    "create a styled artboard with its content in one call: insert_html with the page as " +
    "`parent` makes each top-level element an artboard, with exactly the styles it writes and " +
    "none of the defaults below (give it a `width` and a `height` in px, and a background).",
  "- A new artboard holds `width` and `height` in px, `background-color: #ffffff`, " +
    "`display: flex`, `flex-direction: column`, `box-sizing: border-box` and " +
    "`position: relative`, as ordinary styles you can change. Its children stack top to bottom " +
    "and stretch to its width; in its fixed height they shrink to fit rather than spill: set " +
    "`flex-shrink: 0` on a child whose height must hold. It has no `overflow`: set " +
    "`overflow: hidden` to clip what spills, absolutely positioned children included.",
  "- **Overlays** (a pin, a badge, a menu over or next to a node): do not subtract boxes by " +
    "hand. get_computed_styles on the target gives `offsetBox`, " +
    "its box in the coordinates `left` and `top` count in, and `containingBlock`, the node they " +
    "count from. Insert the overlay with that node as `parent`, `position: absolute`, and `left` " +
    "and `top` written from `offsetBox`: its `x` plus its `width`, and its `y`, for the target's " +
    "top-right corner. In flow or not, the target does not move; an `overflow: hidden` on the " +
    "way up still clips the overlay.",
  "- A node is an HTML element with inline styles: a Frame (an element with children), a Text " +
    `(an element with text, line breaks and inline formatting), an Image (\`<${IMAGE_TAG} src="asset://…">\`${connection.services.has("assets") ? ", from add_image or insert_html" : ""}) or an Svg (an inline \`<${SVG_TAG}>\` icon, one node).`,
  images(connection),
  "- **Icons**: draw one as inline `<svg>`, with `stroke` or `fill` set to `currentColor`, so it " +
    "takes the node's `color`, a token included (`color: var(--brand)` in the svg's `style`: a " +
    "`var()` inside the markup is dropped). Size it with `width` and `height` styles. set_svg " +
    "changes its drawing, set_styles its size and color.",
  `- Tags: ${code(TAGS)}, plus \`${IMAGE_TAG}\` and \`${SVG_TAG}\`. Any other tag becomes a \`div\` ` +
    "or a `span` (with a diagnostic; a `span` keeps what HTML gives the tag: `strong` bold, " +
    "`code` monospace; an `hr` is a `div` with a top border), or is dropped with its content " +
    "(`script`, form controls…). The document stores no HTML attribute: no `href`, no `class`.",
  "- Nesting follows HTML: only span, a, label, button, img and svg inside a `p`; no heading " +
    "directly in a heading; no `a` in an `a`, no `button` in a `button`; no `li` inside an `li` " +
    "unless a `ul` or `ol` is between them. What breaks the rule is dropped with a diagnostic.",
  "- **Rich text is one Text node**, like one text box in a design tool: write " +
    "`<p>Send <b>now</b><br>or later</p>`. Inside it, `b`, `strong`, `i`, `em`, `u`, `s`, " +
    "`small`, `code`, `mark`, `sub`, `sup` and `span` with text styles only (color, font, size, " +
    "weight, style, letter and word spacing, decoration, transform, shadow, stroke, " +
    "background-color, vertical-align) " +
    "become styled ranges of the text, and `<br>` a line break. A `span` with padding, a " +
    "`display` or a `data-od-*` attribute is a node of its own, as is anything in a flex or grid " +
    "container.",
  "- get_node returns a Text's `text` (`\\n` for a line break) and its `ranges` " +
    "(`{ start, end, styles }`, offsets in `text`). set_text with `text` replaces the text and " +
    "keeps the ranges through the change (fix a typo, the bold word stays bold); with `html` it " +
    "takes inline markup as above. set_text_styles styles a part of a text by offsets.",
  "- Spaces collapse as in a browser. To keep spaces, tabs and line breaks as written (code, a " +
    "poem), set `white-space: pre-wrap` (or `pre`) on the Text node: only a Text takes it.",
];

/** The review loop, in this app's tools. `lint` measures part of it; the list is the rest. */
const REVIEW_LOOP = [
  "# Reviewing a design",
  "Run this loop on each section before you start the next, and once on the whole artboard at the " +
    "end. A section is done when a look finds nothing left to fix, not when it is written.",
  "",
  "## The loop",
  "1. **screenshot** the section by its node ID, and look at the image: what you meant is not " +
    "always what Chrome drew. Read small text with `region` when `scale` came back under 1.",
  "2. **lint** it (the `lint` topic says what each rule checks). Fix each `error` and `warning`, " +
    "or know why you keep it. An `info` is a rule " +
    "that could not decide (contrast over a photo, say): judge that one from the screenshot.",
  "3. **Go through the list** below, and name what is wrong before changing anything.",
  "4. **Fix with targeted writes**: set_styles on the nodes at fault, set_text, move_nodes, or " +
    "insert_html with `replace` for one block. Never start over: deleting the artboard to write " +
    "it again loses what was right, and what the user changed.",
  "5. **screenshot again.** If the same point still fails after two or three tries, tell the user " +
    "what resists rather than going on.",
];

/** The same for a caller who may only read: what it finds is told, not fixed. */
const READING_LOOP = [
  "# Reviewing a design",
  "Go section by section, then over the whole artboard. You may not change it: what you find goes in " +
    "your answer.",
  "",
  "## The loop",
  "1. **screenshot** the section by its node ID, and look at the image. Read small text with " +
    "`region` when `scale` came back under 1.",
  "2. **lint** it (the `lint` topic says what each rule checks). An `info` is a rule that could not " +
    "decide (contrast over a photo, say): judge that one from the screenshot.",
  "3. **Go through the list** below.",
  "4. **Report** each point with the node's name and ID, what is wrong and the value you suggest, " +
    "the worst first. Say what you could not check.",
];

/** What a loop goes through: to put right, or for a caller who may only read, to report. */
const whatToLookFor = ({ writes }: Connection) => [
  "## What to look for",
  "- **Spacing**: gaps from one scale (4, 8, 12, 16, 24, 32…), the same between the same things, " +
    "and smaller inside a group than between groups. " +
    (writes
      ? "Set them with `gap` and `padding` on the container rather than margins on each child."
      : "They hold best as `gap` and `padding` on the container, not as margins on each child."),
  "- **Hierarchy**: one thing is read first. Three or four text sizes are enough for a screen: " +
    "size, weight and color say what matters, and two neighbors that differ do so clearly.",
  `- **Contrast**: lint asks ${MIN_CONTRAST}:1 of text, ${MIN_CONTRAST_LARGE}:1 of large text. ` +
    "It does not measure icons, borders or the state of a control: look at those yourself.",
  "- **Alignment**: edges line up across sections, down the artboard. lint reports near misses " +
    "between siblings only.",
  "- **Text**: nothing cut, no word alone on a last line, and real content rather than filler. " +
    "Try the longest name or amount the screen must hold.",
  "- **Consistency**: the same radius, icon stroke and button height everywhere. Repeated items " +
    (writes ? "are clones of one, so they cannot differ by accident." : "look the same."),
  `- **Targets**: what is tapped is at least ${MIN_TAP_TARGET_PX} × ${MIN_TAP_TARGET_PX} px. lint ` +
    (writes
      ? "checks `button` and `a` elements: use them for what is tapped."
      : "checks `button` and `a` elements: report what is tapped and is neither."),
  "- **Artboard fit**: nothing is cut at the bottom, and no empty band is left under the content. " +
    (writes
      ? "When a page is as tall as its content, do not guess a height: set `height: fit-content` on " +
        "the artboard, with the device's height as `min-height`. The same holds for cards and " +
        "sections: leave their height out unless it must be fixed."
      : "For a page as tall as its content, suggest `height: fit-content` on the artboard, with the " +
        "device's height as `min-height`, and no height on cards and sections."),
  "",
  writes ? "## Before you say it is done" : "## Before you report",
  `- **Other widths**: render_breakpoints draws the artboard at ${DEFAULT_BREAKPOINTS.join(", ")} px ` +
    "by default, with lint's findings at each, and changes nothing. A `contentHeight` over " +
    "`height` is content that does not fit. Skip it for a screen of one device.",
  "- **Token modes**: render_modes draws it in each one, and lint takes `mode`: contrast that " +
    "holds in light may fail in dark.",
  "- **Structure**: get_accessibility_tree gives the headings, buttons and names assistive " +
    "technology reads. A title is an `h1` to `h6`, a button a `button`, not a styled `div`.",
  writes
    ? "- Tell the user what you checked, and what you left as it is and why."
    : "- Tell the user what you checked, and what you could not.",
];

const WORKFLOW_TITLE = "# Working in agentdesign";

/** Of a caller who writes, but for those every caller has. */
const TOPIC_TEXT: Record<GuideTopic, (connection: Connection) => string[]> = {
  workflow: (connection) =>
    connection.writes
      ? [WORKFLOW_TITLE, "", ...workflow(connection)]
      : ["# Inspecting a design in agentdesign", "", ...readingWorkflow(connection)],
  css: supportedCss,
  review: (connection) => [
    ...(connection.writes ? REVIEW_LOOP : READING_LOOP),
    "",
    ...whatToLookFor(connection),
  ],
  lint: lintTopic,
  devices: devicesTopic,
  import: importTopic,
  code: codeTopic,
  access: accessTopic,
};

/**
 * The guide for agents, as Markdown, for `connection`: `topic` alone, or the workflow, the CSS for
 * one that writes, and the topics.
 */
export function buildGuide(topic?: GuideTopic, connection: Connection = FULL_CONNECTION): string {
  if (topic !== undefined) return TOPIC_TEXT[topic](connection).join("\n");
  const [title = "", , ...text] = TOPIC_TEXT.workflow(connection);
  const here: readonly GuideTopic[] = connection.writes ? ["workflow", "css"] : ["workflow"];
  const others = [...guideTopics(connection)].filter(([name]) => !here.includes(name));
  return [
    title,
    "",
    GUIDE_SECTIONS.topics,
    `This is ${here.map((name) => `\`${name}\``).join(" and ")}. Call get_guide with \`topic\` for the others when you need them:`,
    ...others.map(([name, holds]) => `- \`${name}\`: ${holds}.`),
    "",
    ...text,
    ...(connection.writes ? ["", ...supportedCss(connection)] : []),
  ].join("\n");
}
