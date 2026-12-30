import { CLONE_TAG, CLONE_TEXT_TAG, MAX_NAMED_NODES } from "@opendesign/core";
import type { Connection } from "./connection.ts";

/**
 * The guide's `import` topic: porting a screen another tool exports as HTML or JSX, and what insert_html
 * does with a piece of HTML, past the styles: its description points here (#204). What the import refuses,
 * and what to write instead, is its diagnostics' to say (#120).
 */

const inserting = (addsImages: boolean) => [
  "## What insert_html does",
  `- **Names**: \`named\` lists the nodes named with \`data-od-name\`, at most ${MAX_NAMED_NODES} (\`namedCut\` ` +
    "past that: get_tree finds the others). A layer without one is shown under what it is (its text, its " +
    "tag), with `named` false in reads.",
  `- **Clones**: \`<${CLONE_TAG} node="ID"></${CLONE_TAG}>\` is a copy of node ID as it was before the call, ` +
    "with new IDs. Its content replaces the text of the copy's one Text node, bold and other styled parts " +
    "included: write them again (`Pay <b>now</b>`). To change several, or one of " +
    `several, it holds only \`${CLONE_TEXT_TAG}\` elements: \`<${CLONE_TAG} node="ID"><${CLONE_TEXT_TAG} ` +
    `name="Value">99%</${CLONE_TEXT_TAG}></${CLONE_TAG}>\` replaces the text named Value by \`data-od-name\` ` +
    "or set_node_props: a name that is only shown does not count. An empty one empties its text.",
  addsImages
    ? "- **Images**: an `https` or `data:` URL, in an `<img>` or a background `url()`, is copied into the " +
      "library and rewritten to its `asset://<sha256>`. For one that cannot be (`image-not-added`), `cause` " +
      "says why."
    : "- **Images**: only an `asset://<sha256>` a design here has already: this server adds none. An `<img>` " +
      "with any other `src` is dropped, and a background loses its declaration. Draw a placeholder of its " +
      "size, and tell the user.",
  "- **Icons**: an inline `<svg>` is one Svg node, its markup sanitized, as set_svg does too: shapes, " +
    "gradients, filters and text, with their presentation attributes, and `url(#id)` or `href` to an `#id` " +
    "of the same svg. No token inside it: draw with `currentColor`, and put the token in the node's `color`.",
];

export function importTopic({ references, services }: Connection): string[] {
  const addsImages = services.has("assets");
  return [
    "# Porting a design from another tool",
    "For a screen exported as HTML or JSX, or taken from a codebase.",
    "",
    "## Steps",
    "1. **Tokens first.** Read get_tokens before any set_token: on a name the document already has, " +
      "set_token changes every artboard that uses it. For each variable of the source, reuse the " +
      "document's token when it holds the same value in every mode; when its name is taken by " +
      "another value, create it under another name (`--imported-brand`) and write that one in the " +
      "`var()`s you port; else create it under its own name. Dark values go in a mode: the " +
      "document's own, or a new one (add_mode).",
    "2. **The artboard**: create_artboard at the source's size, its outer styles in `style`.",
    "3. **Write HTML with inline styles**: the styles that its classes and its stylesheet stand for, on each " +
      "element. **No diagnostic warns of these two.** Braces are kept as text: write what `{…}` shows, with " +
      "loops and components written out (one item, then clones of it). And `<div />` does not close in HTML, " +
      "so what follows lands inside it: write `<div></div>`.",
    ...(addsImages
      ? [
          references
            ? "4. **Images of your machine** are uploaded first, as the `access` topic says: a local path is dropped."
            : "4. **Local images** go through add_image first: a local path in the HTML is dropped.",
        ]
      : ["4. **Images** do not come with it (below)."]),
    "5. **Insert one section at a time** with insert_html, named with `data-od-name`, and read the " +
      "diagnostics. Repair what they list, rather than inserting the section again:",
    "   - **Refused** declarations (`unsupported-property`, `unsupported-value`, `unsupported-unit`, " +
      "`unsupported-function`, `invalid-value`, `unknown-token`…" +
      `${addsImages ? ', and `image-not-added` with `attribute: "style"`' : ""}): the node is there without ` +
      "them. Give it the replacement with set_styles.",
    "   - **Changed**, and applied: `var-fallback-used` stored the fallback of a `var()` whose token does not " +
      "exist, `converted-element` made a `div` or a `span` of the tag. Often nothing to do.",
    "   - **Dropped** elements (`unsupported-element`, and " +
      `${addsImages ? '`image-not-added` with `attribute: "src"`' : "`unsupported-image-source`"}): there is ` +
      "no node to style. Insert what replaces them, in their parent at their `index`. What is dropped inside " +
      "an `<svg>` is put right with set_svg.",
    "6. **Compare** a screenshot with the source, section by section, then go through the `review` topic.",
    "",
    ...inserting(addsImages),
  ];
}
