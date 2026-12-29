import {
  CLONE_TAG,
  CLONE_TEXT_TAG,
  importHtml,
  MAX_NAMED_NODES,
  SVG_ELEMENTS,
  type Tokens,
} from "@opendesign/core";
import { MAX_BYTES_PER_CALL, MAX_IMAGES_PER_CALL } from "./assets.ts";
import type { Connection } from "./connection.ts";

/**
 * The guide's `import` topic: porting a screen another tool exports as HTML or JSX. What the import
 * refuses is quoted from the import itself, so the guide cannot drift from the diagnostics an agent
 * then reads; a test runs every replacement and every snippet.
 */

/** Something an export holds that the import refuses, and what to write instead. */
export type ImportRewrite = {
  /** An HTML element, or a CSS declaration. */
  from: string;
  /** What to write instead, of the same kind, or `null`: leave it out. */
  to: string | null;
  /** Why, or how, when the diagnostic does not say it. */
  note?: string;
};

export const IMPORT_REWRITES: readonly ImportRewrite[] = [
  { from: "paddingInline: 16px", to: "padding-inline: 16px" },
  { from: "padding: 16", to: "padding: 16px", note: "JSX drops the unit, CSS needs it" },
  { from: "font-feature-settings: 'tnum'", to: "font-variant-numeric: tabular-nums" },
  { from: "-webkit-font-smoothing: antialiased", to: null },
  {
    from: "line-clamp: 3",
    to: "display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden",
    note: "for one line, `overflow: hidden; white-space: nowrap; text-overflow: ellipsis`",
  },
  { from: "-webkit-text-fill-color: transparent", to: "color: transparent" },
  { from: "width: 100vw", to: "width: 100%" },
  { from: "position: fixed", to: "position: absolute" },
  { from: "color: inherit", to: null, note: "text styles are inherited without it" },
  { from: "color: #111827 !important", to: "color: #111827" },
  { from: "transition: opacity 0.2s", to: null },
  { from: '<div class="card">Card</div>', to: '<div style="padding: 16px">Card</div>' },
  {
    from: "<style>.card { padding: 16px }</style>",
    to: '<div style="padding: 16px">Card</div>',
    note: "copy each rule into the `style` of the elements it matches",
  },
  { from: '<a href="/pay">Pay</a>', to: "<a>Pay</a>" },
  {
    from: '<input placeholder="Email">',
    to:
      '<div data-od-name="Email field" style="padding: 12px 16px; border: 1px solid #d1d5db; ' +
      'border-radius: 8px; color: #6b7280">Email</div>',
    note: "draw the control",
  },
  {
    from: '<svg viewBox="0 0 24 24"><path d="M4 12h16" stroke="currentColor" strokeWidth="2"/></svg>',
    to: '<svg viewBox="0 0 24 24" style="width: 24px; height: 24px"><path d="M4 12h16" stroke="currentColor" stroke-width="2"/></svg>',
    note: "every SVG attribute in kebab-case, but `viewBox` and the few SVG itself writes so",
  },
  {
    from: '<svg viewBox="0 0 24 24"><path d="M4 12h16" stroke="var(--brand)"/></svg>',
    to: '<svg viewBox="0 0 24 24" style="width: 24px; height: 24px; color: var(--brand)"><path d="M4 12h16" stroke="currentColor"/></svg>',
  },
];

const NO_TOKENS: Tokens = { modes: ["default"], items: {} };

/** The HTML that holds a rewrite's side: itself, or an element with that declaration. */
export function rewriteHtml(side: string): string {
  return side.startsWith("<") ? side : `<div style="${side}">Text</div>`;
}

function rewriteLine({ from, to, note }: ImportRewrite): string {
  const { diagnostics } = importHtml(rewriteHtml(from), NO_TOKENS);
  const said = diagnostics.map(({ reason, message }) => `\`${reason}\`, "${message}"`).join("; ");
  const instead = to === null ? "Leave it out" : `Write \`${to}\``;
  return `- \`${from}\`: ${said} ${instead}${note === undefined ? "" : ` (${note})`}.`;
}

/** What insert_html does with a piece of HTML, past the styles: its description points here (#204). */
const inserting = (addsImages: boolean) => [
  "## What insert_html does",
  "- **Names**: `named` lists the nodes the HTML names with `data-od-name`, in document order, at " +
    `most ${MAX_NAMED_NODES} (\`namedCut\` is true past that): get_tree finds the others. Without ` +
    "one, a layer is shown under a name that follows what it is (`named` is false in reads): a Text " +
    "is named after the start of its text, a Frame after its tag (Section, Button, List…), a `div` " +
    "or a `span` is Frame, or Rectangle when it is empty with a fill, an icon is its `<title>` or " +
    "Icon.",
  `- **Clones**: \`<${CLONE_TAG} node="ID"></${CLONE_TAG}>\` anywhere in the HTML is a copy of node ` +
    "ID with everything inside it, as it was before the call, with new IDs. On the tag, `style` is " +
    "merged into the styles of the copy's root and `data-od-name` names it (only then is it in " +
    "`named`; the named nodes inside it are in `copies`, under the same limit, with the ID each " +
    "had in the source). Its content (text, `<br>` and inline formatting, as set_text's `html`) replaces " +
    "the text of the copy's one Text node, styled parts included; a copy with no Text node, or " +
    "several, keeps its text (`clone-text-ambiguous`). To change several, or one of them, its " +
    `content is only \`${CLONE_TEXT_TAG}\` elements: ` +
    `\`<${CLONE_TAG} node="ID"><${CLONE_TEXT_TAG} name="Value">99%</${CLONE_TEXT_TAG}></${CLONE_TAG}>\` ` +
    "replaces the Text node of node ID named Value, by `data-od-name` or set_node_props; a name " +
    "that is only shown, the text itself, does not count. An empty one empties its text. A name " +
    "no text was given is `clone-text-unknown`, one several have `clone-text-ambiguous-name`: " +
    "those texts stay. An ID that does not exist gets an " +
    "`unknown-clone` diagnostic.",
  addsImages
    ? "- **Images**: an `https`, `http` or `data:` URL, in an `<img>` or in a background `url()`, is " +
      "downloaded into the library before the HTML is inserted, and rewritten to its " +
      "`asset://<sha256>`. One that cannot be added (unreachable, too large, not an image, a local " +
      "path) gets `image-not-added`, whose `cause` says why: the `<img>` is dropped, or the " +
      `background's declaration. A call takes at most ${MAX_IMAGES_PER_CALL} images and ` +
      `${MAX_BYTES_PER_CALL / (1024 * 1024)} MB; past that the \`cause\` is \`call-limit\`. An ` +
      "`asset://` the library lacks is kept, with `unknown-asset`."
    : "- **Images**: only an `asset://<sha256>` a design here has already. This server adds none: an " +
      "`<img>` with any other `src` is dropped (`unsupported-image-source`), and a background with " +
      "any other `url()` loses its declaration (`unsupported-value`).",
  "- **Icons**: an inline `<svg>` is one Svg node. Its root's `style` and `data-od-*` attributes " +
    "are the node's; the rest is its markup, sanitized, as set_svg does too. Kept: " +
    `${[...SVG_ELEMENTS].join(", ")}, with geometry, paint, stroke, gradient, filter, text (\`font-family\`, \`font-size\`, ` +
    "`font-weight`, `font-style`, `letter-spacing`, `text-anchor`, `dominant-baseline`, " +
    "`xml:space`) and `id` attributes. A `style` inside it becomes these presentation attributes " +
    "(`white-space` becomes `xml:space`; write the longhands of `font`). A family it names counts " +
    "as one of a style: put quotes around a name with a word that starts with a digit. Dropped, each with a " +
    "diagnostic: any other element with its content (`script`, `style`, `foreignObject`, " +
    "`image`, `a`, `textPath`, `feImage`, animations), `on*` attributes, an `href` but to an `#id` of the " +
    "same svg, a `url()` but `url(#id)` (quoted or not), a value with a backslash, a CSS comment " +
    "or any other quoted string but a family's name, and any token. Draw with `currentColor`, and put the token in the node's `color`.",
];

export function importTopic({ references, services }: Connection): string[] {
  const addsImages = services.has("assets");
  return [
    "# Porting a design from another tool",
    "For a screen exported as HTML or JSX by another design tool, or taken from a codebase. " +
      "Rewriting it before the first insert_html saves a round trip per refused style.",
    "",
    "## Steps",
    "1. **Tokens first.** Read get_tokens before any set_token: on a name the document already has, " +
      "set_token changes every artboard that uses it. For each variable of the source, reuse the " +
      "document's token when it holds the same value in every mode; when its name is taken by " +
      "another value, create it under another name (`--imported-brand`) and write that one in the " +
      "`var()`s you port; else create it under its own name. Dark values go in a mode: the " +
      "document's own, or a new one (add_mode).",
    "2. **The artboard**: create_artboard at the source's size, its outer styles in `style`.",
    "3. **Turn JSX into HTML** and rewrite what is refused, as below.",
    "4. **Insert one section at a time** with insert_html, named with `data-od-name`, and read " +
      "the diagnostics. Repair what they list, rather than inserting the section again:",
    "   - **Refused** declarations (`unsupported-property`, `unsupported-value`, `unsupported-unit`, " +
      "`unsupported-function`, `invalid-value`, `unknown-token`…" +
      `${addsImages ? ', and `image-not-added` with `attribute: "style"`, a background image' : ""}): the node is there without them. Give it the ` +
      "replacement with set_styles.",
    "   - **Changed**, and applied: `var-fallback-used` stored the fallback of a `var()` whose token " +
      "does not exist (create the token and set the style again if you want it), " +
      "`converted-element` made a `div` or a `span` of the tag. Often nothing to do.",
    `   - **Dropped** elements (\`unsupported-element\`, and ${addsImages ? '`image-not-added` with `attribute: "src"`' : "`unsupported-image-source`"}, ` +
      "an `<img>`): there is no node to style. Insert what replaces them with insert_html, in their parent at their `index`. Inside " +
      "an `<svg>`, what is dropped (`unsupported-attribute` too) is put right with set_svg.",
    "5. **Compare** a screenshot with the source, section by section, then go through the " +
      "`review` topic.",
    "",
    "## From JSX to HTML",
    "```jsx",
    '<div className="row" style={{ paddingInline: 16, fontWeight: 600, lineHeight: 1.5 }}>',
    '  {"Balance"}',
    "  <Spacer />",
    "  <span style={{ fontSize: 14, letterSpacing: '-0.01em' }}>{amount}</span>",
    "</div>",
    "```",
    "becomes",
    "```html",
    '<div data-od-name="Row" style="display: flex; padding-inline: 16px; font-weight: 600; line-height: 1.5">',
    "  <span>Balance</span>",
    '  <div style="flex: 1"></div>',
    '  <span style="font-size: 14px; letter-spacing: -0.01em">0.042 BTC</span>',
    "</div>",
    "```",
    '- `style={{ … }}` becomes `style="…"`: names from camelCase to kebab-case, no quotes ' +
      "around values, `;` between declarations. A bare number is in px, except where CSS takes a " +
      "number: `opacity`, `font-weight`, `line-height`, `flex`, `flex-grow`, `flex-shrink`, " +
      "`order`, `z-index`, `aspect-ratio`.",
    "- `className` (and Tailwind classes) becomes the styles the classes stand for, inline.",
    "- **No diagnostic warns of these two.** Braces are kept as text: write what `{…}` shows, " +
      "with loops and components written out (one item, then clones of it). And `<div />` does " +
      "not close in HTML, so what follows lands inside it: write `<div></div>`. Inside an `<svg>`, " +
      "`<path … />` closes.",
    "",
    "## Accepted as it is",
    "Shorthands (`padding-inline`, `border-bottom`, `inset`, `flex`, `font`…), logical names " +
      "(`margin-inline-start`, `inline-size`), `oklch()`, `oklab()` and `color-mix()` colors, " +
      "several shadows or gradients, `fit-content`, `rem` and `em`, inline " +
      "`<svg>` with `style` attributes inside" +
      (addsImages
        ? ", `<img>` from an `https` or `data:` URL (copied into " +
          "the image library). " +
          (references
            ? "An image of your machine is uploaded first (the `access` topic says how): an "
            : "A local image goes through add_image first: an ") +
          "`<img>` with a relative " +
          "or local path is dropped (`image-not-added`). "
        : ". No image comes with it (below): draw a placeholder of its size, and tell the user. ") +
      "A tag the document does not have (`form`, " +
      "`table`, `figure`…) becomes a `div` (`converted-element`) and keeps its content: lay out a " +
      "table with flex rows or a grid. An `<hr>` becomes a `div` with a top border.",
    "",
    ...inserting(addsImages),
    "",
    "## To rewrite",
    "What exports often hold, the diagnostic it gets here, and what to write:",
    ...IMPORT_REWRITES.map(rewriteLine),
  ];
}
