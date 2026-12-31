import {
  COMMAND_NAMES,
  type CommandName,
  type Document,
  exportHtml,
  getChildren,
  TAGS,
  type TokenName,
  type TokenType,
  tokenReferences,
} from "./index.ts";
import { CSS_EXAMPLES, SHORTHAND_EXAMPLES } from "./css-examples.ts";

export {
  CSS_EXAMPLES,
  cssValueVariants,
  EXAMPLE_ASSET,
  EXAMPLE_TOKENS,
  IGNORED_BY_CHROME,
  type PropertyExamples,
  SHORTHAND_EXAMPLES,
  type ShorthandExamples,
  TOKEN_EXAMPLES,
  TRANSFORM_EXAMPLES,
  type TokenExample,
} from "./css-examples.ts";

/**
 * `@opendesign/core/testing`: what property tests in any package need to drive `core` at random.
 * Kept out of the main entry: nothing in the app uses it.
 *
 * Random command inputs for the property tests: mostly valid, sometimes not (unknown ID, index out
 * of bounds, rejected declaration…), so both successes and failures are exercised.
 */

export type Rng = () => number;

/** Deterministic PRNG (mulberry32): property tests stay reproducible from their seed. */
export function seededRandom(seed: number): Rng {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Builds an input for a command from the current document. */
type InputGenerator = (doc: Document, rng: Rng) => unknown;

export const UNKNOWN_ID = "zz-unknown";
/** Names and texts cover what HTML escapes or trims: `<`, `>`, `&`, quotes, edge spaces, non-ASCII. */
export const NAMES = [
  "Card",
  "Header",
  "Row",
  "Été",
  "x",
  `a < b & "c" > 'd'`,
  " padded ",
  "日本語 🎨",
  "&amp;",
];
export const TEXTS = [
  "hello",
  "  a \n b ",
  " lead",
  "trail ",
  "",
  "\u00a0nbsp",
  "a < b & c > d",
  ` "double" 'single' `,
  "  Ünïcødé 日本 🎨  ",
  "&lt;not a tag&gt;",
  // Line breaks (#72): kept in every text; spaces next to one collapse unless preserved.
  "line one\nline two",
  " a \n\n b\t ",
  "\n",
  "x\r\ny  z",
];

export const chance = (rng: Rng, p: number) => rng() < p;
export const int = (rng: Rng, max: number) => Math.floor(rng() * (max + 1));
export function pick<T>(rng: Rng, items: readonly T[]): T | undefined {
  return items.length === 0 ? undefined : items[Math.floor(rng() * items.length)];
}

/** Images of the library, as an agent would reference them. */
export const ASSETS = [
  `asset://${"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}`,
  `asset://${"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"}`,
  `asset://${"0".repeat(64)}`,
] as const;
/** Sources that are not an image of the library: each is refused. */
export const BAD_SOURCES = [
  "https://example.com/a.png",
  "data:image/png;base64,AAAA",
  "images/a.png",
  `asset://${"E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855"}`,
  "asset://abc",
  "",
] as const;

const nodeIds = (doc: Document) => Object.keys(doc.nodes);
const idsOfType = (doc: Document, type: string) =>
  nodeIds(doc).filter((id) => doc.nodes[id]?.type === type);
const frameIds = (doc: Document) => idsOfType(doc, "Frame");
const textIds = (doc: Document) => idsOfType(doc, "Text");
const imageIds = (doc: Document) => idsOfType(doc, "Image");
const svgIds = (doc: Document) => idsOfType(doc, "Svg");

/**
 * Inline SVG as an agent would write it: icons drawn with `currentColor`, a gradient, a clip, a
 * `title`, a dangling reference, two icons that define the same ID with different content, and
 * one square each painted through a `<use>` of a `<symbol>` (red), a pattern (blue), a filter
 * (green) and a `style` attribute (magenta), an `feDropShadow` that paints its center yellow, and a
 * text whose parts each keep their white space or not.
 */
export const SVG_ICONS = {
  stroke:
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14"/><path d="M12 5l7 7-7 7"/></svg>',
  fill: '<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="8" r="6"/></svg>',
  gradient:
    '<svg width="20" height="20" viewBox="0 0 20 20"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0">' +
    '<stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#ff0000"/></linearGradient></defs>' +
    '<rect width="20" height="20" fill="url(#g)"/></svg>',
  sameId:
    '<svg width="20" height="20" viewBox="0 0 20 20"><defs><linearGradient id="g">' +
    '<stop offset="0" stop-color="#0000ff"/><stop offset="1" stop-color="#0000ff"/></linearGradient></defs>' +
    '<rect width="20" height="20" fill="url(\'#g\')"/></svg>',
  clip:
    '<svg viewBox="0 0 24 24"><g clip-path="url(#c)"><rect x="-4" y="-4" width="32" height="32"/></g>' +
    '<defs><clipPath id="c"><rect width="24" height="24" rx="6"/></clipPath></defs></svg>',
  title:
    '<svg viewBox="0 0 8 8"><title>Close &amp; "go" &lt;now&gt;</title><polygon points="0,0 8,0 4,8"/></svg>',
  dangling:
    '<svg viewBox="0 0 8 8"><use href="#missing"/><rect width="8" height="8" fill="url(#nope) red"/></svg>',
  symbol:
    '<svg viewBox="0 0 16 16"><defs><symbol id="s" viewBox="0 0 8 8"><rect width="8" height="8" fill="#ff0000"/>' +
    '</symbol></defs><use href="#s" width="16" height="16"/></svg>',
  pattern:
    '<svg viewBox="0 0 16 16"><defs><pattern id="p" patternUnits="userSpaceOnUse" width="16" height="16">' +
    '<rect width="16" height="16" fill="#0000ff"/></pattern></defs><rect width="16" height="16" fill="url(#p)"/></svg>',
  filter:
    '<svg viewBox="0 0 16 16"><defs><filter id="f" x="0" y="0" width="1" height="1">' +
    '<feFlood flood-color="#00ff00" result="flood"/><feComposite in="flood" in2="SourceGraphic" operator="in"/>' +
    '</filter></defs><rect width="16" height="16" fill="#000000" filter="url(#f)"/></svg>',
  styled:
    '<svg viewBox="0 0 16 16"><rect width="16" height="16" fill="#000000" style="fill: #ff00ff; stroke-width: .5"/></svg>',
  dropShadow:
    '<svg viewBox="0 0 16 16"><defs><filter id="d" filterUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">' +
    '<feDropShadow dx="6" dy="0" stdDeviation="0" flood-color="#ffff00" flood-opacity="1"/></filter></defs>' +
    '<rect width="4" height="16" fill="#000000" filter="url(#d)"/></svg>',
  text:
    '<svg width="160" height="40" viewBox="0 0 160 40"><text x="80" y="20" text-anchor="middle" font-size="16" ' +
    'style="font-family: \'DejaVu Sans\', sans-serif; white-space: pre">  Pay <tspan font-weight="700" fill="#ff0000">' +
    'now </tspan>\n<tspan x="80" dy="1em" xml:space="default" letter-spacing="1"> or  later </tspan></text></svg>',
} as const;

/** Inline SVG with something the sanitizer drops, each with a diagnostic; the rest is kept. */
export const HOSTILE_SVGS = [
  '<svg onload="alert(1)" viewBox="0 0 8 8"><script>alert(1)</script><path d="M0 0h8"/></svg>',
  '<svg viewBox="0 0 8 8" class="icon"><foreignObject><div>x</div></foreignObject><image href="https://example.com/a.png"/>' +
    '<a href="https://example.com"><path d="M1 1"/></a><animate attributeName="x" to="8"/></svg>',
  '<svg viewBox="0 0 8 8"><style>path{fill:red}</style><path style="fill: red" fill="url(https://example.com/p.svg#a)" d="M2 2"/>' +
    '<use href="https://example.com/s.svg#a"/><use xlink:href="javascript:alert(1)"/><rect fill="u\\72l(x)" width="1"/></svg>',
  "<svg>text<g>more</g><title>T<b>bold</b></title></svg>",
  '<svg><text font-family="url(https://example.com/f.woff2)" style="font-family: src(\'https://example.com/f\')">a ' +
    '<tspan onclick="x()">b</tspan><textPath href="#p">c</textPath><script>x()</script></text><tspan>d</tspan></svg>',
] as const;

/** Markup `setSvg` refuses: there is no `<svg>` element in it. */
const NOT_SVG = ["", "<div><svg></svg></div>", "just text", "<path d='M0 0'/>"] as const;

function someSvgMarkup(rng: Rng): string {
  const roll = rng();
  if (roll < 0.05) return pick(rng, NOT_SVG) as string;
  if (roll < 0.2) return pick(rng, HOSTILE_SVGS) as string;
  return pick(rng, Object.values(SVG_ICONS)) as string;
}

/** Usually an image of the library, sometimes a source that is refused. */
const someSource = (rng: Rng) => pick(rng, chance(rng, 0.08) ? BAD_SOURCES : ASSETS) as string;

/** A parent: usually a page or a Frame, sometimes a Text, an Image or an Svg node, or an unknown ID. */
function someParent(doc: Document, rng: Rng): string {
  const roll = rng();
  if (roll < 0.03) return UNKNOWN_ID;
  if (roll < 0.045) return pick(rng, svgIds(doc)) ?? UNKNOWN_ID;
  if (roll < 0.06) return pick(rng, imageIds(doc)) ?? UNKNOWN_ID;
  if (roll < 0.08) return pick(rng, textIds(doc)) ?? UNKNOWN_ID;
  if (roll < 0.35) return pick(rng, Object.keys(doc.pages)) ?? UNKNOWN_ID;
  return pick(rng, frameIds(doc)) ?? pick(rng, Object.keys(doc.pages)) ?? UNKNOWN_ID;
}

/** Usually within `[0, children]`, sometimes absent, sometimes one past the end. */
function someIndex(doc: Document, parent: string, rng: Rng): { index?: number } {
  if (chance(rng, 0.3)) return {};
  const count = getChildren(doc, parent).length;
  return { index: chance(rng, 0.05) ? count + 1 : int(rng, count) };
}

/** 1 to 3 node IDs, sometimes repeated, sometimes unknown. */
function someNodes(doc: Document, rng: Rng, distinct: boolean): string[] {
  const all = nodeIds(doc);
  const ids: string[] = [];
  const count = 1 + int(rng, 2);
  for (let i = 0; i < count; i++) {
    const id = chance(rng, 0.04) ? UNKNOWN_ID : (pick(rng, all) ?? UNKNOWN_ID);
    if (!distinct || !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Artboard sizes: common screens, a fraction, an extreme value. */
const SIZES: readonly number[] = [390, 844, 1440, 0.5, 1e21];
const BAD_SIZES: readonly unknown[] = [0, -1, Number.POSITIVE_INFINITY, Number.NaN, "100", null];

/** Token names with the type they usually get; `setToken` sometimes tries another type. */
const TOKEN_POOL: readonly [string, TokenType][] = [
  ["--brand", "color"],
  ["--ink", "color"],
  ["--space", "dimension"],
  ["--radius", "dimension"],
  ["--ratio", "number"],
  ["--font", "fontFamily"],
  ["--weight", "fontWeight"],
  ["--shadow", "shadow"],
  ["--hero", "gradient"],
];
const TOKEN_VALUES: Readonly<Record<TokenType, readonly string[]>> = {
  color: ["#3366FF", "red", "rgba(0, 0, 0, .5)", "currentColor"],
  // `50%` is not a border width: changing a token used there to it is rejected.
  dimension: ["8px", "0", "12PX", "50%", "1.5rem"],
  number: ["0.5", "1", "2"],
  fontFamily: ["Inter, sans-serif", "'Helvetica Neue', Arial"],
  fontWeight: ["400", "bold"],
  shadow: ["0 1px 2px rgba(0,0,0,.2)", "none"],
  gradient: ["linear-gradient(to right, #3366ff, #9933ff)", "radial-gradient(red, blue)"],
};
/** Properties a token of each type fits. */
const TOKEN_PROPERTIES: Readonly<Record<TokenType, readonly string[]>> = {
  color: ["color", "background-color", "border-top-color"],
  dimension: ["width", "padding-left", "border-top-width", "top"],
  number: ["opacity", "flex-grow"],
  fontFamily: ["font-family"],
  fontWeight: ["font-weight"],
  shadow: ["box-shadow"],
  gradient: ["background-image"],
};

/**
 * Accepted declarations: an accepted value of every longhand (from `CSS_EXAMPLES`), and the
 * shorthands.
 */
const VALID_DECLARATIONS: readonly [string, string][] = [
  ...Object.entries(CSS_EXAMPLES).flatMap(([property, { accepted }]) =>
    accepted.map(([value]): [string, string] => [property, value]),
  ),
  ...Object.entries(SHORTHAND_EXAMPLES).flatMap(([shorthand, { accepted }]) =>
    accepted.map(([value]): [string, string] => [shorthand, value]),
  ),
  ["display", "flex"],
  ["flex-direction", "column"],
  ["width", "120px"],
  ["height", "50%"],
  ["color", "#FFF"],
  ["background-color", "rgba(0, 0, 0, 0.5)"],
  ["font-family", `"Helvetica Neue", 'Inter', sans-serif`],
  ["font-weight", "600"],
  ["opacity", "0.8"],
  ["box-shadow", "0 1px 2px red"],
  ["padding", "8px 16px"],
  ["margin", "0 auto"],
  ["gap", "4px"],
  ["inset", "0"],
  ["overflow", "hidden auto"],
  ["border", "1px solid #000"],
  ["border-radius", "4px 8px / 2px"],
  ["flex", "1"],
  ["grid-column", "1 / span 2"],
  ["grid-row", "2"],
  ["place-items", "center"],
  ["place-content", "space-between center"],
  ["place-self", "end"],
  ["background", `url(${ASSETS[1]}) center / cover no-repeat, #f5f5f5`],
  // On a Text node, keeps its whitespace; refused on any other node (#72).
  ["white-space", "pre-wrap"],
  ["white-space", "pre"],
  ["white-space", "normal"],
];
/** Rejected declarations, each for its own reason. */
const INVALID_DECLARATIONS: readonly [string, string][] = [
  ["float", "left"],
  ["width", "10vw"],
  ["display", "contents"],
  ["position", "fixed"],
  ["cursor", "pointer"],
  ["background", "url(https://example.com/a.png)"],
  ["color", "var(--missing)"],
  ["padding", "var(--space)"],
  ["color", "rgb("],
];
const REMOVABLE = [
  "white-space",
  "padding",
  "border",
  "flex",
  "width",
  "color",
  "display",
  "float",
  "background",
  "grid-column",
  "transform",
];

/** One to three `entries`, sometimes none (refused): the list of a batch form. */
function someEntries(rng: Rng, entry: () => unknown): unknown[] {
  if (chance(rng, 0.03)) return [];
  return Array.from({ length: 1 + int(rng, 2) }, entry);
}

/** Inline markup for `setText`: mostly accepted, sometimes refused (a block, a box). */
const INLINE_HTML = [
  "plain",
  "Hello <b>bold</b> and <i>italic</i>",
  "one<br>two <u>three</u>",
  `<span style="color: #36f; letter-spacing: 1px">blue</span> <code>x</code>`,
  "<strong>a <em>b</em></strong>",
  `<span style="color: var(--brand)">token</span>`,
  "<div>block</div>",
  `<span style="padding: 4px">box</span>`,
  `<b class="c">attr</b>`,
] as const;

/** Declarations a part of a text takes, a few it refuses, and removals. */
const RANGE_DECLARATIONS: readonly [string, string | null][] = [
  ["font-weight", "700"],
  ["font-weight", "400"],
  ["font-style", "italic"],
  ["text-decoration-line", "underline"],
  ["color", "#e11d48"],
  ["font-size", "20px"],
  ["background-color", "yellow"],
  ["letter-spacing", "0.5em"],
  ["font-weight", null],
  ["color", null],
  ["padding", "4px"],
  ["color", "rgb("],
];

function someRangeDeclaration(doc: Document, rng: Rng): { property: string; value: string | null } {
  if (chance(rng, 0.1)) {
    const token = pick(
      rng,
      Object.entries(doc.tokens.items).filter(([, { type }]) => type === "color"),
    );
    if (token !== undefined) return { property: "color", value: `var(${token[0]})` };
  }
  const [property, value] = pick(rng, RANGE_DECLARATIONS) as [string, string | null];
  return { property, value };
}

/** Ranges for `setText` over a text of `length`: may overlap or be empty, rarely out of bounds. */
function someRanges(doc: Document, rng: Rng, length: number): unknown[] {
  const ranges: unknown[] = [];
  for (let i = int(rng, 3); i > 0; i--) {
    const start = int(rng, length + 1);
    const end = chance(rng, 0.03) ? length + 1 : start + int(rng, length - start + 1);
    const { property, value } = someRangeDeclaration(doc, rng);
    ranges.push({ start, end, styles: value === null ? {} : { [property]: value } });
  }
  return ranges;
}

/** A declaration where token `name` is only part of the value (#160): valid for most values. */
function partialDeclaration(
  doc: Document,
  name: TokenName,
  type: TokenType,
  rng: Rng,
): { property: string; value: string } {
  const other = pick(rng, Object.keys(doc.tokens.items)) ?? name;
  const [property, value] = pick(rng, PARTIAL_VALUES[type]) as [string, string];
  return { property, value: value.replace("$1", name).replace("$2", other) };
}

/** Values that name a token of each type as a part, `$1`, and maybe another of any type, `$2`. */
const PARTIAL_VALUES: Readonly<Record<TokenType, readonly [string, string][]>> = {
  color: [
    ["box-shadow", "0 1px 2px var($1)"],
    ["background-image", "linear-gradient(var($1), var($2) 80%)"],
    ["background", "linear-gradient(90deg, var($1), red) no-repeat"],
  ],
  dimension: [
    ["width", "calc(var($1) * 2)"],
    ["padding", "calc(var($1) + 1px) var($1)"],
    ["background-position", "var($1) center"],
    ["margin-top", "max(var($1), var($2))"],
  ],
  number: [
    ["width", "calc(var($1) * 10px)"],
    ["color", "rgb(0 0 0 / var($1))"],
  ],
  fontFamily: [["font-family", "var($1), serif"]],
  fontWeight: [["font-weight", "calc(var($1))"]],
  shadow: [["box-shadow", "var($1), 0 0 1px var($2)"]],
  gradient: [["background-image", "var($1), linear-gradient(red, var($2))"]],
};

function someDeclaration(doc: Document, rng: Rng): { property: string; value: string | null } {
  const roll = rng();
  if (roll < 0.2) return { property: pick(rng, REMOVABLE) as string, value: null };
  if (roll < 0.35) {
    const token = pick(rng, Object.entries(doc.tokens.items));
    if (token !== undefined) {
      const [name, { type }] = token;
      if (chance(rng, 0.4)) return partialDeclaration(doc, name, type, rng);
      return { property: pick(rng, TOKEN_PROPERTIES[type]) as string, value: `var(${name})` };
    }
  }
  const [property, value] = pick(rng, roll < 0.45 ? INVALID_DECLARATIONS : VALID_DECLARATIONS) as [
    string,
    string,
  ];
  return { property, value };
}

/** Hand-written fragments: nesting, mixed content, sanitized parts, rejected styles. */
const FRAGMENTS = [
  `<div style="display:flex; padding: 8px"><p>Send</p><div></div></div>`,
  `<div>Send <span style="color: red">now</span></div>`,
  `<ul><li>One</li><li>Two</li></ul>`,
  `<button style="border: 1px solid red">Go</button><a>Link</a>`,
  `<div onclick="x()" class="c"><script>alert(1)</script>Text<img src=x onerror=y></div>`,
  `<p style="width: 1em; color: var(--missing)">x <strong>bold</strong></p>`,
  `<section data-od-name="Hero" data-od-hidden="true"><h1>Title</h1><p>Body</p></section>`,
  `<blockquote><em>quote</em></blockquote>`,
  `<div style="color: var(--brand); padding-left: var(--space)">token</div>`,
  `<div style="display: flex"><img src="${ASSETS[0]}" style="width: 40px; height: 40px; object-fit: cover"><p>Alice</p></div>`,
  `<p>Pay <img src="${ASSETS[1]}" alt=""> now</p>`,
  `<img src="https://example.com/a.png"><img src="${ASSETS[2]}" alt="Logo" width="10">`,
  `<div style="display: flex; column-gap: 4px; color: #3366ff">${SVG_ICONS.stroke}<span>Send</span></div>`,
  `<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; background: linear-gradient(#fff, #eee)">` +
    `<p style="grid-column: span 2; text-decoration-line: underline; white-space: nowrap">Grid</p>` +
    `<div style="background-image: url(${ASSETS[0]}); background-size: cover; transform: rotate(2deg)"></div></div>`,
  `<p>Pay ${SVG_ICONS.fill} now</p>`,
  `<button data-od-name="Go">${SVG_ICONS.gradient}${SVG_ICONS.sameId}</button>`,
  `<section>${SVG_ICONS.clip}${SVG_ICONS.title}${SVG_ICONS.dangling}</section>`,
  `<div>${HOSTILE_SVGS[0]}${HOSTILE_SVGS[1]}</div>`,
  `<svg data-od-name="Icon" data-od-type="Frame" style="width: 16px; color: red" viewBox="0 0 8 8"><path d="M0 0"/></svg>`,
  "",
  "<!-- only a comment -->",
  "<br><input>",
  // Rich text (#72): formatting read into ranges, line breaks, preserved whitespace.
  `<p>Hello <b>world</b>, <i>a <span style="color: #c00; font-size: 20px">red</span> word</i><br>line two</p>`,
  `<div>Pay <strong>now</strong> <button>Go</button> or <em>later</em><br></div>`,
  `<div style="white-space: pre-wrap">  keep   spaces\n\tand <b>tabs</b>\n</div>`,
  `<pre>code  block\n  indented</pre>`,
  `<p>a<small>b<small>c</small></small> <u>d<s>e</s></u></p>`,
  `<p><span style="color: var(--brand)">token</span> and <mark>marked</mark> <sub>2</sub></p>`,
  `<div style="white-space: pre"><div>a</div>  b</div>`,
  `<p><span data-od-name="Named">node</span> and <code>code</code></p>`,
];

function someHtml(doc: Document, rng: Rng): string {
  // An icon often, more so while there is no Svg node, so `setSvg` has nodes to work on.
  if (chance(rng, svgIds(doc).length === 0 ? 0.7 : 0.3)) {
    return pick(rng, Object.values(SVG_ICONS)) as string;
  }
  if (chance(rng, 0.5)) {
    const id = pick(rng, nodeIds(doc));
    const exported = id === undefined ? undefined : exportHtml(doc, id);
    if (exported?.ok) return exported.html;
  }
  return pick(rng, FRAGMENTS) as string;
}

/** Mode names: valid ones, and one of each kind refused. */
const MODE_POOL: readonly unknown[] = [
  "dark",
  "Brand B",
  "high contrast",
  "light",
  "default",
  "",
  " dark",
  "__proto__",
  7,
];

/** Usually a name no mode has, sometimes one that is taken or not a mode name. */
function newMode(doc: Document, rng: Rng): unknown {
  if (chance(rng, 0.1)) return chance(rng, 0.5) ? pick(rng, MODE_POOL) : someMode(doc, rng);
  return `${pick(rng, ["dark", "brand", "contrast"])} ${int(rng, 20)}`;
}

/** Usually a mode of the document, sometimes one it does not have. */
function someMode(doc: Document, rng: Rng): unknown {
  return chance(rng, 0.85) ? pick(rng, doc.tokens.modes) : pick(rng, MODE_POOL);
}

/** An alias: usually of a token of `type`, sometimes of another type or of no token. */
function someAlias(doc: Document, type: TokenType, rng: Rng): string {
  const names = Object.keys(doc.tokens.items);
  const fitting = names.filter((name) => doc.tokens.items[name]?.type === type);
  const roll = rng();
  const name =
    roll < 0.75
      ? (pick(rng, fitting) ?? "--nope")
      : roll < 0.9
        ? (pick(rng, names) ?? "--nope")
        : (pick(rng, TOKEN_POOL) as [string, TokenType])[0];
  return chance(rng, 0.05) ? `calc(var(${name}))` : `var(${name})`;
}

/** Token names no style refers to and no token points to: those `deleteToken` can delete. */
function unusedTokens(doc: Document): string[] {
  const used = new Set<string>();
  const values = [
    ...Object.values(doc.nodes).flatMap((node) => Object.values(node.styles)),
    ...Object.values(doc.tokens.items).flatMap((token) => Object.values(token.values)),
  ];
  for (const value of values) {
    for (const name of tokenReferences(value)) used.add(name);
  }
  return Object.keys(doc.tokens.items).filter((name) => !used.has(name));
}

/** The name a new node is given, often none: its name is then derived. */
function someName(rng: Rng): Record<string, unknown> {
  return chance(rng, 0.5) ? { name: pick(rng, NAMES) } : {};
}

/** Some of the properties `setNodeProps` sets. */
function someProps(rng: Rng): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  if (chance(rng, 0.5)) props.name = chance(rng, 0.05) ? "bad\nname" : pick(rng, NAMES);
  if (chance(rng, 0.5)) props.hidden = chance(rng, 0.5);
  if (chance(rng, 0.5)) props.locked = chance(rng, 0.5);
  return props;
}

/** One change of `setText`, usually of a Text node. */
function someTextUpdate(doc: Document, rng: Rng): Record<string, unknown> {
  const nodeId = chance(rng, 0.1)
    ? (pick(rng, [...frameIds(doc), ...imageIds(doc), ...svgIds(doc)]) ?? UNKNOWN_ID)
    : (pick(rng, textIds(doc)) ?? UNKNOWN_ID);
  const roll = rng();
  if (roll < 0.15) return { nodeId, html: pick(rng, INLINE_HTML) };
  const node = doc.nodes[nodeId];
  // A small change to the current text, which carries its ranges through.
  if (roll < 0.4 && node?.type === "Text") {
    const at = int(rng, node.text.length + 1);
    return {
      nodeId,
      text:
        node.text.slice(0, at) +
        pick(rng, ["x", " ", "\n", ""]) +
        node.text.slice(at + int(rng, 2)),
    };
  }
  const text = pick(rng, TEXTS) as string;
  if (roll < 0.55) return { nodeId, text, ranges: someRanges(doc, rng, text.length) };
  return { nodeId, text };
}

/** One token to set: new, or a new value of one. */
function someToken(doc: Document, rng: Rng): Record<string, unknown> {
  const [name, usual] = pick(rng, TOKEN_POOL) as [string, TokenType];
  const type = chance(rng, 0.05) ? "color" : usual;
  const value = chance(rng, 0.2) ? someAlias(doc, type, rng) : pick(rng, TOKEN_VALUES[type]);
  const input: Record<string, unknown> = {
    name: chance(rng, 0.03) ? "brand" : name,
    type,
    value,
  };
  // Without a mode half of the time: the call written before modes existed.
  if (chance(rng, 0.5)) input.mode = someMode(doc, rng);
  return input;
}

/**
 * One generator per registered command. A command added to the registry must add its own here:
 * the tests of random commands fail otherwise.
 */
export const GENERATORS: Partial<Record<CommandName, InputGenerator>> = {
  createPage: (_, rng) => ({ name: chance(rng, 0.05) ? "" : pick(rng, NAMES) }),
  renamePage: (doc, rng) => ({
    pageId: somePage(doc, rng),
    name: chance(rng, 0.05) ? "bad\nname" : pick(rng, NAMES),
  }),
  deletePage: (doc, rng) => {
    // Mostly the page with the fewest nodes, so documents keep most of theirs.
    if (chance(rng, 0.3)) return { pageId: somePage(doc, rng) };
    const sizes = new Map<string, number>(Object.keys(doc.pages).map((id) => [id, 0]));
    for (const id of Object.keys(doc.nodes)) {
      let top = doc.relations[id]?.parent;
      while (top !== undefined && !sizes.has(top)) top = doc.relations[top]?.parent;
      if (top !== undefined) sizes.set(top, (sizes.get(top) ?? 0) + 1);
    }
    const smallest = [...sizes].toSorted((a, b) => a[1] - b[1])[0];
    return { pageId: smallest?.[0] ?? UNKNOWN_ID };
  },
  movePage: (doc, rng) => {
    const count = Object.keys(doc.pages).length;
    // Up to one past the last valid index (rejected), sometimes not an integer (invalid).
    const index = chance(rng, 0.03) ? -1 : int(rng, count);
    return { pageId: somePage(doc, rng), index };
  },
  duplicateNodes: (doc, rng) => {
    const input: Record<string, unknown> = { nodeIds: someNodes(doc, rng, false) };
    if (chance(rng, 0.4)) {
      const parent = someParent(doc, rng);
      Object.assign(input, { parent }, someIndex(doc, parent, rng));
    } else if (chance(rng, 0.03)) {
      input.index = 0;
    }
    return input;
  },
  createVariants: (doc, rng) => {
    // Mostly an artboard; sometimes a node inside one or a page (rejected), or an unknown ID.
    const roll = rng();
    const artboards = nodeIds(doc).filter((id) =>
      Object.hasOwn(doc.pages, doc.relations[id]?.parent ?? ""),
    );
    const artboardId =
      roll < 0.05
        ? UNKNOWN_ID
        : roll < 0.1
          ? (pick(rng, nodeIds(doc)) ?? pick(rng, Object.keys(doc.pages)) ?? UNKNOWN_ID)
          : (pick(rng, artboards) ?? UNKNOWN_ID);
    // Mostly 1 to 3, so documents stay small; sometimes out of range (invalid).
    const count = chance(rng, 0.05) ? pick(rng, [0, 7, 1.5]) : 1 + int(rng, 3);
    const input: Record<string, unknown> = { artboardId, count };
    if (chance(rng, 0.3)) {
      const length = chance(rng, 0.05) ? (count as number) + 1 : (count as number);
      input.names = Array.from({ length: Math.max(0, Math.floor(length)) }, () =>
        chance(rng, 0.03) ? "" : pick(rng, NAMES),
      );
    }
    return input;
  },
  createNode: (doc, rng) => {
    const parent = someParent(doc, rng);
    if (chance(rng, 0.15)) {
      const input: Record<string, unknown> = {
        parent,
        ...someIndex(doc, parent, rng),
        type: "Image",
        tag: chance(rng, 0.03) ? "div" : "img",
        ...someName(rng),
        src: someSource(rng),
      };
      if (chance(rng, 0.03)) input.text = pick(rng, TEXTS);
      return input;
    }
    const isText = chance(rng, 0.4);
    const input: Record<string, unknown> = {
      parent,
      ...someIndex(doc, parent, rng),
      type: isText ? "Text" : "Frame",
      tag: chance(rng, 0.03) ? pick(rng, ["table", "img"]) : pick(rng, TAGS),
      ...someName(rng),
    };
    if (isText || chance(rng, 0.03)) input.text = pick(rng, TEXTS);
    return input;
  },
  createArtboard: (doc, rng) => {
    const roll = rng();
    const pages = Object.keys(doc.pages);
    // Mostly a page; sometimes a node (rejected: not a page) or an unknown ID.
    const pageId =
      roll < 0.05
        ? UNKNOWN_ID
        : roll < 0.1
          ? (pick(rng, nodeIds(doc)) ?? UNKNOWN_ID)
          : pick(rng, pages);
    return {
      pageId: pageId ?? UNKNOWN_ID,
      name: chance(rng, 0.05) ? "" : pick(rng, NAMES),
      width: pick(rng, chance(rng, 0.1) ? BAD_SIZES : SIZES),
      height: pick(rng, chance(rng, 0.1) ? BAD_SIZES : SIZES),
    };
  },
  deleteNodes: (doc, rng) => ({ nodeIds: someNodes(doc, rng, false) }),
  moveNodes: (doc, rng) => {
    const parent = someParent(doc, rng);
    return {
      nodeIds: someNodes(doc, rng, !chance(rng, 0.05)),
      parent,
      ...someIndex(doc, parent, rng),
    };
  },
  setArtboardPositions: (doc, rng) => {
    if (chance(rng, 0.03)) return { positions: [] };
    const artboards = nodeIds(doc).filter((id) =>
      Object.hasOwn(doc.pages, doc.relations[id]!.parent),
    );
    const positions = [];
    for (let i = int(rng, 2); i >= 0; i--) {
      // Mostly an artboard; sometimes a node inside one (rejected) or an unknown ID.
      const roll = rng();
      const nodeId =
        roll < 0.05
          ? UNKNOWN_ID
          : roll < 0.12
            ? (pick(rng, nodeIds(doc)) ?? UNKNOWN_ID)
            : (pick(rng, artboards) ?? UNKNOWN_ID);
      const x = chance(rng, 0.03)
        ? Number.NaN
        : int(rng, 4000) - 1000 + (chance(rng, 0.3) ? 0.5 : 0);
      positions.push({ nodeId, x, y: chance(rng, 0.03) ? 2_000_000 : int(rng, 3000) - 500 });
    }
    return { positions };
  },
  setNodeProps: (doc, rng) => {
    if (chance(rng, 0.8)) return { nodeIds: someNodes(doc, rng, false), ...someProps(rng) };
    const entry = () => ({ nodeId: someNodes(doc, rng, false)[0], ...someProps(rng) });
    return { updates: someEntries(rng, entry) };
  },
  setTag: (doc, rng) => ({
    nodeId: chance(rng, 0.1)
      ? (pick(rng, [...imageIds(doc), ...svgIds(doc), UNKNOWN_ID]) ?? UNKNOWN_ID)
      : (pick(rng, [...frameIds(doc), ...textIds(doc)]) ?? UNKNOWN_ID),
    tag: chance(rng, 0.04) ? pick(rng, ["table", "img", "svg"]) : pick(rng, TAGS),
  }),
  setText: (doc, rng) =>
    chance(rng, 0.8)
      ? someTextUpdate(doc, rng)
      : { updates: someEntries(rng, () => someTextUpdate(doc, rng)) },
  setTextStyles: (doc, rng) => {
    const nodeId = chance(rng, 0.05)
      ? (pick(rng, [...frameIds(doc), UNKNOWN_ID]) ?? UNKNOWN_ID)
      : (pick(rng, textIds(doc)) ?? UNKNOWN_ID);
    const node = doc.nodes[nodeId];
    const length = node?.type === "Text" ? node.text.length : 3;
    const start = int(rng, length + 1);
    const end = chance(rng, 0.03) ? length + 2 : start + int(rng, length - start + 1);
    const declarations = [];
    for (let i = int(rng, 2); i >= 0; i--) declarations.push(someRangeDeclaration(doc, rng));
    const input = { nodeId, start, end, declarations };
    return chance(rng, 0.3) ? { ...input, atomic: chance(rng, 0.9) } : input;
  },
  setImageSource: (doc, rng) => ({
    nodeId: chance(rng, 0.1)
      ? (pick(rng, nodeIds(doc)) ?? UNKNOWN_ID)
      : (pick(rng, imageIds(doc)) ?? UNKNOWN_ID),
    src: someSource(rng),
  }),
  setSvg: (doc, rng) => ({
    nodeId: chance(rng, 0.1)
      ? (pick(rng, nodeIds(doc)) ?? UNKNOWN_ID)
      : (pick(rng, svgIds(doc)) ?? UNKNOWN_ID),
    markup: someSvgMarkup(rng),
  }),
  setStyles: (doc, rng) => {
    if (chance(rng, 0.03)) return { nodeIds: someNodes(doc, rng, false), declarations: "x" };
    const update = () => {
      const declarations = [];
      for (let i = int(rng, 3); i >= 0; i--) declarations.push(someDeclaration(doc, rng));
      return { nodeIds: someNodes(doc, rng, false), declarations };
    };
    const input = chance(rng, 0.8) ? update() : { updates: someEntries(rng, update) };
    return chance(rng, 0.3) ? { ...input, atomic: chance(rng, 0.9) } : input;
  },
  setToken: someToken,
  setTokens: (doc, rng) => ({ tokens: someEntries(rng, () => someToken(doc, rng)) }),
  deleteToken: (doc, rng) => {
    const roll = rng();
    if (roll < 0.05) return { name: "--nope" };
    const pool = roll < 0.2 ? Object.keys(doc.tokens.items) : unusedTokens(doc);
    return { name: pick(rng, pool) ?? "--nope" };
  },
  renameToken: (doc, rng) => {
    const roll = rng();
    const name = roll < 0.05 ? "--nope" : (pick(rng, Object.keys(doc.tokens.items)) ?? "--nope");
    const newName = chance(rng, 0.03)
      ? "renamed"
      : chance(rng, 0.5)
        ? (pick(rng, TOKEN_POOL) as [string, TokenType])[0]
        : `--renamed-${int(rng, 3)}`;
    return { name, newName };
  },
  addMode: (doc, rng) => ({ name: newMode(doc, rng) }),
  renameMode: (doc, rng) => ({
    name: someMode(doc, rng),
    newName: chance(rng, 0.1) ? someMode(doc, rng) : newMode(doc, rng),
  }),
  // Usually a mode after the first: the first one cannot be deleted.
  deleteMode: (doc, rng) => ({
    name: chance(rng, 0.85)
      ? (pick(rng, doc.tokens.modes.slice(1)) ?? someMode(doc, rng))
      : someMode(doc, rng),
  }),
  moveMode: (doc, rng) => ({
    name: someMode(doc, rng),
    index: chance(rng, 0.05) ? -1 : int(rng, doc.tokens.modes.length),
  }),
  insertHtml: (doc, rng) => {
    const html = chance(rng, 0.15) ? someClones(doc, rng) : someHtml(doc, rng);
    if (chance(rng, 0.1)) {
      // Replace mode: usually a node, sometimes a page or an unknown ID (rejected).
      const replace = chance(rng, 0.05)
        ? (pick(rng, Object.keys(doc.pages)) ?? UNKNOWN_ID)
        : (pick(rng, nodeIds(doc)) ?? UNKNOWN_ID);
      return { replace, html };
    }
    const parent = someParent(doc, rng);
    return { parent, ...someIndex(doc, parent, rng), html };
  },
  addComment: (doc, rng) => {
    const roll = rng();
    const nodeId =
      roll < 0.03
        ? UNKNOWN_ID
        : roll < 0.06
          ? (pick(rng, Object.keys(doc.pages)) ?? UNKNOWN_ID)
          : (pick(rng, nodeIds(doc)) ?? UNKNOWN_ID);
    return { nodeId, text: commentText(rng) };
  },
  replyToComment: (doc, rng) => ({ commentId: someComment(doc, rng), text: commentText(rng) }),
  resolveComment: (doc, rng) => {
    const input: Record<string, unknown> = { commentId: someComment(doc, rng) };
    const roll = rng();
    if (roll < 0.3) input.resolved = false;
    else if (roll < 0.6) input.resolved = true;
    else if (roll < 0.63) input.resolved = "yes";
    return input;
  },
  deleteComment: (doc, rng) => ({ commentId: someComment(doc, rng) }),
  setNotes: (_doc, rng) => ({ text: notesText(rng) }),
};

/** Project notes: mostly kept, sometimes with CRLF, sometimes none, rarely refused. */
function notesText(rng: Rng): unknown {
  const roll = rng();
  if (roll < 0.03) return "bad\u0001notes";
  if (roll < 0.05) return "x".repeat(8_001);
  if (roll < 0.25) return pick(rng, ["", " \n "]);
  if (roll < 0.4) return `Tone: calm.\r\n\t- ${pick(rng, TEXTS) ?? "Hi"}\r\n`;
  return `The primary button is black. ${pick(rng, TEXTS) ?? ""}`;
}

/** Usually a comment, sometimes a node or an unknown ID. */
function someComment(doc: Document, rng: Rng): string {
  const roll = rng();
  if (roll < 0.04) return UNKNOWN_ID;
  if (roll < 0.06) return pick(rng, nodeIds(doc)) ?? UNKNOWN_ID;
  return pick(rng, Object.keys(doc.comments)) ?? UNKNOWN_ID;
}

/** A comment's text: mostly kept, sometimes padded or with CRLF (stored trimmed), rarely refused. */
function commentText(rng: Rng): unknown {
  const roll = rng();
  if (roll < 0.02) return "";
  if (roll < 0.04) return "bad\u0001text";
  if (roll < 0.05) return 42;
  if (roll < 0.15) return `  ${pick(rng, TEXTS) ?? "Hi"}\r\nand more  `;
  return pick(rng, TEXTS) ?? "Looks good";
}

/** Usually a page, sometimes a node or an unknown ID. */
function somePage(doc: Document, rng: Rng): string {
  const roll = rng();
  if (roll < 0.03) return UNKNOWN_ID;
  if (roll < 0.06) return pick(rng, nodeIds(doc)) ?? UNKNOWN_ID;
  return pick(rng, Object.keys(doc.pages)) ?? UNKNOWN_ID;
}

/**
 * HTML with `od-clone` elements: of existing nodes, inside a wrapper or not, sometimes unknown,
 * often with overrides (#149): a `style`, a name, a replacement text, each sometimes refused.
 */
function someClones(doc: Document, rng: Rng): string {
  const clone = () => {
    const id = chance(rng, 0.1) ? UNKNOWN_ID : (pick(rng, nodeIds(doc)) ?? UNKNOWN_ID);
    let attributes = `node="${id}"`;
    if (chance(rng, 0.4)) attributes += ` style="${pick(rng, CLONE_STYLES) as string}"`;
    if (chance(rng, 0.3))
      attributes += ` data-od-name="${pick(rng, ["Copy", "Key 7", ""]) as string}"`;
    if (chance(rng, 0.4)) {
      return `<od-clone ${attributes}>${pick(rng, CLONE_CONTENTS) as string}</od-clone>`;
    }
    return chance(rng, 0.3) ? `<od-clone ${attributes}/>` : `<od-clone ${attributes}></od-clone>`;
  };
  const clones = chance(rng, 0.5) ? clone() : `${clone()} ${clone()}`;
  const around = rng();
  if (around < 0.4) return clones;
  // Between texts, where the overrides decide the whitespace around the copy.
  if (around < 0.6) return `<div>one ${clones} three</div>`;
  return `<div data-od-name="Copies">${clones}</div>`;
}

/** The `style` overrides of a clone: layout, whitespace, display, and a refused declaration. */
const CLONE_STYLES = [
  "padding: 4px; color: #ff0000",
  "display: none",
  "display: inline-block",
  "display: flex; column-gap: 8px",
  "white-space: pre",
  "white-space: pre-wrap; width: 40px",
  "white-space: normal",
  "color: nope; width: 10px",
  "color: var(--brand)",
];

/** The content of a clone: a text, inline markup, whitespace only, not inline, named texts (#198). */
const CLONE_CONTENTS = [
  "7",
  "  Send   now ",
  "2<br><b>ABC</b>",
  "\n  \n",
  "<p>block</p>",
  "a\n  b",
  '<od-text name="Card">7</od-text> <od-text name="Row">a<br><b>b</b></od-text>',
  'x<od-text name="Header"/><od-text name="x"> 1\n2 </od-text>',
];

const MODE_COMMANDS: ReadonlySet<CommandName> = new Set([
  "addMode",
  "renameMode",
  "deleteMode",
  "moveMode",
]);

/**
 * `createNode` and `insertHtml` weigh more, `deleteNodes`, `deletePage` and the page edits less, so
 * documents grow to a few dozen nodes.
 */
export function pickCommand(rng: Rng): CommandName {
  if (chance(rng, 0.3)) return "createNode";
  // Replies, resolves and deletes need comments to act on.
  if (chance(rng, 0.02)) return "addComment";
  const name = pick(rng, COMMAND_NAMES) as CommandName;
  if (name === "deleteNodes" && chance(rng, 0.45)) return "createNode";
  // A page goes with everything on it: created more often than deleted, documents keep some.
  if (name === "deletePage" && chance(rng, 0.5)) return "createPage";
  // Page edits change little: part of their share builds content instead.
  if ((name === "renamePage" || name === "movePage") && chance(rng, 0.4)) return "insertHtml";
  // A mode is deleted only once another was added: the first one cannot be.
  if (name === "deleteMode") return chance(rng, 0.2) ? "addMode" : name;
  // The other mode edits change no node: part of their share goes to the other commands.
  if (MODE_COMMANDS.has(name) && chance(rng, 0.4)) return pickCommand(rng);
  // `setToken` edits the same tokens: part of its share goes to the two commands that find a node
  // to change least often.
  if (name === "setTokens" && chance(rng, 0.4)) {
    return chance(rng, 0.5) ? "setSvg" : "setImageSource";
  }
  // A tag change narrows what may go where: frequent, it would leave few moves that succeed.
  if (name === "setTag" && chance(rng, 0.5)) return "moveNodes";
  return name;
}

export function generate(name: CommandName, doc: Document, rng: Rng): unknown {
  const generator = GENERATORS[name];
  if (generator === undefined) throw new Error(`No input generator for the command \`${name}\`.`);
  return generator(doc, rng);
}

/**
 * The HTML of `core`'s mixed-content import tests. The app's smoke test also renders those that
 * import with no diagnostic, to check that the text boxes match the original HTML in Chromium.
 */
export const MIXED_CONTENT_FIXTURES = {
  textBeforeInline: `<div>Send <span style="color: red">now</span></div>`,
  indentationBetweenBlocks: `<div>\n  <div>A</div>\n  <div>B</div>\n</div>`,
  spaceBetweenInlines: `<p><span>A</span> <span>B</span></p>`,
  textAroundBlock: `<div>A<div>B</div> C </div>`,
  inlineParentEdges: `<span> x <span>y</span></span>`,
  frameWithDirectText: `<div data-od-type="Frame">text</div>`,
  buttonNeighbor: `<div>Amount: <button>Max</button></div>`,
  convertedNeighbors: `<div>a <br> b <strong>c</strong></div>`,
  droppedForNesting: `<button><table><tr><td>A <button>x</button> B</td></tr></table></button>`,
  topLevelText: `  Hello <b>x</b>\n<div>y</div>  `,
  flexContainer: `<div style="display: flex; column-gap: 8px">\n  <span>A</span>\n  b <span>C</span>\n</div>`,
  // Rich text (#72): one Text each, a range and a line break.
  boldWord: `<p>Send <b>0.015 BTC</b> to Alice now, please.</p>`,
  lineBreak: `<p style="width: 120px">Line one<br>Line two, long enough to wrap</p>`,
} as const;

/**
 * A small card, written as an agent would: indented, with shorthands, text, nested elements and the
 * tokens `--ink` and `--brand`. The milestone 1 test, the MCP's end-to-end test and the app's smoke
 * test all build it.
 */
export const MILESTONE_1_CARD = `
<div data-od-name="Card" style="display: flex; flex-direction: column; gap: 12px; padding: 16px 24px; border: 1px solid #E5E7EB; border-radius: 12px; background-color: #fff">
  <header style="display: flex; justify-content: space-between; align-items: center">
    <h2 data-od-name="Title" style="font-size: 18px; font-weight: 600; color: var(--ink)">Send bitcoin</h2>
    <span data-od-name="Step" style="font-size: 12px">Step 1 of 2</span>
  </header>
  <p style="line-height: 20px">Choose an amount &amp; a recipient.</p>
  <div data-od-name="Amount" style="display: flex; gap: 8px">
    <label>Amount</label>
    <span data-od-name="Value" style="font-weight: 700">0.015 BTC</span>
  </div>
  <footer style="display: flex; justify-content: flex-end">
    <button data-od-name="Cancel" style="padding: 8px 16px; border: 1px solid #d1d5db">Cancel</button>
    <button data-od-name="Send" style="padding: 8px 16px; border-radius: 8px; background-color: var(--brand); color: #fff">Send</button>
  </footer>
</div>
`;

export {
  PERF_FILES,
  type PerfDocumentOptions,
  type PerfFile,
  type PerfShape,
  perfDocument,
} from "./perf-documents.ts";
