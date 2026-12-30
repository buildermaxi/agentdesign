import {
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  html as parse5Html,
  Parser,
  type Token,
  type TreeAdapter,
} from "parse5";
import { isAssetReference } from "./assets.ts";
import type { CssDiagnosticReason } from "./css-parse.ts";
import {
  parseInlineStyle,
  resolveStyleValue,
  type Styles,
  wrappedWhiteSpace,
} from "./css-styles.ts";
import {
  IMAGE_TAG,
  isTag,
  isValidName,
  type Node,
  type NodeTag,
  normalizeText,
  SVG_TAG,
  type Tag,
} from "./document.ts";
import {
  normalizeRichText,
  PRESERVING_WHITE_SPACE,
  preservesWhiteSpace,
  RANGE_PROPERTIES,
  type RichText,
  spliceRichText,
  type TextRange,
} from "./rich-text.ts";
import { enterTag, type NestingContext, nestingViolation, PAGE_CONTEXT } from "./nesting.ts";
import { isSvgRoot, sanitizeSvgElement, SVG_ROOT_STYLES, type SvgDiagnosticReason } from "./svg.ts";
import type { Tokens } from "./tokens.ts";
import { listedUpTo } from "./unknown-ids.ts";

type Element = DefaultTreeAdapterTypes.Element;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** A node read from HTML, before it gets an ID and a place in a document. */
export type ImportedNode = {
  type: Node["type"];
  /** `img` exactly when `type` is `Image`, `svg` exactly when it is `Svg`. */
  tag: NodeTag;
  /** Present only when one was given: see `nodeName`. */
  name?: string;
  styles: Styles;
  hidden: boolean;
  locked: boolean;
  /** Present exactly when `type` is `Text`. */
  text?: string;
  /** A Text node's styled ranges, canonical, present only when there is one (`TextRange`). */
  ranges?: TextRange[];
  /** An asset reference, present exactly when `type` is `Image`. */
  src?: string;
  /** Sanitized, canonical SVG markup (`isCanonicalSvg`), present exactly when `type` is `Svg`. */
  markup?: string;
  /** Always empty for a Text, an Image or an Svg node. */
  children: ImportedNode[];
};

export type ImportDiagnosticReason =
  /**
   * An element dropped with all its content (`script`, `math`, `input`, a `br` in a flex or grid
   * container…), or, inside an
   * `svg`, an element the sanitizer does not keep (`script`, `foreignObject`, `image`…).
   */
  | "unsupported-element"
  /**
   * An `img` dropped because its `src` is missing or is not an image of the library
   * (`asset://<sha256>`): an `http(s)` URL, a `data:` URL, a path. `value` is the source.
   */
  | "unsupported-image-source"
  /** An element whose tag is not accepted, kept as a `span` or a `div`. */
  | "converted-element"
  /** An element dropped with all its content: its tag cannot sit where it is (`div` in `p`…). */
  | "invalid-nesting"
  /**
   * An attribute other than `style` and the `data-od-*` ones (and an `img`'s `src` and empty `alt`,
   * and what the svg sanitizer keeps), dropped.
   */
  | "unsupported-attribute"
  /**
   * A `data-od-type` other than `Frame` or `Text`, `Text` on an element with child elements,
   * `Image` (`Svg`) on another element than `img` (`svg`), or anything but `Image` (`Svg`) on an
   * `img` (`svg`).
   */
  | "invalid-type"
  /** A `data-od-name` that is not a valid name. */
  | "invalid-name"
  /**
   * An `<od-clone>` with no `node` attribute, or whose `node` is not a node of the document (with
   * no document, every one): dropped.
   */
  | "unknown-clone"
  /**
   * An `<od-clone>` with content (a replacement text) whose copy has no Text node, or several: the
   * content is dropped and the copy keeps its text.
   */
  | "clone-text-ambiguous"
  /**
   * An `<od-text>` of an `<od-clone>` with no `name`, or whose `name` was given to no Text node of
   * the subtree copied: dropped. `value` is the name.
   */
  | "clone-text-unknown"
  /**
   * An `<od-text>` whose `name` was given to several Text nodes of the subtree copied, which all
   * keep their text, or that an `<od-text>` before it already has: dropped. `value` is the name.
   */
  | "clone-text-ambiguous-name"
  /** A `data-od-hidden` or `data-od-locked` other than `true`. */
  | "invalid-flag"
  /** A start tag the HTML parser ignores (`html`, `body`, `td` outside a table…), and its attributes. */
  | "ignored-tag"
  /** An element the HTML parser creates on its own: an empty `p` for a `</p>` with no open `p`. */
  | "implied-element"
  /**
   * An element the HTML parser closes before its end tag, because the start tag that follows cannot
   * nest in it (`button` in `button`, `a` in `a`, `h2` in `h1`, an HTML element in an `svg`).
   * `tag` is that start tag. Not reported for an end tag HTML lets one leave out (`p`, `li`…).
   */
  | "implied-end-tag"
  /** An end tag that closes no open element, which the HTML parser ignores. */
  | "ignored-end-tag"
  /** A declaration of the `style` attribute, rejected. */
  | CssDiagnosticReason
  /** What the svg sanitizer drops inside an `svg` (see `sanitizeSvgElement`). */
  | SvgDiagnosticReason;

/** Something `importHtml` did not keep as written, and why. */
export type ImportDiagnostic = {
  reason: ImportDiagnosticReason;
  message: string;
  /** The element concerned, as written (lowercase), or as `parse5` names it inside an `svg`. */
  tag: string;
  attribute?: string;
  property?: string;
  value?: string;
};

export type ImportHtmlResult = { nodes: ImportedNode[]; diagnostics: ImportDiagnostic[] };

export type ImportHtmlOptions = {
  /**
   * The nodes go into a flex or grid container: text at the top level is read as in one (no node
   * for a whitespace-only run, no edge space kept). Otherwise it is read as in a block parent.
   */
  flexParent?: boolean;
  /**
   * The `white-space` the nodes inherit from where they go, if any: `text-wrap` makes a text wrap
   * under a `nowrap` (`wrappedWhiteSpace`).
   */
  whiteSpace?: string | undefined;
  /**
   * The subtree an `<od-clone node="ID">` stands for: a fresh copy of node `ID` and everything under
   * it, or `undefined` when there is no such node. Without it, every `<od-clone>` is unknown.
   */
  clone?: CloneSource;
  /**
   * Called for each node whose name `html` writes, in document order: an element with a valid
   * `data-od-name`, or the copy of an `od-clone` whose own `data-od-name` names it. Not the nodes a
   * copy brings with the names they already had.
   */
  named?: (node: ImportedNode) => void;
  /**
   * The `src` of `img` elements the caller could not add to the library and reports itself (#129):
   * such an `img` is dropped with no diagnostic of the import.
   */
  notAdded?: ReadonlySet<string>;
};

/** See `ImportHtmlOptions.clone`. */
export type CloneSource = (nodeId: string) => ImportedNode | undefined;

/**
 * The element that stands for a copy of an existing subtree, to save writing it again:
 * `<od-clone node="ID"></od-clone>`, or `<od-clone node="ID" />`. The copy keeps everything the node
 * has (name, styles, flags, text, children) and must fit where it lands, like any element. Three
 * overrides change it (#149): `style`, merged into the root's styles; `data-od-name`, the root's
 * name; and its content, inline markup read as `setText { html }` reads it, which replaces the text
 * of the copy's one Text node (`clone-text-ambiguous` when it has none or several). Whitespace-only
 * content changes nothing. Any other attribute is dropped with a diagnostic. When the copy has
 * several texts, its content is one `CLONE_TEXT_TAG` per text to replace instead.
 */
export const CLONE_TAG = "od-clone";
/**
 * Directly in a `CLONE_TAG`, the new text of one Text node of the copy (#198):
 * `<od-text name="Value">99%</od-text>`. `name` is the one given to that node in the subtree copied,
 * never a derived one, which is the text itself. Its content is read as `setText { html }` reads it:
 * none empties the text.
 */
export const CLONE_TEXT_TAG = "od-text";
/** The attribute of `CLONE_TEXT_TAG` that names the Text node. */
const CLONE_TEXT_ATTRIBUTE = "name";
/** The attribute of `CLONE_TAG` that names the node to copy. */
const CLONE_ATTRIBUTE = "node";
/** The other attributes `CLONE_TAG` reads: overrides of the copy's root. */
const CLONE_OVERRIDES: ReadonlySet<string> = new Set(["style", "data-od-name"]);

const FORM_CONTROLS: ReadonlySet<string> = new Set(["input", "textarea", "select"]);
/**
 * Dropped with all their content: scripts, embedded content, form controls and void elements. An
 * `svg` is not an HTML element: it is read as an Svg node, its content sanitized.
 */
const DROPPED: ReadonlySet<string> = new Set([
  "script",
  "style",
  "template",
  "noscript",
  // Embedded content. `img` is read as an Image node, or dropped for its source.
  "math",
  "iframe",
  "object",
  "embed",
  "video",
  "audio",
  "canvas",
  "picture",
  ...FORM_CONTROLS,
  // Void elements: they have no content to keep. An `hr` is drawn (`RULE_STYLES`).
  "br",
  "wbr",
  "area",
  "base",
  "col",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
]);

/** Text-level tags kept as a `span`. Any other tag that is not accepted becomes a `div`. */
const CONVERTED_TO_SPAN: ReadonlySet<string> = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "s",
  "small",
  "code",
  "kbd",
  "mark",
  "sub",
  "sup",
  "abbr",
  "cite",
  "q",
  "time",
]);

/** Parents that keep the leading and trailing space of their text (as in `normalizeText`). */
const INLINE_TAGS: ReadonlySet<NodeTag> = new Set(["span", "a", "label"]);
/** Stands for the tag of a parent whose own styles make it a flex container. */
const FLEX_CONTAINER = Symbol("flex container");
/**
 * The displays whose children are laid out as flex or grid items: Chrome renders no whitespace-only
 * run of text there, and gives a run of text no space next to an element.
 */
const ITEM_DISPLAYS: ReadonlySet<string> = new Set(["flex", "inline-flex", "grid", "inline-grid"]);

/** Whether a node with these styles lays out its children as flex or grid items. */
export function laysOutItems(styles: Readonly<Record<string, string>>, tokens: Tokens): boolean {
  const display = displayOf(styles, tokens);
  return display !== undefined && ITEM_DISPLAYS.has(display);
}

/** The `display` of these styles, read through its token when it is a `var()`. */
function displayOf(styles: Readonly<Record<string, string>>, tokens: Tokens): string | undefined {
  const display = styles.display;
  return display === undefined ? undefined : resolveStyleValue("display", display, tokens);
}
/** The displays of an inline-level box: a text keeps its space next to one, and inside one. */
const INLINE_DISPLAYS: ReadonlySet<string> = new Set([
  "inline",
  "inline-block",
  "inline-flex",
  "inline-grid",
]);

/**
 * Whether a box is inline-level: by its written `display` when it has one, else by its tag (in
 * `tags`: `INLINE_NEIGHBORS` for a sibling, `INLINE_TAGS` for a parent).
 */
function isInlineLevel(tag: NodeTag, display: string | undefined, tags: ReadonlySet<NodeTag>) {
  return display === undefined ? tags.has(tag) : INLINE_DISPLAYS.has(display);
}

/** The `display` an element's `style` attribute sets, once validated, through its token. */
function writtenDisplay(element: Element, tokens: Tokens): string | undefined {
  const style = element.attrs.find(({ name }) => name === "style")?.value;
  return style === undefined
    ? undefined
    : displayOf(parseInlineStyle(style, tokens).styles, tokens);
}

/** The nearest item before (`step` -1) or after (1) `items[index]` that is not hidden. */
function shownNeighbor(
  items: readonly Item[],
  index: number,
  step: 1 | -1,
  hooks: Hooks,
): Item | undefined {
  for (let j = index + step; j >= 0 && j < items.length; j += step) {
    const item = items[j] as Item;
    if (!isHiddenItem(item, hooks)) return item;
  }
  return undefined;
}

/**
 * Whether an item is an element the canvas does not show (`display: none`, `data-od-hidden`):
 * Chrome lays out the text around it as if it were not there.
 */
function isHiddenItem(item: Item, hooks: Hooks): boolean {
  if ("text" in item) return false;
  if (isCloneElement(item.element)) {
    const copy = hooks.clones.read(item.element)?.copy;
    return copy !== undefined && (copy.hidden || displayOf(copy.styles, hooks.tokens) === "none");
  }
  const hidden = item.element.attrs.some(
    ({ name, value }) => name === "data-od-hidden" && value === "true",
  );
  return hidden || writtenDisplay(item.element, hooks.tokens) === "none";
}

/** Siblings next to which a text keeps its space, outside a flex container, by default. */
const INLINE_NEIGHBORS: ReadonlySet<NodeTag> = new Set([
  "span",
  "a",
  "label",
  "button",
  "img",
  "svg",
]);

const READ_ATTRIBUTES = [
  "style",
  "data-od-type",
  "data-od-name",
  "data-od-hidden",
  "data-od-locked",
] as const;
type ReadAttribute = (typeof READ_ATTRIBUTES)[number];
const READ_ATTRIBUTE_SET: ReadonlySet<string> = new Set(READ_ATTRIBUTES);
/** What an `img` adds: its source, and an empty `alt`, which the export writes. */
const IMAGE_ATTRIBUTES: ReadonlySet<string> = new Set(["src", "alt"]);

/** A child of an element once comments are left out: adjacent text is merged into one run. */
type Item = { element: Element } | { text: string };

type Task =
  | {
      element: Element;
      context: NestingContext;
      out: ImportedNode[];
      /** The `white-space` it inherits, if any is set above it. */
      whiteSpace: string | undefined;
    }
  | { node: ImportedNode; out: ImportedNode[]; diagnostics?: ImportDiagnostic[] };

/**
 * Reads HTML into nodes, sanitized: only accepted tags (others are converted to `span` or `div`, or
 * dropped with their content), only `style` and `data-od-*` attributes, only valid styles. An `img`
 * whose `src` is an asset reference becomes an Image; any other `img` is dropped. An `svg` becomes
 * an Svg, its content sanitized (`sanitizeSvgElement`), its diagnostics joined to the others. Every
 * change from the input yields a diagnostic, except comments, which are ignored: the parser's own
 * changes (`ignored-tag`, `implied-element`, `implied-end-tag`, `ignored-end-tag`) first, then the
 * others in document order. The returned
 * tree follows the nesting rule from the top of a page. Pure: no IDs, no document. Never throws.
 * `options.flexParent` reads the top-level text as in the flex container it goes into. An
 * `<od-clone node="ID">` (`CLONE_TAG`) is replaced by `options.clone(ID)`, a copy of an existing
 * subtree with the element's overrides, or dropped with an `unknown-clone` diagnostic when there is
 * none.
 */
export function importHtml(
  html: string,
  tokens: Tokens,
  options: ImportHtmlOptions = {},
): ImportHtmlResult {
  const { notAdded } = options;
  const images =
    notAdded === undefined || notAdded.size === 0
      ? LIBRARY_IMAGES
      : { ...LIBRARY_IMAGES, reported: (src: string) => notAdded.has(src) };
  return runImport(html, tokens, options, images);
}

/**
 * How an import treats `img` elements. `importHtml` keeps an image of the library only;
 * `findKeptImages` keeps any source, to learn which `img` the import would keep once its source is
 * in the library, and where its `src` is written.
 */
export type ImageHooks = {
  /** True when an `img` with this `src` (`undefined`: none) is kept, as far as its source goes. */
  keeps(src: string | undefined): boolean;
  /** Called for each `img` kept as an Image node, in document order. */
  kept?(element: Element): void;
  /** Called for each element read as a node (an `img` before `kept`), in document order. */
  read?(element: Element): void;
  /** Parses with source locations, so `kept` can read where each attribute is written. */
  locations?: boolean;
  /** True for a `src` the caller reports itself: its `img`, not kept, is dropped silently. */
  reported?(src: string): boolean;
};

const LIBRARY_IMAGES: ImageHooks = { keeps: isAssetReference };

/** `importHtml`, with its handling of `img` elements given by `images`. */
export function runImport(
  html: string,
  tokens: Tokens,
  options: ImportHtmlOptions,
  images: ImageHooks,
): ImportHtmlResult {
  const nodes: ImportedNode[] = [];
  const diagnostics: ImportDiagnostic[] = [];
  const fragment = ReportingParser.parseFragment(html, diagnostics, images.locations === true);
  const stack: Task[] = [];
  const top = options.flexParent === true ? FLEX_CONTAINER : null;
  const clones = cloneReader(options.clone, tokens);
  const hooks: Hooks = { images, clones, tokens };
  const items = childItems(fragment.childNodes);
  pushChildren(stack, items, top, PAGE_CONTEXT, nodes, hooks, options.whiteSpace);

  // Iterative, so deeply nested HTML cannot overflow the call stack. Tasks pop in document order.
  for (let task = stack.pop(); task !== undefined; task = stack.pop()) {
    if ("node" in task) {
      // A text read from several elements reports on them where they are, in document order.
      for (const diagnostic of task.diagnostics ?? []) diagnostics.push(diagnostic);
      task.out.push(task.node);
      continue;
    }
    if (isCloneElement(task.element)) {
      const copy = readClone(task.element, task.context, diagnostics, clones);
      if (copy === null) continue;
      task.out.push(copy);
      const read = clones.read(task.element);
      if (read?.named === true) options.named?.(copy);
      if (read?.wraps === true) wrapUnder(task.whiteSpace, copy);
      // Its `style` is read into the copy's root, as an element's into its node.
      images.read?.(task.element);
      continue;
    }
    const node = readElement(task.element, task.context, tokens, diagnostics, images);
    if (node === null) continue;
    task.out.push(node.node);
    if (node.wraps) wrapUnder(task.whiteSpace, node.node);
    if (node.named) options.named?.(node.node);
    images.read?.(task.element);
    if (node.node.type === "Image") images.kept?.(task.element);
    if (node.items !== null) {
      const context = enterTag(task.context, node.node.tag);
      // In a flex container, Chrome makes each run of text its own item, and renders none that is
      // only white space: the text is read as in a block parent with no inline neighbor.
      const parent = laysOutItems(node.node.styles, tokens) ? FLEX_CONTAINER : node.node;
      const inherited = node.node.styles["white-space"] ?? task.whiteSpace;
      pushChildren(stack, node.items, parent, context, node.node.children, hooks, inherited);
    }
  }
  return { nodes, diagnostics };
}

/** Gives `node`, whose `text-wrap` makes its text wrap, the `white-space` that does (`wrapsText`). */
function wrapUnder(inherited: string | undefined, node: ImportedNode): void {
  const wrapped = wrappedWhiteSpace(node.styles, inherited);
  if (wrapped !== undefined) node.styles = { ...node.styles, "white-space": wrapped };
}

/**
 * `parseFragment` with a report of what the parser does on its own, which the tree no longer
 * shows: start tags it ignores (`html`, `body`, `td` outside a table…) with their attributes, the
 * empty `p` it creates for a `</p>` that closes nothing, the elements it closes because a start tag
 * cannot nest in them (`button` in `button`…), and end tags that close nothing. Its token handlers
 * see every tag in reading order, after the tokenizer has skipped raw text and comments. Each case
 * is judged once the parser has handled the tag, so where it lands is known: nothing is reported
 * inside an element the import drops, since none of it makes a node.
 */
class ReportingParser extends Parser<DefaultTreeAdapterMap> {
  diagnostics: ImportDiagnostic[] = [];
  /** Elements created so far, through the tree adapter. */
  private created = 0;
  /** Open elements the import drops (`template`, `select`, `math`…), kept up to date on push and pop. */
  private dropped = 0;
  /** True while the parser handles a `</p>` end tag. */
  private closingP = false;
  /** While the parser handles a tag: the elements it pops, innermost first, and those it creates. */
  private handling: { popped: ParentNode[]; fresh: Set<ParentNode> } | null = null;
  /**
   * Per tag name, how many end tags to come are already explained, so closing nothing is no news:
   * one per start tag ignored, and per element closed earlier than written.
   */
  private explained = new Map<string, number>();

  static parseFragment(
    html: string,
    diagnostics: ImportDiagnostic[],
    sourceCodeLocationInfo: boolean,
  ): DefaultTreeAdapterTypes.DocumentFragment {
    let parser: ReportingParser | undefined;
    // The parser creates elements through its tree adapter: the only way to see which tags make one.
    const treeAdapter: TreeAdapter<DefaultTreeAdapterMap> = {
      ...defaultTreeAdapter,
      createElement(tagName, namespaceURI, attrs) {
        const element = defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
        if (parser !== undefined) parser.elementCreated(element);
        return element;
      },
    };
    parser = ReportingParser.getFragmentParser(null, {
      treeAdapter,
      sourceCodeLocationInfo,
    }) as ReportingParser;
    parser.diagnostics = diagnostics;
    parser.tokenizer.write(html, true);
    return parser.getFragment();
  }

  override onItemPush(node: ParentNode, tid: number, isTop: boolean): void {
    if (isDroppedElement(node)) this.dropped++;
    super.onItemPush(node, tid, isTop);
  }

  override onItemPop(node: ParentNode, isTop: boolean): void {
    if (isDroppedElement(node)) this.dropped--;
    this.handling?.popped.push(node);
    super.onItemPop(node, isTop);
  }

  override onStartTag(token: Token.TagToken): void {
    const before = this.created;
    const { closed, opened: created } = this.handle(() => super.onStartTag(token));
    // Closed by the start tag, which cannot nest in them. An element whose end tag HTML lets one
    // leave out (`<p>a<p>b`) is closed as written: a stray end tag of it is reported if it comes.
    const opened = token.tagName;
    // The adoption agency (`a` in `a`) does not close from the inside out: the element in conflict
    // is the one of the same tag, when there is one.
    const outer = closed.find((element) => element.tagName === opened) ?? closed.at(-1);
    if (outer !== undefined && this.dropped === 0 && closed.some(hasRequiredEndTag)) {
      // A formatting element the parser reopens at once (`<a><b><a>` reopens the `b`) gets its own
      // end tag: that one closes something, and explains nothing.
      const reopened = new Map<string, number>();
      for (const element of created) {
        if (element === this.openElements.current) continue;
        const name = element.tagName.toLowerCase();
        reopened.set(name, (reopened.get(name) ?? 0) + 1);
      }
      for (const element of closed) {
        const name = element.tagName.toLowerCase();
        const pending = reopened.get(name) ?? 0;
        if (pending > 0) reopened.set(name, pending - 1);
        else this.explain(name);
      }
      const which =
        outer.tagName === opened
          ? `the first \`${opened}\` before the second`
          : `the \`${outer.tagName}\` before the \`${opened}\``;
      this.diagnostics.push({
        reason: "implied-end-tag",
        tag: opened,
        message: `\`<${outer.tagName}>\` cannot contain \`<${opened}>\`: the HTML parser closed ${which}. Check the nesting.`,
      });
    }
    // HTML ignores `/>` on an unknown element, so `<od-clone node="a"/><p>x</p>` would put the `p`
    // inside the clone. `/>` closes it, as an agent means it to: content goes between two tags. The
    // same for an `od-text`, which would hold the next one.
    const current = this.openElements.current;
    if (
      token.selfClosing &&
      current !== undefined &&
      "tagName" in current &&
      current.tagName === token.tagName &&
      (isCloneElement(current) || isCloneText(current))
    ) {
      this.openElements.pop();
    }
    // A start tag that creates no element was ignored by the parser, attributes included.
    if (this.created !== before || this.dropped > 0) return;
    this.explain(token.tagName);
    const names = token.attrs.map(({ name }) => name);
    const attributes = names.length === 0 ? "" : `, with its attributes (${names.join(", ")})`;
    this.diagnostics.push({
      reason: "ignored-tag",
      tag: token.tagName,
      message: `\`<${token.tagName}>\` is ignored by the HTML parser here${attributes}: its content is kept.`,
    });
  }

  override onEndTag(token: Token.TagToken): void {
    // The parser hands an end tag back to itself (once a table's white space is read, or out of a
    // `select` in a table): the outer call accounts for the whole token, once.
    if (this.handling !== null) {
      super.onEndTag(token);
      return;
    }
    const before = this.created;
    const name = token.tagName.toLowerCase();
    this.closingP = name === "p";
    let closed: Element[];
    try {
      closed = this.handle(() => super.onEndTag(token)).closed;
    } finally {
      this.closingP = false;
    }
    if (closed.length > 0 || this.created !== before) {
      // An element closed by another's end tag (`<div><span>a</div>`): its own end tag, if it
      // comes, closes nothing, and that is no news. The tree still reads as written. Not for what
      // a dropped element holds, which makes no node: from the outermost in, none past one.
      if (this.dropped > 0) return;
      for (const element of closed.toReversed()) {
        const closedName = element.tagName.toLowerCase();
        if (closedName !== name && hasRequiredEndTag(element) && acceptedTag(element) !== null) {
          this.explain(closedName);
        }
        if (isDroppedElement(element)) break;
      }
      return;
    }
    if (this.dropped > 0) return;
    const pending = this.explained.get(name) ?? 0;
    if (pending > 0) {
      this.explained.set(name, pending - 1);
      return;
    }
    this.diagnostics.push({
      reason: "ignored-end-tag",
      tag: name,
      message: `\`</${name}>\` closes no open \`${name}\`: the HTML parser ignores it. Check the nesting.`,
    });
  }

  /**
   * Runs the parser's handling of one tag: returns the elements open before it that it closed,
   * innermost first, and the elements it created that are still open.
   */
  private handle(run: () => void): { closed: Element[]; opened: Element[] } {
    const handling = { popped: [] as ParentNode[], fresh: new Set<ParentNode>() };
    this.handling = handling;
    try {
      run();
    } finally {
      this.handling = null;
    }
    const closed = handling.popped.filter(
      (node): node is Element => "tagName" in node && !handling.fresh.has(node),
    );
    const popped = new Set(handling.popped);
    const opened = [...handling.fresh].filter(
      (node): node is Element => "tagName" in node && !popped.has(node),
    );
    return { closed, opened };
  }

  /** `tagName` lowercase: an end tag outside an `svg` is, whatever case the element was given. */
  private explain(tagName: string): void {
    const name = tagName.toLowerCase();
    this.explained.set(name, (this.explained.get(name) ?? 0) + 1);
  }

  private elementCreated(element: Element): void {
    this.created++;
    this.handling?.fresh.add(element);
    // A `p` created while handling `</p>`: the end tag closed no open `p`.
    if (element.tagName !== "p" || !this.closingP || this.dropped > 0) return;
    this.diagnostics.push({
      reason: "implied-element",
      tag: "p",
      message:
        "`</p>` closes no open `p`: the HTML parser reads it as an empty `<p></p>`. " +
        "Check the nesting: a `p` only holds span, a, label, button, img and svg.",
    });
  }
}

/** Elements whose end tag HTML lets one leave out: closing one before it is how HTML reads it. */
const OPTIONAL_END_TAGS: ReadonlySet<string> = new Set([
  "p",
  "li",
  "dt",
  "dd",
  "option",
  "optgroup",
  "rb",
  "rt",
  "rtc",
  "rp",
  "caption",
  "colgroup",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "html",
  "head",
  "body",
]);

function hasRequiredEndTag(element: Element): boolean {
  return element.namespaceURI !== parse5Html.NS.HTML || !OPTIONAL_END_TAGS.has(element.tagName);
}

/**
 * True for an element, on the parser's stack, whose content makes no node of the import: one it
 * drops with its content, or any element outside the HTML namespace (an `svg` and what is inside
 * it, which the svg sanitizer reports on). An `od-clone` is not one: its content is a replacement
 * text, read as `setText { html }` reads it, parser's changes reported.
 */
function isDroppedElement(node: DefaultTreeAdapterTypes.ParentNode): boolean {
  return (
    "tagName" in node &&
    !isCloneElement(node) &&
    (node.namespaceURI !== parse5Html.NS.HTML || acceptedTag(node) === null)
  );
}

/**
 * Converts one element, without its children. Returns `null` when it is dropped, and the items to
 * read as its children when it is a Frame.
 */
function readElement(
  element: Element,
  context: NestingContext,
  tokens: Tokens,
  diagnostics: ImportDiagnostic[],
  images: ImageHooks,
): { node: ImportedNode; items: Item[] | null; named: boolean; wraps: boolean } | null {
  const written = element.tagName;
  const report = (
    reason: ImportDiagnosticReason,
    message: string,
    extra: Partial<Pick<ImportDiagnostic, "attribute" | "property" | "value">> = {},
  ) => {
    diagnostics.push({ reason, message, tag: written, ...extra });
  };

  const tag = acceptedTag(element);
  if (tag === null) {
    const instead = FORM_CONTROLS.has(written) ? " Draw the control with a `div`." : "";
    report(
      "unsupported-element",
      `\`<${written}>\` is not supported: dropped with its content.${instead}`,
    );
    return null;
  }
  const src = tag === IMAGE_TAG ? imageSource(element) : undefined;
  if (tag === IMAGE_TAG && !images.keeps(src)) {
    const message =
      src === undefined
        ? "`<img>` has no `src`: dropped."
        : `\`<img src="${src}">\`: only an image of the library is kept, \`asset://\` followed by ` +
          "its SHA-256: dropped.";
    if (src === undefined || images.reported?.(src) !== true) {
      report(
        "unsupported-image-source",
        message,
        src === undefined ? {} : { attribute: "src", value: src },
      );
    }
    return null;
  }
  // What HTML gives a text-level tag (bold, monospace…) is written on the `span` it becomes, and
  // what draws an `hr` on its `div`.
  const given = tag === written ? {} : htmlStyles(element, tokens);
  if (tag !== written) report("converted-element", convertedMessage(written, tag, given));
  const violation = nestingViolation(context, tag);
  if (violation !== undefined) {
    report("invalid-nesting", `${violation.message} Dropped with its content.`);
    return null;
  }

  const attributes: Partial<Record<ReadAttribute, string>> = {};
  for (const { name, value, namespace } of element.attrs) {
    if (READ_ATTRIBUTE_SET.has(name) && !namespace) attributes[name as ReadAttribute] = value;
    else if (tag === SVG_TAG) {
      // The svg sanitizer reads the root's other attributes, and reports what it drops.
    } else if (
      tag === IMAGE_TAG &&
      IMAGE_ATTRIBUTES.has(name) &&
      (name === "src" || value === "")
    ) {
      // The source is read above; an empty `alt` is what the export writes.
    } else
      report("unsupported-attribute", `\`${name}\` is not supported: dropped.`, {
        attribute: name,
      });
  }

  // An `img` is void, and an `svg`'s content is its markup: neither has child items.
  const leaf = tag === IMAGE_TAG || tag === SVG_TAG;
  const items = leaf ? [] : childItems(element.childNodes);
  const hasElements = items.some((item) => "element" in item);
  // The element's own styles decide how its text reads: read once here without reporting, the
  // diagnostics come with the `style` attribute below.
  const own = leaf ? {} : parseInlineStyle(attributes.style ?? "", tokens).styles;
  const preserve =
    !leaf &&
    (PRESERVING_WHITE_SPACE.has(own["white-space"] ?? "") ||
      (written === "pre" && own["white-space"] === undefined));
  // In a flex or grid container each child element is an item of its own: not part of a text,
  // unless the element says it is a Text (an export of a Text node that lays out its content).
  const rich =
    leaf || (hasElements && laysOutItems(own, tokens) && attributes["data-od-type"] !== "Text")
      ? null
      : !preserve && NO_TEXT_IN.has(element)
        ? NO_TEXT
        : readRich(items, tag as Tag, preserve, tokens);
  const inferred =
    tag === IMAGE_TAG
      ? "Image"
      : tag === SVG_TAG
        ? "Svg"
        : rich !== null && rich.text !== ""
          ? "Text"
          : "Frame";
  let type: Node["type"] = inferred;
  const declared = attributes["data-od-type"];
  const fits = leaf
    ? declared === inferred
    : declared === "Frame" || (declared === "Text" && rich !== null);
  if (fits) {
    type = declared as Node["type"];
  } else if (declared !== undefined) {
    report(
      "invalid-type",
      leaf
        ? `\`data-od-type\` must be \`${inferred}\` on an \`${tag}\`: read as an ${inferred}.`
        : declared === "Text"
          ? `\`data-od-type="Text"\` on an element whose content is not only text, \`<br>\` and inline formatting: read as a ${inferred}.`
          : declared === "Image" || declared === "Svg"
            ? `\`data-od-type="${declared}"\` is only for an \`${declared === "Image" ? IMAGE_TAG : SVG_TAG}\`: read as a ${inferred}.`
            : `\`data-od-type\` must be \`Frame\` or \`Text\`: read as a ${inferred}.`,
      { attribute: "data-od-type", value: declared },
    );
  }

  // A node with no valid name of its own has none: what is shown is derived (`nodeName`).
  const declaredName = attributes["data-od-name"];
  const named = declaredName !== undefined && isValidName(declaredName);
  if (declaredName !== undefined && !named) {
    report(
      "invalid-name",
      "`data-od-name` must be a non-empty string with no control character: dropped, the layer is " +
        "named after its content or tag.",
      { attribute: "data-od-name", value: declaredName },
    );
  }

  const flag = (attribute: "data-od-hidden" | "data-od-locked"): boolean => {
    const value = attributes[attribute];
    if (value === undefined || value === "true") return value === "true";
    report("invalid-flag", `\`${attribute}\` must be \`true\` or absent: read as false.`, {
      attribute,
      value,
    });
    return false;
  };
  const hidden = flag("data-od-hidden");
  const locked = flag("data-od-locked");

  let styles: Styles = {};
  let wraps = false;
  const style = attributes.style;
  if (style !== undefined) {
    const parsed = parseInlineStyle(style, tokens);
    styles = parsed.styles;
    wraps = parsed.wraps === true;
    for (const { reason, message, property, value } of parsed.diagnostics) {
      // Kept in the markup, or reported, by the sanitizer.
      if (type === "Svg" && SVG_ROOT_STYLES.has(property)) continue;
      report(reason, message, { attribute: "style", property, value });
    }
  }

  styles = { ...given, ...styles };

  // A preserving `white-space` is a Text node's only: any other node drops it.
  const whiteSpace = styles["white-space"];
  if (type !== "Text" && whiteSpace !== undefined && PRESERVING_WHITE_SPACE.has(whiteSpace)) {
    const { "white-space": _dropped, ...kept } = styles;
    styles = kept;
    report(
      "unsupported-value",
      `\`white-space: ${whiteSpace}\` keeps a text's whitespace: only a Text node takes it, and ` +
        `this element is read as ${type === "Frame" ? "a Frame (no text of its own; the texts inside it collapse)" : `an ${type}`}: dropped.`,
      { attribute: "style", property: "white-space", value: whiteSpace },
    );
  }

  const base = {
    ...(named ? { name: declaredName } : {}),
    tag,
    styles,
    hidden,
    locked,
    children: [],
  };
  if (type === "Image") return { node: { type, ...base, src }, items: null, named, wraps };
  if (type === "Svg") {
    const sanitized = sanitizeSvgElement(element, (attribute) => READ_ATTRIBUTE_SET.has(attribute));
    // One by one: spreading a million arguments overflows the call stack.
    for (const diagnostic of sanitized.diagnostics) diagnostics.push(diagnostic);
    return { node: { type, ...base, markup: sanitized.markup }, items: null, named, wraps };
  }
  // Neither an `img` nor an `svg`: `type` is only `Image` or `Svg` on one.
  if (type === "Text" && rich !== null) {
    // A `pre` keeps its whitespace: said in the styles, since it becomes a `div`.
    if (written === "pre" && styles["white-space"] === undefined) {
      styles = { ...styles, "white-space": wraps ? "pre-wrap" : "pre" };
    }
    for (const diagnostic of rich.diagnostics) diagnostics.push(diagnostic);
    const node: ImportedNode = { type, ...base, text: rich.text };
    if (rich.ranges.length > 0) node.ranges = rich.ranges;
    node.styles = styles;
    return { node, items: null, named, wraps };
  }
  return { node: { type, ...base }, items, named, wraps };
}

/**
 * What draws an `hr` converted to `div`: the line and the margins of Chromium's `html.css`. HTML
 * draws an inset border on the four sides of an empty box; the top one is the line one sees.
 */
const RULE_STYLES: Styles = {
  "margin-top": "0.5em",
  "margin-bottom": "0.5em",
  "border-top-width": "1px",
  "border-top-style": "solid",
  "border-top-color": "gray",
};

/** The styles of `RULE_STYLES` an `hr` with the styles `own` still needs, and its border widths. */
function ruleStyles(own: Readonly<Styles>): Styles {
  const given = { ...RULE_STYLES };
  // HTML's gray is the `color` of the `hr`: one of its own colors the line.
  if (own.color !== undefined) delete given["border-top-color"];
  // A side it draws itself has HTML's width, not the initial `medium`.
  for (const side of ["right", "bottom", "left"]) {
    const line = own[`border-${side}-style`] ?? "none";
    if (line !== "none" && line !== "hidden") given[`border-${side}-width`] = "1px";
  }
  return given;
}

/**
 * The styles HTML gives a converted element that its own `style` does not set, so that the node
 * renders as the element did: a text-level one converted to `span` (`givenStyles`: `strong` is
 * `font-weight: bolder`, `code` `font-family: monospace`…), or an `hr` (`RULE_STYLES`). Empty for
 * any other element.
 */
function htmlStyles(element: Element, tokens: Tokens): Styles {
  const written = element.tagName;
  if (written === "hr") {
    const style = element.attrs.find(({ name, namespace }) => name === "style" && !namespace);
    const own = parseInlineStyle(style?.value ?? "", tokens).styles;
    return unset(ruleStyles(own), own);
  }
  if (!CONVERTED_TO_SPAN.has(written) || !Object.hasOwn(FORMATTING_STYLES, written)) return {};
  const given = givenStyles(element);
  const style = element.attrs.find(({ name, namespace }) => name === "style" && !namespace)?.value;
  if (style === undefined) return given;
  return unset(given, parseInlineStyle(style, tokens).styles);
}

/** The styles of `given` that `own` does not set. */
function unset(given: Readonly<Styles>, own: Readonly<Styles>): Styles {
  return Object.fromEntries(
    Object.entries(given).filter(([property]) => !Object.hasOwn(own, property)),
  );
}

/** The message of a `converted-element` diagnostic: what the element became, and what it keeps. */
function convertedMessage(written: string, tag: NodeTag, given: Readonly<Styles>): string {
  const converted = `\`<${written}>\` is not an accepted tag: converted to \`${tag}\``;
  const declarations = Object.entries(given).map(([property, value]) => `${property}: ${value}`);
  if (declarations.length > 0) {
    const what = declarations.length === 1 ? "the style" : "the styles";
    return `${converted}, with \`${declarations.join("; ")}\`, ${what} HTML gives it.`;
  }
  if (written === "q") {
    return (
      `${converted}. Its quotes are generated content (\`content\`), which inline styles cannot ` +
      "set: lost."
    );
  }
  return `${converted}.`;
}

/** The `src` attribute of an element, as written, or `undefined` when it has none. */
function imageSource(element: Element): string | undefined {
  return element.attrs.find(({ name }) => name === "src")?.value;
}

/**
 * Pushes the children of a Frame (or of the fragment, when `parentTag` is `null`) on the stack, in
 * reverse so they pop in order. Direct text becomes an anonymous `span` Text node, its whitespace
 * collapsed, then its leading (trailing) space dropped unless an inline neighbor precedes (follows)
 * it, or, as first (last) child, unless the parent is inline. Outside a flex container, a run of
 * text, `<br>` and inline formatting elements (`b`, `span` with text styles…) that holds text with
 * an element, or several elements, is one such Text, the formatting read into its ranges: a
 * sentence with a bold word is one text. In a flex container (`FLEX_CONTAINER`) nothing is an inline
 * neighbor, and each run of text and each element is an item of its own. Text left empty makes no
 * node.
 */
function pushChildren(
  stack: Task[],
  items: readonly Item[],
  parent: Pick<ImportedNode, "tag" | "styles"> | typeof FLEX_CONTAINER | null,
  context: NestingContext,
  out: ImportedNode[],
  hooks: Hooks,
  whiteSpace: string | undefined,
): void {
  const flex = parent === FLEX_CONTAINER;
  const inlineParent =
    parent !== null &&
    !flex &&
    isInlineLevel(parent.tag, displayOf(parent.styles, hooks.tokens), INLINE_TAGS);
  const isNeighbor = (item: Item) => !flex && isInlineNeighbor(item, context, hooks);
  const units = flex ? items.map((_, i) => ({ from: i, to: i + 1 })) : textRuns(items, hooks);
  for (let u = units.length - 1; u >= 0; u--) {
    const { from, to } = units[u] as { from: number; to: number };
    const first = items[from] as Item;
    // A lone `<br>` between an element's other children is a line break of its own: an anonymous
    // Text holding it. At the top of the HTML, nothing holds it: dropped, as before.
    const lineBreak = parent !== null && !flex && "element" in first && isBreak(first.element);
    if (to - from === 1 && "element" in first && !lineBreak) {
      stack.push({ element: first.element, context, out, whiteSpace });
      continue;
    }
    let rich: RichRead;
    if (to - from === 1 && "text" in first) {
      rich = { text: normalizeText(toSpaces(first.text), "span"), ranges: [], diagnostics: [] };
    } else {
      // `textRuns` only groups what `readRich` reads.
      rich = readRich(items.slice(from, to), "span", false, hooks.tokens) as RichRead;
    }
    // A hidden element is skipped: the text is next to what follows it.
    const before = shownNeighbor(items, from, -1, hooks);
    const after = shownNeighbor(items, to - 1, 1, hooks);
    let text: RichText = rich;
    if (text.text.startsWith(" ") && !(before ? isNeighbor(before) : inlineParent)) {
      text = spliceRichText(text, 0, 1, "");
    }
    if (text.text.endsWith(" ") && !(after ? isNeighbor(after) : inlineParent)) {
      text = spliceRichText(text, text.text.length - 1, text.text.length, "");
    }
    if (text.text === "") {
      if (rich.diagnostics.length > 0) {
        stack.push({ node: EMPTY_TEXT, out: [], diagnostics: rich.diagnostics });
      }
      continue;
    }
    const node: ImportedNode = {
      type: "Text",
      tag: "span",
      styles: {},
      hidden: false,
      locked: false,
      text: text.text,
      children: [],
    };
    if (text.ranges.length > 0) node.ranges = text.ranges;
    stack.push({ node, out, diagnostics: rich.diagnostics });
  }
}

/** Stands for a text that came out empty, to report on its elements all the same. */
const EMPTY_TEXT: ImportedNode = {
  type: "Text",
  tag: "span",
  styles: {},
  hidden: false,
  locked: false,
  text: "",
  children: [],
};

/**
 * Splits the children of a block parent into what is read one by one (an element alone, or a run
 * of text alone) and runs read as one text: consecutive text, `<br>` and formatting elements
 * (`formattingStyles`) where there is a `<br>`, text that is not only whitespace next to an
 * element, or several elements, and that `readRich` can read (no style it cannot flatten).
 */
function textRuns(items: readonly Item[], hooks: Hooks): { from: number; to: number }[] {
  const units: { from: number; to: number }[] = [];
  const inText = (item: Item) =>
    "text" in item ||
    isBreak(item.element) ||
    formattingStyles(item.element, hooks.tokens) !== null;
  for (let i = 0; i < items.length;) {
    if (!inText(items[i] as Item)) {
      units.push({ from: i, to: i + 1 });
      i++;
      continue;
    }
    let end = i;
    while (end < items.length && inText(items[end] as Item)) end++;
    const run = items.slice(i, end);
    const elements = run.filter((item) => "element" in item);
    const grouped =
      elements.length > 0 &&
      (elements.length > 1 ||
        elements.some((item) => isBreak(item.element)) ||
        run.some((item) => "text" in item && /[^ \t\n\r\f]/.test(item.text))) &&
      readRich(run, "span", false, hooks.tokens) !== null;
    if (grouped) units.push({ from: i, to: end });
    else for (let j = i; j < end; j++) units.push({ from: j, to: j + 1 });
    i = end;
  }
  return units;
}

/** Text from HTML source as collapsed text reads it: every HTML whitespace is a space, not a break. */
function toSpaces(text: string): string {
  return text.replaceAll(/[\t\n\r\f]/g, " ");
}

function isBreak(element: Element): boolean {
  return element.tagName === "br" && element.namespaceURI === parse5Html.NS.HTML;
}

/**
 * The styles HTML gives the inline formatting elements a text reads into its ranges (Chromium's
 * `html.css`), made explicit, so the range renders as the element did. A `q` is not one: its quotes
 * are generated content.
 */
const FORMATTING_STYLES: Readonly<Record<string, Styles>> = {
  span: {},
  b: { "font-weight": "bolder" },
  strong: { "font-weight": "bolder" },
  i: { "font-style": "italic" },
  em: { "font-style": "italic" },
  cite: { "font-style": "italic" },
  u: { "text-decoration-line": "underline" },
  s: { "text-decoration-line": "line-through" },
  small: { "font-size": "smaller" },
  code: { "font-family": "monospace" },
  kbd: { "font-family": "monospace" },
  mark: { "background-color": "yellow", color: "black" },
  sub: { "vertical-align": "sub", "font-size": "smaller" },
  sup: { "vertical-align": "super", "font-size": "smaller" },
  abbr: {},
  time: {},
};

/**
 * The styles an inline formatting element gives its text (HTML's own, then its `style`), or `null`
 * when it is not part of a text but a node: another tag, a `data-od-*` attribute (a layer the
 * author named or typed), or a style no range takes (padding, `display`…: a box). Its other
 * attributes and its rejected declarations are reported in `diagnostics` when given.
 */
function formattingStyles(
  element: Element,
  tokens: Tokens,
  diagnostics?: ImportDiagnostic[],
): Styles | null {
  if (element.namespaceURI !== parse5Html.NS.HTML) return null;
  const tag = element.tagName;
  if (!Object.hasOwn(FORMATTING_STYLES, tag)) return null;
  let style = "";
  const dropped: string[] = [];
  for (const { name, value, namespace } of element.attrs) {
    if (namespace) dropped.push(name);
    else if (name.startsWith("data-od-")) return null;
    else if (name === "style") style = value;
    else dropped.push(name);
  }
  const parsed = parseInlineStyle(style, tokens);
  if (Object.keys(parsed.styles).some((property) => !RANGE_PROPERTIES.has(property))) return null;
  if (diagnostics !== undefined) {
    for (const name of dropped) {
      diagnostics.push({
        reason: "unsupported-attribute",
        message: `\`${name}\` is not supported: dropped.`,
        tag,
        attribute: name,
      });
    }
    for (const { reason, message, property, value } of parsed.diagnostics) {
      const diagnostic: ImportDiagnostic = { reason, message, tag, attribute: "style", property };
      if (value !== undefined) diagnostic.value = value;
      diagnostics.push(diagnostic);
    }
  }
  return { ...givenStyles(element), ...parsed.styles };
}

/**
 * The styles HTML gives a formatting element (`FORMATTING_STYLES`), with those an attribute adds:
 * an `abbr` with a `title` is underlined, dotted (Chromium's `html.css`).
 */
function givenStyles(element: Element): Styles {
  const tag = element.tagName;
  const styles = Object.hasOwn(FORMATTING_STYLES, tag) ? (FORMATTING_STYLES[tag] as Styles) : {};
  if (
    tag === "abbr" &&
    element.attrs.some(({ name, namespace }) => name === "title" && !namespace)
  ) {
    return { ...styles, "text-decoration-line": "underline", "text-decoration-style": "dotted" };
  }
  return styles;
}

/** A length relative to the font size of the element it is set on (`em`, `ex`, `ch`) or a percentage. */
const FONT_RELATIVE = /\d(?:em|ex|ch)\b|%|var\(/;

function decorated(styles: Readonly<Styles>): boolean {
  return Object.keys(styles).some((property) => property.startsWith("text-decoration-"));
}

/**
 * Whether an element setting `own` inside text already styled `outer` cannot be read into one flat
 * range: where nesting compounds, the inner value does not mean the same once flattened. A relative
 * size or weight over another one (`<small><small>`, `<b><strong>`), a vertical alignment over
 * another, a decoration over another (decorations add up), or a new font size under a value
 * relative to the old one.
 */
function compounds(outer: Readonly<Styles>, own: Readonly<Styles>): boolean {
  if (decorated(outer) && decorated(own)) return true;
  // A line is drawn at the offset of the element that decorates, not of one inside it.
  if (decorated(outer) && own["text-underline-offset"] !== undefined) return true;
  if (outer["vertical-align"] !== undefined && own["vertical-align"] !== undefined) return true;
  const weight = own["font-weight"];
  if (
    outer["font-weight"] !== undefined &&
    weight !== undefined &&
    /^(?:bolder|lighter|var\()/.test(weight)
  ) {
    return true;
  }
  const size = own["font-size"];
  if (size === undefined) return false;
  if (outer["font-size"] !== undefined && /^(?:smaller|larger)$/.test(size)) return true;
  if (outer["font-size"] !== undefined && FONT_RELATIVE.test(size)) return true;
  // A length above it relative to the font (`0.1em` of spacing) would follow the new size.
  return FONT_LENGTHS.some((property) => {
    const value = outer[property];
    return value !== undefined && FONT_RELATIVE.test(value);
  });
}

/** The range properties whose value may be a length relative to the font size. */
const FONT_LENGTHS: readonly string[] = [
  "letter-spacing",
  "word-spacing",
  "text-decoration-thickness",
  "text-underline-offset",
  "text-shadow",
  "-webkit-text-stroke-width",
  "vertical-align",
];

/** A text read from HTML: normalized, its ranges canonical, with what was dropped on the way. */
type RichRead = RichText & { diagnostics: ImportDiagnostic[] };

const NO_TEXT: RichRead = { text: "", ranges: [], diagnostics: [] };
/** Formatting elements read with nothing in them but others: no text either on their own. */
const NO_TEXT_IN = new WeakSet<Element>();
/** Elements that make no part of a text, for what they are or hold: known, so they are read once. */
const NOT_IN_TEXT = new WeakSet<Element>();

/**
 * Reads `items` as one text: text runs, `<br>` as `\n` and inline formatting elements
 * (`formattingStyles`), nested ones flattened into ranges (the inner value wins). Returns `null`
 * when an element is something else, or nests a style that does not flatten (`compounds`). The text
 * is normalized for `tag` (`preserve`: as written, else collapsed as HTML source collapses).
 */
function readRich(
  items: readonly Item[],
  tag: Tag,
  preserve: boolean,
  tokens: Tokens,
): RichRead | null {
  const diagnostics: ImportDiagnostic[] = [];
  const chunks: string[] = [];
  const ranges: TextRange[] = [];
  let length = 0;
  const add = (text: string, styles: Styles) => {
    if (text === "") return;
    if (Object.keys(styles).length > 0)
      ranges.push({ start: length, end: length + text.length, styles });
    chunks.push(text);
    length += text.length;
  };
  // Iterative, so deeply nested formatting cannot overflow the call stack.
  type Frame = {
    items: readonly Item[];
    index: number;
    styles: Styles;
    of?: Element;
    own?: Styles;
  };
  const stack: Frame[] = [{ items, index: 0, styles: {} }];
  const read: Element[] = [];
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const item = frame.items[frame.index++];
    if (item === undefined) {
      stack.pop();
      continue;
    }
    if ("text" in item) {
      add(preserve ? item.text : toSpaces(item.text), frame.styles);
      continue;
    }
    if (isBreak(item.element)) {
      // A `<br>` takes no attribute: each is dropped, and said.
      for (const { name } of item.element.attrs) {
        diagnostics.push({
          reason: "unsupported-attribute",
          message: `\`${name}\` is not supported: dropped.`,
          tag: "br",
          attribute: name,
        });
      }
      add("\n", frame.styles);
      continue;
    }
    if (NOT_IN_TEXT.has(item.element)) return null;
    const own = formattingStyles(item.element, tokens, diagnostics);
    if (own === null) {
      for (const { of } of [...stack, { of: item.element }]) if (of) NOT_IN_TEXT.add(of);
      return null;
    }
    if (compounds(frame.styles, own)) {
      // What is outside the innermost element it compounds with holds both.
      let inner: Styles = {};
      let at = stack.length - 1;
      for (; at > 0 && !compounds(inner, own); at--)
        inner = Object.assign({}, stack[at]?.own, inner);
      for (const { of } of stack.slice(0, at + 2)) if (of) NOT_IN_TEXT.add(of);
      return null;
    }
    read.push(item.element);
    stack.push({
      of: item.element,
      own,
      items: childItems(item.element.childNodes),
      index: 0,
      styles: { ...frame.styles, ...own },
    });
  }
  if (length === 0) for (const element of read) NO_TEXT_IN.add(element);
  const text = normalizeRichText({ text: chunks.join(""), ranges }, tag, preserve);
  return { ...text, diagnostics };
}

/** The result of `readInlineHtml`. */
export type InlineHtmlResult =
  | { ok: true; text: string; ranges: TextRange[]; diagnostics: ImportDiagnostic[] }
  | { ok: false; message: string };

/**
 * Reads inline markup as the content of a Text node of tag `tag`, as `importHtml` reads a text:
 * text, `<br>` (a line break) and the inline formatting elements, their styles read into ranges.
 * `preserve` keeps the whitespace as written (`white-space: pre` or `pre-wrap` on the node). What is
 * dropped (an attribute, a style) is in `diagnostics`; anything else (a `div`, an `img`, a `span`
 * with padding or a `data-od-*` attribute) refuses the whole markup. Never throws.
 */
export function readInlineHtml(
  html: string,
  tag: Tag,
  preserve: boolean,
  tokens: Tokens,
): InlineHtmlResult {
  const diagnostics: ImportDiagnostic[] = [];
  const fragment = ReportingParser.parseFragment(html, diagnostics, false);
  const read = readRich(childItems(fragment.childNodes), tag, preserve, tokens);
  if (read === null) {
    return {
      ok: false,
      message:
        "`html` must be the inline content of one text: text, `<br>`, and " +
        `${Object.keys(FORMATTING_STYLES).join(", ")} with text styles only ` +
        `(${[...RANGE_PROPERTIES].join(", ")}) and no \`data-od-*\` attribute, without nesting ` +
        "two relative sizes, weights, alignments or decorations. Anything else is a node: use " +
        "insert_html (with `replace`).",
    };
  }
  return {
    ok: true,
    text: read.text,
    ranges: read.ranges,
    diagnostics: [...diagnostics, ...read.diagnostics],
  };
}

/** The child elements and text runs of a node: comments are left out, the text around them merged. */
function childItems(childNodes: readonly ChildNode[]): Item[] {
  const items: Item[] = [];
  for (const child of childNodes) {
    if (child.nodeName === "#comment" || child.nodeName === "#documentType") continue;
    if (child.nodeName === "#text") {
      const value = (child as DefaultTreeAdapterTypes.TextNode).value;
      const last = items.at(-1);
      if (last !== undefined && "text" in last) last.text += value;
      else items.push({ text: value });
    } else {
      items.push({ element: child as Element });
    }
  }
  return items;
}

/**
 * True for a text run, or for an element kept with an inline-neighbor tag. An element dropped,
 * whether for its tag or for its nesting in `context`, is not one.
 */
function isInlineNeighbor(item: Item, context: NestingContext, hooks: Hooks): boolean {
  if ("text" in item) return true;
  if (isCloneElement(item.element)) {
    const copy = hooks.clones.read(item.element)?.copy;
    return (
      copy !== undefined &&
      isInlineLevel(copy.tag, displayOf(copy.styles, hooks.tokens), INLINE_NEIGHBORS) &&
      subtreeViolation(context, copy) === undefined
    );
  }
  const tag = acceptedTag(item.element);
  if (tag === IMAGE_TAG && !hooks.images.keeps(imageSource(item.element))) return false;
  return (
    tag !== null &&
    isInlineLevel(tag, writtenDisplay(item.element, hooks.tokens), INLINE_NEIGHBORS) &&
    nestingViolation(context, tag) === undefined
  );
}

/**
 * The tag an element is kept as, or `null` when it is dropped. An `img` is kept as such when its
 * source is an asset reference, which `readElement` checks. An `svg` is the one element outside the
 * HTML namespace that is kept.
 */
function acceptedTag(element: Element): NodeTag | null {
  if (isSvgRoot(element)) return SVG_TAG;
  if (element.namespaceURI !== parse5Html.NS.HTML) return null;
  const written = element.tagName;
  // Not an element of its own: `readClone` puts a copy in its place, its content read into it.
  if (written === CLONE_TAG) return null;
  if (isTag(written) || written === IMAGE_TAG) return written;
  if (DROPPED.has(written)) return null;
  return CONVERTED_TO_SPAN.has(written) ? "span" : "div";
}

/** What the import reads `img` and `od-clone` elements with. */
type Hooks = { images: ImageHooks; clones: CloneReader; tokens: Tokens };

/**
 * Reads the copy an `od-clone` element stands for, its overrides applied, once per element:
 * `isHiddenItem` and `isInlineNeighbor` read the copy's styles before `readClone` does, so they see
 * the overrides too. A copy is never shared between two elements. `diagnostics` are the overrides'
 * own, which `readClone` reports.
 */
type CloneReader = { read(element: Element): CloneRead | undefined };
/**
 * `named`: the element's `data-od-name` named the copy's root. `wraps`: its `style` makes the text
 * of the root wrap (`wrapsText`).
 */
type CloneRead = {
  copy: ImportedNode;
  diagnostics: ImportDiagnostic[];
  named: boolean;
  wraps: boolean;
};

function cloneReader(source: CloneSource | undefined, tokens: Tokens): CloneReader {
  const copies = new Map<Element, CloneRead | undefined>();
  return {
    read(element) {
      if (copies.has(element)) return copies.get(element);
      const id = cloneTarget(element);
      const copy = id === undefined || source === undefined ? undefined : source(id);
      const read =
        copy === undefined || id === undefined
          ? undefined
          : applyOverrides(element, id, copy, tokens);
      copies.set(element, read);
      return read;
    },
  };
}

function isCloneElement(element: Element): boolean {
  return element.tagName === CLONE_TAG && element.namespaceURI === parse5Html.NS.HTML;
}

/** The `node` attribute of an `od-clone`, or `undefined` when it has none. */
function cloneTarget(element: Element): string | undefined {
  return element.attrs.find(({ name, namespace }) => name === CLONE_ATTRIBUTE && !namespace)?.value;
}

/**
 * Applies the overrides of an `od-clone` to `copy`, a fresh copy of node `id` it may change in
 * place: `data-od-name` names the root, `style` is merged into the root's styles (a preserving
 * `white-space` is a Text root's only; a Text root whose `white-space` changes has its text
 * normalized again, as `setStyles` does), and content that is not only whitespace replaces the text
 * of the copy's one Text node, its old ranges dropped, or, as `od-text` elements, that of each Text
 * node they name.
 */
function applyOverrides(
  element: Element,
  id: string,
  copy: ImportedNode,
  tokens: Tokens,
): CloneRead {
  const diagnostics: ImportDiagnostic[] = [];
  const report = (
    reason: ImportDiagnosticReason,
    message: string,
    extra: Partial<Pick<ImportDiagnostic, "attribute" | "property" | "value">> = {},
  ) => {
    diagnostics.push({ reason, message, tag: CLONE_TAG, ...extra });
  };
  const attribute = (name: string) =>
    element.attrs.find((attr) => attr.name === name && !attr.namespace)?.value;

  // Read before anything changes: an `od-text` names a text as the subtree copied does.
  const items = childItems(element.childNodes);
  const replacements = items.filter(isCloneTextItem);
  const hasContent = items.some((item) => !isBlank(item));
  const texts = hasContent ? textNodes(copy) : [];
  const byName = replacements.length > 0 ? namedTexts(texts) : new Map<string, ImportedNode[]>();

  const name = attribute("data-od-name");
  const named = name !== undefined && isValidName(name);
  if (name !== undefined) {
    if (named) copy.name = name;
    else {
      report(
        "invalid-name",
        `\`data-od-name\` must be a non-empty string with no control character: the copy ` +
          (copy.name === undefined
            ? "has no name of its own."
            : `keeps its name, \`${copy.name}\`.`),
        { attribute: "data-od-name", value: name },
      );
    }
  }

  const style = attribute("style");
  let wraps = false;
  if (style !== undefined) {
    const parsed = parseInlineStyle(style, tokens, copy.styles);
    wraps = parsed.wraps === true;
    for (const { reason, message, property, value } of parsed.diagnostics) {
      report(reason, message, { attribute: "style", property, value });
    }
    const before = copy.styles;
    const after: Styles = { ...before, ...parsed.styles };
    // A preserving `white-space` is a Text node's only: any other root keeps its own.
    const whiteSpace = parsed.styles["white-space"];
    if (copy.type !== "Text" && whiteSpace !== undefined && preservesWhiteSpace(after)) {
      if (before["white-space"] === undefined) delete after["white-space"];
      else after["white-space"] = before["white-space"];
      report(
        "unsupported-value",
        `\`white-space: ${whiteSpace}\` keeps a text's whitespace: only a Text node takes it, and ` +
          `the copy of \`${id}\` is ${copy.type === "Frame" ? "a Frame" : `an ${copy.type}`}: dropped.`,
        { attribute: "style", property: "white-space", value: whiteSpace },
      );
    }
    copy.styles = after;
    if (copy.type === "Text" && preservesWhiteSpace(before) !== preservesWhiteSpace(after)) {
      setRichText(
        copy,
        normalizeRichText(
          { text: copy.text ?? "", ranges: copy.ranges ?? [] },
          copy.tag as Tag,
          preservesWhiteSpace(after),
        ),
      );
    }
  }

  if (replacements.length > 0) {
    if (items.some((item) => !isCloneTextItem(item) && !isBlank(item))) {
      report(
        "unsupported-element",
        `The content of \`<${CLONE_TAG}>\` is either one text, or \`<${CLONE_TEXT_TAG}>\` elements ` +
          "only: what is not in one is dropped.",
      );
    }
    replaceNamedTexts(replacements, byName, id, tokens, diagnostics);
  } else if (hasContent) {
    const [target] = texts;
    if (texts.length !== 1 || target === undefined) {
      report(
        "clone-text-ambiguous",
        `The content of \`<${CLONE_TAG}>\` replaces the text of the copy's one Text node, but the ` +
          `copy of \`${id}\` has ${texts.length === 0 ? "no Text node" : `${texts.length} Text nodes`}: ` +
          "the content is dropped, the copy keeps its text. " +
          (texts.length === 0
            ? "Clone a node that has one."
            : `Name each text to change: \`<${CLONE_TEXT_TAG} ${CLONE_TEXT_ATTRIBUTE}="NAME">…` +
              `</${CLONE_TEXT_TAG}>\`, or change the copy with set_text.`),
      );
    } else replaceText(target, items, CLONE_TAG, tokens, diagnostics);
  }
  return { copy, diagnostics, named, wraps };
}

/**
 * Gives Text node `target` the text `items` read as, the content of a `tag` element, its old ranges
 * dropped: a new text has nothing in common with the old one. Content that is not inline changes
 * nothing, and its diagnostic says the `name` of the text, when the element gives one.
 */
function replaceText(
  target: ImportedNode,
  items: readonly Item[],
  tag: string,
  tokens: Tokens,
  diagnostics: ImportDiagnostic[],
  name?: string,
): void {
  const read = readRich(items, target.tag as Tag, preservesWhiteSpace(target.styles), tokens);
  if (read === null) {
    diagnostics.push({
      reason: "unsupported-element",
      message:
        `The content of \`<${tag}>\` must be the inline content of one text: text, \`<br>\` ` +
        "and inline formatting, as set_text's `html` takes. It is dropped, the copy keeps its " +
        "text.",
      tag,
      ...(name === undefined ? {} : { attribute: CLONE_TEXT_ATTRIBUTE, value: name }),
    });
    return;
  }
  for (const diagnostic of read.diagnostics) diagnostics.push(diagnostic);
  setRichText(target, read);
}

/**
 * Replaces the text of each Text node that one of `elements`, the `od-text` of a clone of node `id`,
 * names. `byName`: the Text nodes of the copy by the name each was given.
 */
function replaceNamedTexts(
  elements: readonly { element: Element }[],
  byName: ReadonlyMap<string, readonly ImportedNode[]>,
  id: string,
  tokens: Tokens,
  diagnostics: ImportDiagnostic[],
): void {
  const done = new Set<string>();
  for (const { element } of elements) {
    let name: string | undefined;
    for (const { name: attribute, value, namespace } of element.attrs) {
      if (attribute === CLONE_TEXT_ATTRIBUTE && !namespace) name = value;
      else {
        diagnostics.push({
          reason: "unsupported-attribute",
          message:
            `\`${attribute}\` is not supported on \`<${CLONE_TEXT_TAG}>\`: dropped. It takes ` +
            `\`${CLONE_TEXT_ATTRIBUTE}\`, the name of the text to replace.`,
          tag: CLONE_TEXT_TAG,
          attribute,
        });
      }
    }
    const refuse = (reason: ImportDiagnosticReason, message: string) => {
      const diagnostic: ImportDiagnostic = { reason, message, tag: CLONE_TEXT_TAG };
      if (name !== undefined) Object.assign(diagnostic, { attribute: "name", value: name });
      diagnostics.push(diagnostic);
    };
    if (name === undefined) {
      refuse(
        "clone-text-unknown",
        `\`<${CLONE_TEXT_TAG}>\` has no \`${CLONE_TEXT_ATTRIBUTE}\` saying which text of the copy ` +
          `it replaces: dropped. ${textNames(byName, id)}`,
      );
      continue;
    }
    const [target, ...others] = byName.get(name) ?? [];
    if (target === undefined) {
      refuse(
        "clone-text-unknown",
        `No Text node in \`${id}\` was given the name \`${name}\`: dropped. ${textNames(byName, id)}`,
      );
    } else if (others.length > 0) {
      refuse(
        "clone-text-ambiguous-name",
        `${others.length + 1} Text nodes in \`${id}\` are named \`${name}\`: dropped, they keep ` +
          "their text. Give each its own name with set_node_props, or change the copy with set_text.",
      );
    } else if (done.has(name)) {
      refuse(
        "clone-text-ambiguous-name",
        `An \`<${CLONE_TEXT_TAG}>\` before this one already replaces the text \`${name}\`: dropped.`,
      );
    } else {
      done.add(name);
      const content = childItems(element.childNodes);
      replaceText(target, content, CLONE_TEXT_TAG, tokens, diagnostics, name);
    }
  }
}

/** The names an `od-text` may use for node `id`, for an agent that used another. */
function textNames(byName: ReadonlyMap<string, unknown>, id: string): string {
  if (byName.size === 0) {
    return (
      `No Text node in \`${id}\` was given a name (one shown is its text): give them one with ` +
      "`data-od-name` or set_node_props."
    );
  }
  return `Its named texts: ${listedUpTo([...byName.keys()].map((name) => `\`${name}\``))}.`;
}

/** `texts` by the name each was given, those with none left out. */
function namedTexts(texts: readonly ImportedNode[]): Map<string, ImportedNode[]> {
  const byName = new Map<string, ImportedNode[]>();
  for (const text of texts) {
    if (text.name === undefined) continue;
    const same = byName.get(text.name);
    if (same === undefined) byName.set(text.name, [text]);
    else same.push(text);
  }
  return byName;
}

function isCloneText(element: Element): boolean {
  return element.tagName === CLONE_TEXT_TAG && element.namespaceURI === parse5Html.NS.HTML;
}

function isCloneTextItem(item: Item): item is { element: Element } {
  return "element" in item && isCloneText(item.element);
}

/** Whether an item is text that is only whitespace. */
function isBlank(item: Item): boolean {
  return "text" in item && normalizeText(toSpaces(item.text), "div") === "";
}

/** Gives an imported Text node the text and ranges of `rich`, canonical: no empty `ranges`. */
function setRichText(node: ImportedNode, rich: RichText): void {
  node.text = rich.text;
  if (rich.ranges.length > 0) node.ranges = rich.ranges;
  else delete node.ranges;
}

/** The Text nodes of a subtree, its root included, in document order. */
function textNodes(tree: ImportedNode): ImportedNode[] {
  const texts: ImportedNode[] = [];
  // Iterative, so a deep subtree cannot overflow the call stack.
  const stack: ImportedNode[] = [tree];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === "Text") texts.push(node);
    for (let i = node.children.length - 1; i >= 0; i--)
      stack.push(node.children[i] as ImportedNode);
  }
  return texts;
}

/**
 * The copy an `od-clone` element stands for, its overrides applied, or `null` when it is dropped:
 * no `node`, an unknown one, or a copy that cannot sit where the element is. Its other attributes
 * are dropped, each with a diagnostic, then the overrides' own diagnostics follow.
 */
function readClone(
  element: Element,
  context: NestingContext,
  diagnostics: ImportDiagnostic[],
  clones: CloneReader,
): ImportedNode | null {
  const report = (
    reason: ImportDiagnosticReason,
    message: string,
    extra: Partial<Pick<ImportDiagnostic, "attribute" | "value">> = {},
  ) => {
    diagnostics.push({ reason, message, tag: CLONE_TAG, ...extra });
  };
  for (const { name, namespace } of element.attrs) {
    if (!namespace && (name === CLONE_ATTRIBUTE || CLONE_OVERRIDES.has(name))) continue;
    report(
      "unsupported-attribute",
      `\`${name}\` is not supported on \`<${CLONE_TAG}>\`: dropped. It takes \`${CLONE_ATTRIBUTE}\`, ` +
        "`style` and `data-od-name`.",
      { attribute: name },
    );
  }
  const id = cloneTarget(element);
  if (id === undefined) {
    report(
      "unknown-clone",
      `\`<${CLONE_TAG}>\` has no \`${CLONE_ATTRIBUTE}\` attribute naming the node to copy: dropped.`,
    );
    return null;
  }
  const read = clones.read(element);
  if (read === undefined) {
    report("unknown-clone", `\`${id}\` is not a node of the document: nothing to copy, dropped.`, {
      attribute: CLONE_ATTRIBUTE,
      value: id,
    });
    return null;
  }
  const violation = subtreeViolation(context, read.copy);
  if (violation !== undefined) {
    report(
      "invalid-nesting",
      `The copy of \`${id}\` cannot sit here: ${violation} Dropped with its content.`,
      { attribute: CLONE_ATTRIBUTE, value: id },
    );
    return null;
  }
  for (const diagnostic of read.diagnostics) diagnostics.push(diagnostic);
  return read.copy;
}

/** Why `tree` cannot sit in `context`, the first violation in document order, or `undefined`. */
function subtreeViolation(context: NestingContext, tree: ImportedNode): string | undefined {
  // Iterative, so a deep subtree cannot overflow the call stack.
  const stack: [ImportedNode, NestingContext][] = [[tree, context]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [node, nodeContext] = entry;
    const violation = nestingViolation(nodeContext, node.tag);
    if (violation !== undefined) return violation.message;
    const childContext = enterTag(nodeContext, node.tag);
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push([node.children[i] as ImportedNode, childContext]);
    }
  }
  return undefined;
}
