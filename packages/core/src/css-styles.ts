import {
  asciiLowercase,
  type CssDiagnostic,
  type CssDiagnosticReason,
  cssTrim,
  parseCssValue,
  readDeclarationList,
  withoutImportant,
} from "./css-parse.ts";
import {
  longhandsOf,
  type ReadDeclaration,
  refuseDependents,
  type WrittenOver,
} from "./css-dependents.ts";
import { flattenTransform } from "./css-transform.ts";
import { type CssNode, generate, lexer, walk } from "./css-tree.js";
import {
  canonicalValue,
  CSS_WIDE_KEYWORDS,
  type DeclarationReason,
  findFunction,
  isMvpProperty,
  isNumberNode,
  matchesGrammar,
  mathVariants,
  MVP_PROPERTIES,
  notValidMessage,
  unsupportedPropertyMessage,
  validateDeclaration,
  MAX_FALLBACK_DEPTH,
} from "./css-values.ts";
import {
  DEFAULT_MODE,
  firstMode,
  readVarUses,
  replaceVarUses,
  resolveToken,
  type Token,
  TOKEN_SEPARATOR,
  tokenReference,
  tokenReferences,
  type Tokens,
  type TokenType,
} from "./tokens.ts";

export { tokenReference, tokenReferences };

/** Normalized styles: MVP longhands only, each value canonical, with `var(--name)` anywhere in it. */
export type Styles = Record<string, string>;

export type NormalizeResult = {
  styles: Styles;
  diagnostics: CssDiagnostic[];
  /** The write makes the text wrap (`wrapsText`), whatever the node inherits. */
  wraps?: true;
};

/** A declaration as `parseDeclarationList` reads it. */
export type DeclarationInput = { property: string; value: string; important?: boolean };

/** The reasons `validateStyle` gives: those of `validateDeclaration`, and those of `var()` references. */
export type StyleReason =
  | DeclarationReason
  | Extract<CssDiagnosticReason, "unknown-token" | "token-mismatch" | "var-fallback-not-supported">;

export type StyleResult =
  | { ok: true; value: string }
  /** `token` is the token a `var()` names, when the failure is about that token alone. */
  | { ok: false; diagnostic: CssDiagnostic & { reason: StyleReason }; token?: string };

const EMPTY_TOKENS: Tokens = { modes: [DEFAULT_MODE], items: {} };

/**
 * Names accepted as input for one longhand, whose values they take as they are (#126): the logical
 * names, the writing mode being fixed, horizontal and left to right, and the prefixed names of two
 * properties, which browsers read as the same one.
 */
export const OTHER_NAMES = {
  "margin-inline-start": "margin-left",
  "margin-inline-end": "margin-right",
  "margin-block-start": "margin-top",
  "margin-block-end": "margin-bottom",
  "padding-inline-start": "padding-left",
  "padding-inline-end": "padding-right",
  "padding-block-start": "padding-top",
  "padding-block-end": "padding-bottom",
  "inset-inline-start": "left",
  "inset-inline-end": "right",
  "inset-block-start": "top",
  "inset-block-end": "bottom",
  "inline-size": "width",
  "block-size": "height",
  "min-inline-size": "min-width",
  "min-block-size": "min-height",
  "max-inline-size": "max-width",
  "max-block-size": "max-height",
  "-webkit-background-clip": "background-clip",
  "-webkit-clip-path": "clip-path",
} as const;
type OtherName = keyof typeof OTHER_NAMES;
const isOtherName = (property: string): property is OtherName =>
  Object.hasOwn(OTHER_NAMES, property);
/** The property an input name stands for: itself, unless it is one of `OTHER_NAMES`. */
export const longhandName = (property: string): string =>
  isOtherName(property) ? OTHER_NAMES[property] : property;

/** The shorthands accepted as input, expanded into longhands, never stored. */
export const SHORTHANDS = [
  "margin",
  "padding",
  "inset",
  "gap",
  "overflow",
  "border",
  "border-radius",
  "flex",
  // Second wave (#56).
  "grid-column",
  "grid-row",
  "place-items",
  "place-content",
  "place-self",
  "background",
  // #125: the other shorthands whose longhands are all supported, and the logical spacing ones.
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-width",
  "border-style",
  "border-color",
  "outline",
  "text-decoration",
  "flex-flow",
  "font",
  "padding-inline",
  "padding-block",
  "margin-inline",
  "margin-block",
  // Third wave (#126).
  "inset-inline",
  "inset-block",
  "border-inline",
  "border-block",
  "border-inline-start",
  "border-inline-end",
  "border-block-start",
  "border-block-end",
  "grid-area",
  "text-wrap",
  "-webkit-text-stroke",
  ...(Object.keys(OTHER_NAMES) as OtherName[]),
] as const;
export type Shorthand = (typeof SHORTHANDS)[number];
const SHORTHAND_SET: ReadonlySet<string> = new Set(SHORTHANDS);
/** Every property a declaration may name: what an unknown one is compared with for a suggestion. */
const ACCEPTED_PROPERTIES: readonly string[] = [...MVP_PROPERTIES, ...SHORTHANDS];

/** `unsupportedPropertyMessage` with a suggestion among the longhands and the shorthands. */
export function unknownPropertyMessage(property: string): string {
  return unsupportedPropertyMessage(property, ACCEPTED_PROPERTIES);
}
const SIDES = ["top", "right", "bottom", "left"] as const;
const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"] as const;
const BORDER_KINDS = ["width", "style", "color"] as const;
/** The writing mode is fixed, horizontal and left to right: inline is left then right. */
const INLINE_SIDES = ["left", "right"] as const;
const BLOCK_SIDES = ["top", "bottom"] as const;

const borderSide = (side: string) => BORDER_KINDS.map((kind) => `border-${side}-${kind}`);

/** The longhands each shorthand sets, every one of them, whatever its value. */
export const SHORTHAND_LONGHANDS: Readonly<Record<Shorthand, readonly string[]>> = {
  margin: SIDES.map((side) => `margin-${side}`),
  padding: SIDES.map((side) => `padding-${side}`),
  inset: SIDES,
  gap: ["row-gap", "column-gap"],
  overflow: ["overflow-x", "overflow-y"],
  border: SIDES.flatMap((side) => BORDER_KINDS.map((kind) => `border-${side}-${kind}`)),
  "border-radius": CORNERS.map((corner) => `border-${corner}-radius`),
  flex: ["flex-grow", "flex-shrink", "flex-basis"],
  "grid-column": ["grid-column-start", "grid-column-end"],
  "grid-row": ["grid-row-start", "grid-row-end"],
  "place-items": ["align-items", "justify-items"],
  "place-content": ["align-content", "justify-content"],
  "place-self": ["align-self", "justify-self"],
  background: [
    "background-image",
    "background-position",
    "background-size",
    "background-repeat",
    "background-origin",
    "background-clip",
    "background-color",
  ],
  "border-top": borderSide("top"),
  "border-right": borderSide("right"),
  "border-bottom": borderSide("bottom"),
  "border-left": borderSide("left"),
  "border-width": SIDES.map((side) => `border-${side}-width`),
  "border-style": SIDES.map((side) => `border-${side}-style`),
  "border-color": SIDES.map((side) => `border-${side}-color`),
  outline: ["outline-width", "outline-style", "outline-color"],
  "text-decoration": [
    "text-decoration-line",
    "text-decoration-style",
    "text-decoration-color",
    "text-decoration-thickness",
  ],
  "flex-flow": ["flex-direction", "flex-wrap"],
  // `font` resets every `font-variant-*`: `font-variant-numeric` is the one the subset stores.
  font: [
    "font-style",
    "font-weight",
    "font-size",
    "line-height",
    "font-family",
    "font-variant-numeric",
  ],
  "padding-inline": INLINE_SIDES.map((side) => `padding-${side}`),
  "padding-block": BLOCK_SIDES.map((side) => `padding-${side}`),
  "margin-inline": INLINE_SIDES.map((side) => `margin-${side}`),
  "margin-block": BLOCK_SIDES.map((side) => `margin-${side}`),
  "inset-inline": INLINE_SIDES,
  "inset-block": BLOCK_SIDES,
  "border-inline": INLINE_SIDES.flatMap(borderSide),
  "border-block": BLOCK_SIDES.flatMap(borderSide),
  "border-inline-start": borderSide("left"),
  "border-inline-end": borderSide("right"),
  "border-block-start": borderSide("top"),
  "border-block-end": borderSide("bottom"),
  "grid-area": ["grid-row-start", "grid-column-start", "grid-row-end", "grid-column-end"],
  // Whether the text wraps is `white-space`'s to say: see `settleWrapping`.
  "text-wrap": ["text-wrap-style"],
  "-webkit-text-stroke": ["-webkit-text-stroke-width", "-webkit-text-stroke-color"],
  ...(Object.fromEntries(
    Object.entries(OTHER_NAMES).map(([name, longhand]) => [name, [longhand]]),
  ) as unknown as Record<OtherName, readonly string[]>),
};

/** True for the shorthands of `SHORTHANDS`, compared exactly. */
export function isShorthand(property: string): property is Shorthand {
  return SHORTHAND_SET.has(property);
}

/**
 * Turns declarations, in reading order, into normalized styles: a later declaration overwrites
 * the longhands an earlier one set. A rejected declaration stores nothing and yields one diagnostic,
 * its neighbors are kept, but those that depend on it (`refuseDependents`). Without `tokens`, every
 * `var()` names an unknown token. Never throws.
 */
export function normalizeDeclarations(
  declarations: readonly DeclarationInput[],
  tokens: Tokens = EMPTY_TOKENS,
): NormalizeResult {
  return normalized(
    declarations.map((declaration) => readDeclaration(declaration, tokens)),
    tokens,
  );
}

/**
 * `parseDeclarationList` then `normalizeDeclarations`, with the diagnostics of both in reading
 * order. `before`: the styles the result is merged into, when there are some.
 */
export function parseInlineStyle(
  text: string,
  tokens: Tokens = EMPTY_TOKENS,
  before: Readonly<Styles> = {},
): NormalizeResult {
  const list: ReadDeclaration[] = [];
  readDeclarationList(text, {
    declaration: (declaration) => list.push(readDeclaration(declaration, tokens)),
    diagnostic: (diagnostic) => list.push(unreadDeclaration(diagnostic)),
  });
  return normalized(list, tokens, before);
}

/** What the declarations of a write that only sets leave, once those left alone are refused. */
function normalized(
  list: ReadDeclaration[],
  tokens: Tokens,
  before: Readonly<Styles> = {},
): NormalizeResult {
  settleDeclarations(list, tokens, { before: [before] });
  const styles = longhandsOf(list) as Styles;
  const diagnostics = list.flatMap((each) => each.diagnostics) as CssDiagnostic[];
  if (!wrapsText(list)) return { styles, diagnostics };
  const wrapped = wrappedWhiteSpace({ ...before, ...styles });
  if (wrapped !== undefined) styles["white-space"] = wrapped;
  return { styles, diagnostics, wraps: true };
}

/**
 * What every style write runs on its declarations, each read on its own (`readDeclaration`), before
 * it stores any: a prefixed name gives way to the property itself (`settlePrefixed`), then
 * `refuseDependents` with the document's tokens. `wrapsText` is left to the caller, node by node.
 */
export function settleDeclarations(
  list: ReadDeclaration[],
  tokens: Tokens,
  over?: WrittenOver,
): void {
  settlePrefixed(list);
  const modes = tokens.modes.length > 0 ? tokens.modes : [DEFAULT_MODE];
  refuseDependents(
    list,
    (styles) =>
      modes.map((mode) => {
        const literals: Styles = {};
        for (const [property, value] of Object.entries(styles)) {
          const literal =
            value === null ? undefined : resolveStyleValue(property, value, tokens, mode);
          if (literal !== undefined) literals[property] = literal;
        }
        return literals;
      }),
    over,
  );
}

/**
 * A prefixed name written beside the property it stands for (`-webkit-background-clip: text;
 * background-clip: text`, as agents write both) sets nothing: the property says it, whatever the
 * order, unless it is removed or a shorthand sets it since. With another value, the declaration is
 * refused, so it is not lost without a word.
 */
function settlePrefixed(list: readonly ReadDeclaration[]): void {
  /** By longhand: the last declaration that sets it by another name than a prefixed one. */
  const setBy = new Map<string, ReadDeclaration>();
  for (const each of list) {
    if (isOtherName(each.property)) continue;
    for (const longhand of Object.keys(each.longhands)) {
      if (each.longhands[longhand] !== undefined) setBy.set(longhand, each);
    }
  }
  for (const declaration of list) {
    const { property, value, longhands } = declaration;
    if (!property.startsWith("-webkit-") || !isOtherName(property)) continue;
    const longhand = OTHER_NAMES[property];
    const last = setBy.get(longhand);
    const kept = last?.property === longhand ? last.longhands[longhand] : undefined;
    if (typeof kept !== "string" || typeof longhands[longhand] !== "string") continue;
    declaration.longhands = {};
    declaration.superseded = true;
    if (longhands[longhand] === kept) continue;
    declaration.diagnostics = [
      {
        property,
        value,
        reason: "unsupported-value",
        message:
          `\`${property}: ${value}\`: not used, as \`${longhand}: ${kept}\` is written too. ` +
          `Write \`${longhand}\` alone.`,
      },
    ];
  }
}

/** What `text-wrap` makes of a `white-space` that keeps a text on its lines. */
const WRAPPED: Readonly<Record<string, string>> = { nowrap: "normal", pre: "pre-wrap" };

/**
 * `text-wrap: balance` also says that the text wraps: in Chrome it takes over the `nowrap` of a
 * `white-space` set before it, on the node or on an ancestor. `text-wrap-style` alone does not. So
 * what a write that `wrapsText` leaves on a node (`styles`) also needs the `white-space` this
 * returns: `undefined` when the text wraps already. `inherited` is the `white-space` the node takes
 * from its ancestors, if any.
 */
export function wrappedWhiteSpace(
  styles: Readonly<Record<string, string>>,
  inherited?: string,
): string | undefined {
  const value = styles["white-space"] ?? inherited ?? "normal";
  return Object.hasOwn(WRAPPED, value) ? WRAPPED[value] : undefined;
}

/** Whether a write says `text-wrap`, and no `white-space` after it. */
export function wrapsText(list: readonly ReadDeclaration[]): boolean {
  const last = list.findLast(
    ({ property, longhands }) =>
      longhands["white-space"] !== undefined ||
      (property === "text-wrap" && typeof longhands["text-wrap-style"] === "string"),
  );
  return last?.property === "text-wrap";
}

/** Reads one declaration on its own: the longhands it sets, or why it is refused. Never throws. */
export function readDeclaration(declaration: DeclarationInput, tokens: Tokens): ReadDeclaration {
  const result: NormalizeResult = { styles: {}, diagnostics: [] };
  normalizeInto(declaration, tokens, result);
  const { property, value } = declaration;
  return { property, value, longhands: result.styles, diagnostics: result.diagnostics };
}

/** A declaration of `value: null`: the longhands it removes, or why there is none. Never throws. */
export function readRemoval(property: string): ReadDeclaration {
  const removed = isShorthand(property)
    ? SHORTHAND_LONGHANDS[property]
    : isMvpProperty(property)
      ? [property]
      : [];
  return {
    property,
    value: null,
    longhands: Object.fromEntries(removed.map((longhand) => [longhand, null])),
    diagnostics:
      removed.length > 0
        ? []
        : [
            {
              property,
              value: null,
              reason: "unsupported-property",
              message: `${unknownPropertyMessage(property)} There is nothing to remove.`,
            },
          ],
  };
}

/** A part of a `style` text that is no declaration, in its place among them. */
export function unreadDeclaration(diagnostic: ReadDeclaration["diagnostics"][0]): ReadDeclaration {
  const { property, value } = diagnostic;
  return { property, value, longhands: {}, diagnostics: [diagnostic] };
}

/** `property: value` pairs sorted by property and joined by `; `, as a `style` attribute holds them. */
export function serializeInlineStyle(styles: Styles): string {
  return Object.keys(styles)
    .toSorted()
    .map((property) => `${property}: ${styles[property]}`)
    .join("; ");
}

function normalizeInto(
  { property, value, important }: DeclarationInput,
  tokens: Tokens,
  result: NormalizeResult,
): void {
  const reject = (reason: CssDiagnosticReason, message: string) => {
    result.diagnostics.push({ property, value, reason, message });
  };
  if (!isShorthand(property) && !isMvpProperty(property)) {
    reject(
      "unsupported-property",
      property.startsWith("--")
        ? `\`${property}\`: custom properties are not supported, define a token instead.`
        : unknownPropertyMessage(property),
    );
    return;
  }
  // A value given on its own (`setStyles`) holds the flag as text.
  const bare = important === true ? value : withoutImportant(value);
  if (bare !== undefined) {
    reject(
      "important-not-supported",
      `\`${property}: ${bare} !important\`: remove \`!important\`.`,
    );
    return;
  }
  // A fallback is settled first, so a shorthand and a longhand read the value CSS would use.
  const fallbacks: SettledFallback[] = [];
  const literal = settleFallbacks(value, tokens, fallbacks, 0);
  const settled = property === "transform" ? flattenTransform(literal) : literal;
  const outcome = isShorthand(property)
    ? expandShorthand(property, settled, tokens)
    : validateStyle(property, settled, tokens);
  if (!outcome.ok) {
    const { diagnostic } = outcome;
    result.diagnostics.push(
      settled === value
        ? diagnostic
        : {
            property,
            value,
            reason: diagnostic.reason,
            message: `\`${property}: ${value}\`: rejected, read as ${withoutSeparators(diagnostic.message)}`,
          },
    );
    return;
  }
  if ("longhands" in outcome) {
    for (const [longhand, longhandValue] of outcome.longhands) {
      result.styles[longhand] = longhandValue;
    }
  } else result.styles[property] = outcome.value;
  if (fallbacks.length > 0) result.diagnostics.push(fallbackDiagnostic(property, value, fallbacks));
}

/** One diagnostic for every fallback a declaration used, whatever their number. */
function fallbackDiagnostic(
  property: string,
  value: string,
  fallbacks: readonly SettledFallback[],
): CssDiagnostic {
  const names = [...new Set(fallbacks.map(({ token }) => `\`${token}\``))];
  const what =
    names.length === 1
      ? `${names[0]} is not a token, so its fallback was`
      : `${names.join(", ")} are not tokens, so their fallbacks were`;
  return {
    property,
    value,
    reason: "var-fallback-used",
    message:
      `\`${property}: ${value}\`: ${what} stored in place of the \`var()\`. Define the token ` +
      "and set the style again to use it.",
  };
}

/**
 * Whether a diagnostic of `normalizeDeclarations` (or of a command built on it) means its
 * declaration was refused: every one does but `var-fallback-used`, a warning on a declaration kept.
 */
export function isRejection(diagnostic: { reason: string }): boolean {
  return diagnostic.reason !== "var-fallback-used";
}

/** A fallback written in place of the `var()` of an unknown token. */
type SettledFallback = { token: string; fallback: string };

/**
 * `value` with the fallback of each `var(--name, fallback)` settled as CSS would read it on the
 * canvas: dropped when `--name` is a token (it has a value in every mode, and a token in use cannot
 * be deleted, so the fallback never applies), written in the `var()`'s place otherwise, its own
 * `var()`s settled the same way, as separate CSS tokens. Each fallback written in is added to `used`. An empty fallback of
 * an unknown token is dropped too, leaving `var(--name)` to be refused as unknown. The rest of the
 * text is kept as written; a value with no fallback is returned unchanged.
 */
function settleFallbacks(
  value: string,
  tokens: Tokens,
  used: SettledFallback[],
  depth: number,
): string {
  if (!/var\(/i.test(value) || !value.includes(",")) return value;
  const ast = parseCssValue(value, true);
  if (ast === null) return value;
  const edits: { start: number; end: number; text: string }[] = [];
  walk(ast, (node) => {
    if (node.type !== "Function" || asciiLowercase(node.name) !== "var") return;
    const [name, comma, raw, ...rest] = node.children.toArray();
    if (
      name?.type !== "Identifier" ||
      !name.name.startsWith("--") ||
      comma?.type !== "Operator" ||
      comma.value !== "," ||
      raw?.type !== "Raw" ||
      rest.length > 0 ||
      node.loc === undefined
    ) {
      return; // Not a fallback as CSS writes one: left to validation.
    }
    const fallback = cssTrim(raw.value);
    let text = `var(${name.name})`;
    if (!Object.hasOwn(tokens.items, name.name) && fallback !== "") {
      if (depth >= MAX_FALLBACK_DEPTH) return;
      // CSS substitutes tokens, not text: the fallback neither merges with its neighbors
      // (`var(--x, 8px)0` is `8px 0`, `var(--x, 8)px` is `8 px`) nor gains a space from them.
      const entry = { token: name.name, fallback };
      used.push(entry); // In reading order: before the fallbacks it holds.
      entry.fallback = settleFallbacks(fallback, tokens, used, depth + 1);
      text = `${TOKEN_SEPARATOR}${entry.fallback}${TOKEN_SEPARATOR}`;
    }
    edits.push({ start: node.loc.start.offset, end: node.loc.end.offset, text });
  });
  if (edits.length === 0) return value;
  let out = "";
  let from = 0;
  for (const { start, end, text } of edits) {
    out += value.slice(from, start) + text;
    from = end;
  }
  return cssTrim(out + value.slice(from));
}

/** A message quoting a value with tokens written in, without what separates them. */
const withoutSeparators = (message: string) => message.replaceAll(TOKEN_SEPARATOR, "");

/** The literal value of each of `names` in `mode`, or the first that has none. */
function valuesIn(
  tokens: Readonly<Tokens>,
  names: readonly string[],
  mode: string,
):
  | { ok: true; values: ReadonlyMap<string, string> }
  | { ok: false; token: string; message: string } {
  const values = new Map<string, string>();
  for (const name of names) {
    const resolved = resolveToken(tokens, name, mode);
    if (!resolved.ok) return { ok: false, token: name, message: resolved.message };
    values.set(name, resolved.value);
  }
  return { ok: true, values };
}

/** The token that holds the value of `name` in `mode`: itself, or where its aliases lead. It resolves. */
function aliasEnd(tokens: Readonly<Tokens>, name: string, mode: string): string {
  let end = name;
  for (;;) {
    const alias = tokenReference(tokens.items[end]?.values[mode] ?? "");
    if (alias === undefined) return end;
    end = alias;
  }
}

/**
 * Validates one stored style: an MVP longhand whose value is a literal accepted by
 * `validateDeclaration`, or holds `var(--name)`s, as the whole value or anywhere in it
 * (`calc(var(--s) * 2)`, a shadow's color), naming tokens such that the property accepts the
 * value they leave, in every mode. The value is returned in canonical form, its `var()`s kept.
 */
export function validateStyle(property: string, value: string, tokens: Tokens): StyleResult {
  const fail = (reason: StyleReason, message: string, token?: string): StyleResult => {
    const diagnostic = {
      property,
      value,
      reason,
      message: `\`${property}: ${value}\`: ${message}`,
    };
    return token === undefined ? { ok: false, diagnostic } : { ok: false, diagnostic, token };
  };
  const { uses, problem, whole } = readVarUses(value);
  if (!isMvpProperty(property) || (uses.length === 0 && problem === null)) {
    return validateDeclaration(property, value);
  }
  if (problem === "fallback") {
    return fail("var-fallback-not-supported", "`var()` with a fallback is not supported.");
  }
  if (problem === "invalid") return fail("invalid-value", "`var()` must name a token (`--name`).");

  // A style holds in every mode: the tokens' values, aliases followed, must fit in each.
  const modes = tokens.modes.length > 0 ? tokens.modes : [DEFAULT_MODE];
  const names = tokenReferences(value);
  const only = names.length === 1 ? names[0] : undefined;
  for (const mode of modes) {
    const found = valuesIn(tokens, names, mode);
    if (!found.ok) return fail("unknown-token", found.message, found.token);
    const { values } = found;
    const where = modes.length > 1 ? `in mode \`${mode}\`, ` : "";
    if (whole) {
      const literal = values.get(only as string) as string;
      if (validateDeclaration(property, literal).ok) continue;
      return fail(
        "token-mismatch",
        `${where}the value of \`${only}\`, \`${literal}\`, is not valid for \`${property}\`.`,
        only,
      );
    }
    const literal = replaceVarUses(value, uses, ({ name }) => values.get(name) as string);
    const checked = validateDeclaration(property, literal);
    if (checked.ok) continue;
    // A unit or a function the subset refuses is so whatever the tokens hold.
    const { reason, message } = checked.diagnostic;
    // The token to set, past aliases: one of `0` that is enough by itself, and may be a length.
    const ends = new Map(names.map((name) => [name, aliasEnd(tokens, name, mode)]));
    const zero = [...new Set(ends.values())].find((end) => {
      const token = tokens.items[end];
      if (token?.type !== "dimension" || token.values[mode] !== "0") return false;
      const inPx = replaceVarUses(value, uses, ({ name }) =>
        ends.get(name) === end ? "0px" : (values.get(name) as string),
      );
      return validateDeclaration(property, inPx).ok;
    });
    const hint =
      zero === undefined
        ? ""
        : ` \`${zero}\` is \`0\`, which \`calc()\` does not add to a length: set the token to \`0px\`, or use another that is.`;
    return fail(
      reason === "invalid-value" ? "token-mismatch" : reason,
      `${where}read as ${withoutSeparators(message)}${hint}`,
      only,
    );
  }
  if (whole) return { ok: true, value: `var(${only})` };
  return { ok: true, value: canonicalValue(property, parseCssValue(value) as CssNode) };
}

/**
 * The literal `value`, a stored style of `property`, reads as in `mode` (the first by default):
 * each `var()` replaced with its token's value, aliases followed. `value` itself when it holds
 * none, `undefined` when a token does not resolve. The one way readers read a style through its
 * tokens, whole value or part of one.
 */
export function resolveStyleValue(
  property: string,
  value: string,
  tokens: Readonly<Tokens>,
  mode: string = firstMode(tokens),
): string | undefined {
  const { uses, problem, whole } = readVarUses(value);
  if (problem !== null) return undefined;
  if (uses.length === 0) return value;
  const names = tokenReferences(value);
  const found = valuesIn(tokens, names, mode);
  if (!found.ok) return undefined;
  const { values } = found;
  if (whole) return values.get(names[0] as string);
  const literal = replaceVarUses(value, uses, ({ name }) => values.get(name) as string);
  const checked = validateDeclaration(property, literal);
  return checked.ok ? checked.value : undefined;
}

type Expansion =
  | { ok: true; longhands: [string, string][] }
  | { ok: false; diagnostic: CssDiagnostic };

/**
 * A structural problem: the value does not have the shape the shorthand takes (`invalid-value`), or
 * a part the shorthand sets that no longhand stores (`unsupported-value`).
 */
class ShapeError {
  constructor(
    readonly message: string,
    readonly reason: "invalid-value" | "unsupported-value" = "invalid-value",
  ) {}
}

/**
 * Expands a shorthand into longhands in canonical form. Each longhand goes through
 * `validateStyle`: if one fails, the whole shorthand is rejected with one diagnostic.
 * `TOKEN_SHORTHANDS` take `var()`s, as a whole part of the value (`border: 1px solid var(--line)`)
 * or inside one (`padding: calc(var(--s) * 2)`): each longhand a part lands on stores the `var()`s
 * the part holds.
 */
function expandShorthand(property: Shorthand, value: string, tokens: Tokens): Expansion {
  const fail = (reason: CssDiagnosticReason, message: string): Expansion => ({
    ok: false,
    diagnostic: { property, value, reason, message: `\`${property}: ${value}\`: ${message}` },
  });
  if (isOtherName(property)) {
    const longhand = OTHER_NAMES[property];
    const checked = validateStyle(longhand, value, tokens);
    return checked.ok
      ? { ok: true, longhands: [[longhand, checked.value]] }
      : fail(checked.diagnostic.reason, `read as ${checked.diagnostic.message}`);
  }
  let ast = parseCssValue(value);
  if (ast === null || ast.type !== "Value" || ast.children.isEmpty) {
    return fail("invalid-value", "cannot read the value.");
  }
  let standIns: StandIns = new Map();
  let pairs: Pairs | null = null;
  if (findFunction(ast, (name) => name === "var") !== null) {
    // A token that is `0` in every mode fits where a length does, or where a number does.
    for (const zero of ["px", ""] as const) {
      const substituted = substituteTokens(property, value, tokens, zero);
      if (!substituted.ok) return fail(substituted.reason, substituted.message);
      ({ ast, standIns } = substituted);
      pairs = shorthandPairs(property, ast);
      if (pairs.ok || !substituted.hasZero) break;
    }
  }
  pairs ??= shorthandPairs(property, ast);
  if (!pairs.ok) {
    const types = [...new Set(standIns.values())].map(
      (name) => `\`${name}\` is a ${(tokens.items[name] as Token).type} token`,
    );
    const hint = types.length === 0 ? "" : ` (${types.join(", ")})`;
    // After the first sentence: what follows it is what to write instead.
    return fail(pairs.reason, pairs.message.replace(/\.(?= |$)/, `${hint}.`));
  }

  const longhands: [string, string][] = [];
  for (const [longhand, text] of pairs.pairs) {
    const checked = validateStyle(longhand, restoreTokens(text, standIns), tokens);
    if (!checked.ok) {
      return fail(
        checked.diagnostic.reason,
        `rejected as a whole, as ${withoutSeparators(checked.diagnostic.message)}`,
      );
    }
    longhands.push([longhand, checked.value]);
  }
  return { ok: true, longhands };
}

type Pairs =
  | { ok: true; pairs: [string, string][] }
  | { ok: false; reason: CssDiagnosticReason; message: string };

/** The longhands a shorthand's literal value sets, as written, before they are validated. */
function shorthandPairs(property: Exclude<Shorthand, OtherName>, ast: CssNode): Pairs {
  // The shorthand's own grammar first, so a malformed value is `invalid-value` whatever the order
  // of its parts (`padding: 1em auto`, `padding: inherit 8px`), as for a longhand.
  if (!matchesGrammar(property, ast)) {
    if (property !== "font") {
      return {
        ok: false,
        reason: "invalid-value",
        message: notValidMessage(property, ast, (given) => {
          const read = shorthandPairs(property, given);
          return read.ok && read.pairs.every(([name, text]) => validateDeclaration(name, text).ok);
        }),
      };
    }
    // Chrome's own system fonts, which css-tree 3.2.1's grammar does not know.
    const keyword = singleKeyword(ast);
    if (keyword !== null && CHROME_SYSTEM_FONTS.has(keyword)) {
      return { ok: false, reason: "unsupported-value", message: systemFontMessage(keyword) };
    }
    return {
      ok: false,
      reason: "invalid-value",
      message:
        "not a valid value for `font`: write `[style] [weight] size[/line-height] family`, " +
        `or the longhands, ${FONT_LONGHANDS}.`,
    };
  }
  const parts = topLevelParts(ast);

  // A CSS-wide keyword goes to every longhand, which rejects it with its reason, whatever the
  // shorthand's expander makes of it (`background: inherit` is no layer).
  const only = parts.length === 1 && parts[0]?.type === "Identifier" ? parts[0].name : null;
  const wide = only !== null && CSS_WIDE_KEYWORDS.has(asciiLowercase(only)) ? only : null;
  try {
    return {
      ok: true,
      pairs:
        wide !== null
          ? SHORTHAND_LONGHANDS[property].map((longhand) => [longhand, wide])
          : EXPANDERS[property](parts, ast),
    };
  } catch (error) {
    if (error instanceof ShapeError)
      return { ok: false, reason: error.reason, message: error.message };
    throw error;
  }
}

function topLevelParts(ast: CssNode): CssNode[] {
  return ast.type === "Value"
    ? ast.children.toArray().filter((node) => node.type !== "WhiteSpace")
    : [];
}

/**
 * The shorthands whose value may hold a `var()`, as one of its parts or inside one. Each reads its
 * parts by position or by kind (a width, a style or a color for `border`), and a token's type fixes
 * its kind in every mode. `flex` is left out: a dimension token of `0` would be read as a flex factor.
 */
export const TOKEN_SHORTHANDS: ReadonlySet<Shorthand> = new Set<Shorthand>([
  "margin",
  "padding",
  "inset",
  "gap",
  "border",
  "border-radius",
  "background",
  // One side of `border`, read by the same expander (#119).
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  // By position, as the physical ones.
  "padding-inline",
  "padding-block",
  "margin-inline",
  "margin-block",
  "inset-inline",
  "inset-block",
  // By kind, as `border`.
  "-webkit-text-stroke",
  ...(Object.keys(OTHER_NAMES) as OtherName[]),
]);

/**
 * The token each `var()` of a shorthand names, by the marker (digits found nowhere else in the
 * value) of the literal standing for it while the shorthand is expanded: a literal of the token's
 * type, so the expander reads it as CSS reads the token's value.
 */
type StandIns = ReadonlyMap<string, string>;

/** A literal of each type a whole part of a shorthand can be, holding `marker`. */
const STAND_INS: Partial<Record<TokenType, (marker: string) => string>> = {
  color: (marker) => `#${marker}`,
  dimension: (marker) => `${marker}px`,
  gradient: (marker) => `linear-gradient(#${marker},#${marker})`,
};

/**
 * A literal of each type a `var()` inside a part can be; `unit` is a dimension's. A percentage is
 * under 1%, as `color-mix()` takes none over 100%.
 */
const INNER_STAND_INS: Partial<Record<TokenType, (marker: string, unit: string) => string>> = {
  color: (marker) => `#${marker}`,
  dimension: (marker, unit) => `${unit === "%" ? "." : ""}${marker}${unit}`,
  number: (marker) => marker,
};

/**
 * What a dimension token is, for a function that takes a percentage only (`hsl()`) or a length
 * only: read from the modes where it is not `0`, which is either. `null` when it is `0` in all.
 */
function dimensionUnit(tokens: Tokens, name: string): "%" | "px" | null {
  for (const mode of tokens.modes) {
    const resolved = resolveToken(tokens, name, mode);
    if (!resolved.ok || /^[+-]?[\d.]+(?:e[+-]?\d+)?$/i.test(resolved.value)) continue;
    return resolved.value.endsWith("%") ? "%" : "px";
  }
  return null;
}

/** Every stand-in of `STAND_INS` and `INNER_STAND_INS`, as `generate` writes it. */
const STAND_IN = /linear-gradient\(#(\d{6,}),#\1\)|#(\d{6,})|\.?(\d{6,})(?:px|%)?/g;

/** `text`, from an expander, with each stand-in as the `var()` it stands for. */
function restoreTokens(text: string, standIns: StandIns): string {
  if (standIns.size === 0) return text;
  return text.replace(STAND_IN, (written, gradient, color, number) => {
    const name = standIns.get(gradient ?? color ?? number);
    return name === undefined ? written : `${TOKEN_SEPARATOR}var(${name})${TOKEN_SEPARATOR}`;
  });
}

type Substitution =
  | { ok: true; ast: CssNode; standIns: StandIns; hasZero: boolean }
  | { ok: false; reason: CssDiagnosticReason; message: string };

const refuse = (reason: CssDiagnosticReason, message: string): Substitution => ({
  ok: false,
  reason,
  message,
});

/** Every six or seven digits that follow each other in `value`: what no stand-in may read as. */
function numbersIn(value: string): ReadonlySet<string> {
  const found = new Set<string>();
  for (const [digits] of value.matchAll(/\d{6,}/g)) {
    for (let i = 0; i + 6 <= digits.length; i++) {
      found.add(digits.slice(i, i + 6));
      found.add(digits.slice(i, i + 7));
    }
  }
  return found;
}

/**
 * `value` with each `var()` replaced with a stand-in, or why the shorthand cannot take them. A
 * dimension inside a part that is `0` in every mode is a length or a number, as `zero` says:
 * `hasZero` tells that there is one.
 */
function substituteTokens(
  property: Shorthand,
  value: string,
  tokens: Tokens,
  zero: "px" | "",
): Substitution {
  if (!TOKEN_SHORTHANDS.has(property)) {
    return refuse(
      "var-in-shorthand-not-supported",
      `\`var()\` is not supported in \`${property}\`: write the longhands out ` +
        `(${SHORTHAND_LONGHANDS[property].map((longhand) => `\`${longhand}\``).join(", ")}).`,
    );
  }
  const { uses, problem } = readVarUses(value);
  if (problem === "fallback") {
    return refuse("var-fallback-not-supported", "`var()` with a fallback is not supported.");
  }
  if (problem === "invalid") {
    return refuse("invalid-value", "`var()` must name a token (`--name`).");
  }
  for (const name of tokenReferences(value)) {
    const resolved = resolveToken(tokens, name);
    if (!resolved.ok) return refuse("unknown-token", resolved.message);
  }

  const wholeParts = new Set(
    topLevelParts(parseCssValue(value, true) as CssNode).map((part) => part.loc?.start.offset),
  );
  let hasZero = false;
  let next = 919_100;
  const taken = numbersIn(value);
  const standIns = new Map<string, string>();
  const literals: string[] = [];
  for (const { name, start } of uses) {
    const whole = wholeParts.has(start);
    const { type } = tokens.items[name] as Token;
    const standIn = (whole ? STAND_INS : INNER_STAND_INS)[type];
    if (standIn === undefined) {
      return refuse(
        "token-mismatch",
        `\`${name}\` is a ${type} token: no part of \`${property}\` ` +
          `${whole ? "takes" : "can hold"} one.`,
      );
    }
    while (taken.has(String(next))) next++;
    const marker = String(next++);
    const unit = whole || type !== "dimension" ? "px" : dimensionUnit(tokens, name);
    if (unit === null) hasZero = true;
    literals.push(standIn(marker, unit ?? zero));
    standIns.set(marker, name);
  }
  const ast = parseCssValue(replaceVarUses(value, uses, (_, index) => literals[index] as string));
  if (ast === null) return refuse("invalid-value", "cannot read the value.");
  return { ok: true, ast, standIns, hasZero };
}

const EXPANDERS: Readonly<
  Record<Exclude<Shorthand, OtherName>, (parts: CssNode[], ast: CssNode) => [string, string][]>
> = {
  margin: (parts) => boxSides(parts, (side) => `margin-${side}`),
  padding: (parts) => boxSides(parts, (side) => `padding-${side}`),
  inset: (parts) => boxSides(parts, (side) => side),
  gap: (parts) => pair(parts, "row-gap", "column-gap"),
  overflow: (parts) => pair(parts, "overflow-x", "overflow-y"),
  border: (parts) => expandBorder(parts, SIDES),
  "border-radius": expandBorderRadius,
  flex: expandFlex,
  "grid-column": (parts) => expandGridLines(parts, "grid-column"),
  "grid-row": (parts) => expandGridLines(parts, "grid-row"),
  "place-items": (_, ast) => expandPlace(ast, "place-items", "align-items", "justify-items"),
  "place-content": (_, ast) =>
    expandPlace(ast, "place-content", "align-content", "justify-content"),
  "place-self": (_, ast) => expandPlace(ast, "place-self", "align-self", "justify-self"),
  background: (_, ast) => expandBackground(ast),
  "border-top": (parts) => expandBorder(parts, ["top"]),
  "border-right": (parts) => expandBorder(parts, ["right"]),
  "border-bottom": (parts) => expandBorder(parts, ["bottom"]),
  "border-left": (parts) => expandBorder(parts, ["left"]),
  "border-width": (parts) => boxSides(parts, (side) => `border-${side}-width`),
  "border-style": (parts) => boxSides(parts, (side) => `border-${side}-style`),
  "border-color": (parts) => boxSides(parts, (side) => `border-${side}-color`),
  outline: (_, ast) =>
    anyOrder("outline", ast, {
      "'outline-width'": ["outline-width", "medium"],
      "'outline-style'": ["outline-style", "none"],
      "'outline-color'": ["outline-color", "currentcolor"],
    }),
  "text-decoration": (_, ast) =>
    anyOrder("text-decoration", ast, {
      "'text-decoration-line'": ["text-decoration-line", "none"],
      "'text-decoration-style'": ["text-decoration-style", "solid"],
      "'text-decoration-color'": ["text-decoration-color", "currentcolor"],
      "'text-decoration-thickness'": ["text-decoration-thickness", "auto"],
    }),
  "flex-flow": (_, ast) =>
    anyOrder("flex-flow", ast, {
      "'flex-direction'": ["flex-direction", "row"],
      "'flex-wrap'": ["flex-wrap", "nowrap"],
    }),
  font: (_, ast) => expandFont(ast),
  "padding-inline": (parts) => pair(parts, "padding-left", "padding-right"),
  "padding-block": (parts) => pair(parts, "padding-top", "padding-bottom"),
  "margin-inline": (parts) => pair(parts, "margin-left", "margin-right"),
  "margin-block": (parts) => pair(parts, "margin-top", "margin-bottom"),
  "inset-inline": (parts) => pair(parts, "left", "right"),
  "inset-block": (parts) => pair(parts, "top", "bottom"),
  "border-inline": (parts) => expandBorder(parts, INLINE_SIDES),
  "border-block": (parts) => expandBorder(parts, BLOCK_SIDES),
  "border-inline-start": (parts) => expandBorder(parts, ["left"]),
  "border-inline-end": (parts) => expandBorder(parts, ["right"]),
  "border-block-start": (parts) => expandBorder(parts, ["top"]),
  "border-block-end": (parts) => expandBorder(parts, ["bottom"]),
  "grid-area": expandGridArea,
  "text-wrap": expandTextWrap,
  "-webkit-text-stroke": expandTextStroke,
};

/** Text of each part, refusing operators (`,` `/`) where a shorthand takes a plain list. */
function texts(parts: CssNode[], min: number, max: number): string[] {
  if (parts.length < min || parts.length > max) {
    throw new ShapeError(`expected ${min} to ${max} values, got ${parts.length}.`);
  }
  return parts.map((part) => {
    if (part.type === "Operator") throw new ShapeError(`unexpected \`${part.value}\`.`);
    return generate(part);
  });
}

/** CSS box rule: 1 to 4 values for top, right, bottom, left. */
function fourSides(values: string[]): [string, string, string, string] {
  const [top, right = top, bottom = top, left = right] = values as [string, ...string[]];
  return [top, right, bottom, left];
}

function boxSides(parts: CssNode[], name: (side: string) => string): [string, string][] {
  const values = fourSides(texts(parts, 1, 4));
  return SIDES.map((side, i) => [name(side), values[i] as string]);
}

function pair(parts: CssNode[], first: string, second: string): [string, string][] {
  const [a, b = a] = texts(parts, 1, 2) as [string, ...string[]];
  return [
    [first, a],
    [second, b],
  ];
}

const BORDER_PARTS = [
  ["width", "border-top-width", "medium"],
  ["style", "border-top-style", "none"],
  ["color", "border-top-color", "currentcolor"],
] as const;

/**
 * `border`, or a border of `sides` only: width, style and color in any order, each optional; the
 * omitted ones take their initial value.
 */
function expandBorder(
  parts: CssNode[],
  sides: readonly (typeof SIDES)[number][],
): [string, string][] {
  const found: Record<string, string> = {};
  for (const text of texts(parts, 1, 3)) {
    const part = BORDER_PARTS.find(
      ([kind, grammar]) => found[kind] === undefined && matchesGrammarText(grammar, text),
    );
    if (part === undefined) {
      throw new ShapeError(`\`${text}\` is not a border width, style or color, or is repeated.`);
    }
    found[part[0]] = text;
  }
  const result: [string, string][] = [];
  for (const side of sides) {
    for (const [kind, , initial] of BORDER_PARTS) {
      result.push([`border-${side}-${kind}`, found[kind] ?? initial]);
    }
  }
  return result;
}

/**
 * A shorthand of parts in any order, each optional (`a || b || c`): `parts` maps the syntax that
 * matched a part to its longhand and that longhand's initial value, which an omitted part takes.
 */
function anyOrder(
  property: string,
  ast: CssNode,
  parts: Readonly<Record<string, readonly [string, string]>>,
): [string, string][] {
  const found: Record<string, string> = {};
  for (const component of components(property, ast, 1)) {
    const part = Object.hasOwn(parts, component.syntax) ? parts[component.syntax] : undefined;
    if (part === undefined) throw new ShapeError(`cannot read \`${textOf(component)}\`.`);
    found[part[0]] = textOf(component);
  }
  return Object.values(parts).map(([longhand, initial]) => [longhand, found[longhand] ?? initial]);
}

function matchesGrammarText(property: string, text: string): boolean {
  const ast = parseCssValue(text);
  return ast !== null && matchesGrammar(property, ast);
}

/** 1 to 4 radii, then optionally `/` and 1 to 4 vertical radii: an elliptical corner is `h v`. */
function expandBorderRadius(parts: CssNode[]): [string, string][] {
  const slash = parts.findIndex((part) => part.type === "Operator" && part.value === "/");
  const horizontal = fourSides(texts(slash === -1 ? parts : parts.slice(0, slash), 1, 4));
  const vertical = slash === -1 ? null : fourSides(texts(parts.slice(slash + 1), 1, 4));
  return CORNERS.map((corner, i) => [
    `border-${corner}-radius`,
    vertical === null ? (horizontal[i] as string) : `${horizontal[i]} ${vertical[i]}`,
  ]);
}

/**
 * CSS Flexbox: `none` → `0 0 auto`, `auto` → `1 1 auto`, otherwise up to two numbers (grow, shrink)
 * and a basis, the basis first or last. A missing shrink is `1`, a missing basis `0%`. A math
 * function of a number (`calc(1 + 1)`) is a number, as in Chrome.
 */
function expandFlex(parts: CssNode[]): [string, string][] {
  const values = texts(parts, 1, 3);
  const isNumber = parts.map(isNumberNode);
  let grow: string;
  let shrink = "1";
  let basis = "0%";
  const only = values.length === 1 ? asciiLowercase(values[0] as string) : null;
  if (only === "none") [grow, shrink, basis] = ["0", "0", "auto"];
  else if (only === "auto") [grow, shrink, basis] = ["1", "1", "auto"];
  else if (values.length === 1) {
    if (isNumber[0] === true) grow = values[0] as string;
    else [grow, basis] = ["1", values[0] as string];
  } else {
    // The basis is the first value or the last one, whichever is not a flex factor.
    const basisFirst = isNumber[0] !== true;
    const factors = basisFirst ? values.slice(1) : values.slice(0, 2);
    const rest = basisFirst ? values.slice(0, 1) : values.slice(2);
    if (!basisFirst && values.length === 2 && isNumber[1] !== true) {
      [grow, basis] = [values[0] as string, values[1] as string];
    } else {
      [grow, shrink = "1"] = factors as [string, ...string[]];
      if (rest[0] !== undefined) basis = rest[0];
    }
  }
  return [
    ["flex-grow", grow],
    ["flex-shrink", shrink],
    ["flex-basis", basis],
  ];
}

/** `start [/ end]`: a line number, `span n` or `auto` each. A missing end is `auto`. */
function expandGridLines(
  parts: CssNode[],
  property: "grid-column" | "grid-row",
): [string, string][] {
  const slash = parts.findIndex((part) => part.type === "Operator" && part.value === "/");
  const start = slash === -1 ? parts : parts.slice(0, slash);
  const end = slash === -1 ? [] : parts.slice(slash + 1);
  return [
    // Up to 3 parts each (`span 2 name`): a named line is the longhand's to explain.
    [`${property}-start`, texts(start, 1, 3).join(" ")],
    [`${property}-end`, end.length === 0 ? "auto" : texts(end, 1, 3).join(" ")],
  ];
}

/**
 * `row-start [/ column-start [/ row-end [/ column-end]]]`, each a line number, `span n` or `auto`.
 * A missing one is `auto`: only a name would be repeated, and the subset has none.
 */
function expandGridArea(parts: CssNode[]): [string, string][] {
  const lines: CssNode[][] = [[]];
  for (const part of parts) {
    if (part.type === "Operator" && part.value === "/") lines.push([]);
    else lines.at(-1)?.push(part);
  }
  return SHORTHAND_LONGHANDS["grid-area"].map((longhand, i) => {
    const line = lines[i];
    return [longhand, line === undefined ? "auto" : texts(line, 1, 3).join(" ")];
  });
}

/** `wrap || <style>`: the style, `auto` when omitted. `nowrap` is `white-space`'s to say. */
function expandTextWrap(parts: CssNode[]): [string, string][] {
  const words = texts(parts, 1, 2).map(asciiLowercase);
  if (words.includes("nowrap")) {
    throw new ShapeError(
      "to keep a text on one line, write `white-space: nowrap`.",
      "unsupported-value",
    );
  }
  return [["text-wrap-style", words.find((word) => word !== "wrap") ?? "auto"]];
}

const isStrokeWidth = (text: string) => matchesGrammarText("-webkit-text-stroke-width", text);

/** A width and a color, in any order, each optional: no width paints no stroke. */
function expandTextStroke(parts: CssNode[]): [string, string][] {
  const values = texts(parts, 1, 2);
  return [
    ["-webkit-text-stroke-width", values.find(isStrokeWidth) ?? "0"],
    ["-webkit-text-stroke-color", values.find((text) => !isStrokeWidth(text)) ?? "currentcolor"],
  ];
}

/**
 * One part of a shorthand's value as its grammar reads it: the syntax it matched (a longhand
 * `'name'` or a type `<name>`), its nodes, and which comma-separated layer it is in.
 */
type Component = { syntax: string; nodes: CssNode[]; layer: number };

/**
 * Splits `ast` into the components the grammar of `property` matched, in order: the matched syntax
 * `depth` levels under the property (1 for `<'a'> || <'b'>`, 2 inside `background`'s layers).
 * Consecutive nodes of one component (`first baseline`, `left 10px top`) stay together.
 */
function components(property: string, ast: CssNode, depth: number): Component[] {
  // Matched with each math function replaced by a plain value of its type: css-tree 3.2.1 takes an
  // untyped `calc()` for the first number or dimension the grammar allows (`font: calc(500) medium
  // serif` would make it a size). The components keep the math functions as written.
  const typed = mathVariants(ast)?.[0];
  if (ast.type !== "Value" || typed?.type !== "Value") {
    throw new ShapeError("cannot read the value.");
  }
  const written = ast.children.toArray().filter((node) => node.type !== "WhiteSpace");
  const parts = typed.children.toArray().filter((node) => node.type !== "WhiteSpace");
  const partOf = new Map<CssNode, number>();
  parts.forEach((part, index) => {
    walk(part, (node) => {
      partOf.set(node, index);
    });
  });
  let match: MatchNode | null;
  try {
    match = lexer.matchProperty(property, typed).matched as MatchNode | null;
  } catch {
    match = null;
  }
  if (match === null) throw new ShapeError(`not a valid value for \`${property}\`.`);

  const owner = new Map<number, { component: MatchNode; syntax: string }>();
  const visit = (node: MatchNode, path: MatchNode[]): void => {
    const here = [...path, node];
    if (node.node !== undefined) {
      const index = partOf.get(node.node);
      const component = here[depth] ?? node;
      if (index !== undefined && !owner.has(index)) {
        owner.set(index, { component, syntax: syntaxName(component) });
      }
    }
    for (const child of node.match ?? []) visit(child, here);
  };
  visit(match, []);

  const result: Component[] = [];
  let layer = 0;
  let previous: MatchNode | null = null;
  written.forEach((part, index) => {
    if (part.type === "Operator" && part.value === ",") {
      layer++;
      previous = null;
      return;
    }
    const found = owner.get(index);
    if (found === undefined) throw new ShapeError(`cannot read \`${generate(part)}\`.`);
    const last = result.at(-1);
    if (last !== undefined && found.component === previous) last.nodes.push(part);
    else result.push({ syntax: found.syntax, nodes: [part], layer });
    previous = found.component;
  });
  return result;
}

/** A node of css-tree's match result, of which only these fields are read. */
type MatchNode = {
  syntax?: { type: string; name?: string; value?: string } | null;
  match?: MatchNode[];
  node?: CssNode;
};

function syntaxName(node: MatchNode): string {
  const syntax = node.syntax;
  if (syntax === null || syntax === undefined) return "";
  if (syntax.type === "Property") return `'${syntax.name ?? ""}'`;
  if (syntax.type === "Type") return `<${syntax.name ?? ""}>`;
  return syntax.value ?? syntax.name ?? "";
}

const textOf = (component: Component) => component.nodes.map((node) => generate(node)).join(" ");

/**
 * `<align> <justify>?`: a missing justify value is the align value, except a baseline in
 * `place-content`, which gives `start` (CSS Box Alignment).
 */
function expandPlace(
  ast: CssNode,
  property: string,
  align: string,
  justify: string,
): [string, string][] {
  const found: Record<string, string> = {};
  for (const component of components(property, ast, 1)) {
    found[component.syntax.slice(1, -1)] = textOf(component);
  }
  const alignValue = found[align];
  if (alignValue === undefined) throw new ShapeError(`not a valid value for \`${property}\`.`);
  const baseline = /(?:^|\s)baseline$/i.test(alignValue);
  return [
    [align, alignValue],
    [justify, found[justify] ?? (property === "place-content" && baseline ? "start" : alignValue)],
  ];
}

const BACKGROUND_INITIAL = {
  image: "none",
  position: "0% 0%",
  size: "auto",
  repeat: "repeat",
  origin: "padding-box",
  clip: "border-box",
};
type BackgroundLayer = { -readonly [K in keyof typeof BACKGROUND_INITIAL]?: string } & {
  boxes: string[];
};

/**
 * `background`: one or more layers separated by commas, the last one with an optional color. In a
 * layer, an image, a position with an optional `/ size`, a repeat, an attachment and one or two
 * boxes (origin, then clip; one box is both), in any order. What a layer omits takes its initial
 * value. The attachment is not stored: only `scroll`, its initial value, is accepted.
 */
function expandBackground(ast: CssNode): [string, string][] {
  const layers: BackgroundLayer[] = [];
  let color = "transparent";
  for (const component of components("background", ast, 2)) {
    const layer = (layers[component.layer] ??= { boxes: [] });
    const text = textOf(component);
    switch (component.syntax) {
      case "<bg-image>":
        layer.image = text;
        break;
      case "<bg-position>":
        layer.position = text;
        break;
      case "<bg-size>":
        layer.size = text;
        break;
      case "<repeat-style>":
        layer.repeat = text;
        break;
      case "<visual-box>":
        layer.boxes.push(text);
        break;
      case "'background-color'":
        color = text;
        break;
      case "<attachment>":
        if (asciiLowercase(text) !== "scroll") {
          throw new ShapeError(
            `\`${text}\` is not supported: a canvas has no viewport to fix a background to, ` +
              "and a design does not scroll.",
            "unsupported-value",
          );
        }
        break;
      case "/":
        break;
      default:
        throw new ShapeError(`cannot read \`${text}\`.`);
    }
  }
  const list = (pick: (layer: BackgroundLayer) => string) => layers.map(pick).join(", ");
  return [
    ["background-image", list((layer) => layer.image ?? BACKGROUND_INITIAL.image)],
    ["background-position", list((layer) => layer.position ?? BACKGROUND_INITIAL.position)],
    ["background-size", list((layer) => layer.size ?? BACKGROUND_INITIAL.size)],
    ["background-repeat", list((layer) => layer.repeat ?? BACKGROUND_INITIAL.repeat)],
    ["background-origin", list((layer) => layer.boxes[0] ?? BACKGROUND_INITIAL.origin)],
    [
      "background-clip",
      list((layer) => layer.boxes[1] ?? layer.boxes[0] ?? BACKGROUND_INITIAL.clip),
    ],
    ["background-color", color],
  ];
}

const FONT_LONGHANDS = SHORTHAND_LONGHANDS.font.map((longhand) => `\`${longhand}\``).join(", ");

const CHROME_SYSTEM_FONTS: ReadonlySet<string> = new Set([
  "-webkit-control",
  "-webkit-small-control",
  "-webkit-mini-control",
]);

/** The lowercase identifier `ast` is made of alone, or null. */
function singleKeyword(ast: CssNode): string | null {
  if (ast.type !== "Value" || ast.children.size !== 1) return null;
  const only = ast.children.first;
  return only?.type === "Identifier" ? asciiLowercase(only.name) : null;
}

function systemFontMessage(keyword: string): string {
  return `\`${keyword}\`, a system font, is not supported: write the longhands, ${FONT_LONGHANDS}.`;
}

/**
 * An `oblique` angle out of range: css-tree 3.2.1 drops it, and Chrome's parser (Electron 45.7.0)
 * refuses an angle whose number is outside [-90, 90], whatever its unit (`100grad` is refused,
 * `2rad` is not and is clamped later, nor is a math function). Checked in `font` only: the
 * `font-style` longhand accepted any angle before #125, and stored documents must keep opening.
 */
function isObliqueOutOfRange(node: CssNode): boolean {
  return node.type === "Dimension" && Math.abs(Number(node.value)) > 90;
}

/** A part of `font` that sets a longhand the subset does not store. */
function refuseFontPart(what: string): never {
  throw new ShapeError(
    `${what} is not supported: write the longhands, ${FONT_LONGHANDS}.`,
    "unsupported-value",
  );
}

/**
 * `font` in its common form, `[style] [weight] size[/line-height] family`: what is omitted takes its
 * initial value, `normal`, and so does `font-variant-numeric`, which `font` resets. A system font
 * (`caption`, `menu`…), a small-caps variant or a width other than `normal` sets a longhand the
 * subset does not store: rejected with the longhands to write.
 */
function expandFont(ast: CssNode): [string, string][] {
  const found: Record<string, string> = {};
  const families: string[][] = [];
  for (const component of components("font", ast, 1)) {
    const text = textOf(component);
    switch (component.syntax) {
      case "'font-style'":
        // Chrome refuses the whole `font`, keeping an earlier one.
        if (component.nodes.some(isObliqueOutOfRange)) {
          throw new ShapeError(`\`${text}\`: an oblique angle is from -90deg to 90deg.`);
        }
        found["font-style"] = text;
        break;
      case "'font-weight'":
      case "'font-size'":
      case "'line-height'":
        found[component.syntax.slice(1, -1)] = text;
        break;
      case "'font-family'":
        (families[component.layer] ??= []).push(text);
        break;
      case "/":
        break;
      case "<font-variant-css2>":
        if (asciiLowercase(text) !== "normal")
          refuseFontPart(`\`${text}\` (\`font-variant-caps\`)`);
        break;
      case "<font-width-css3>":
        if (asciiLowercase(text) !== "normal") refuseFontPart(`\`${text}\` (\`font-stretch\`)`);
        break;
      case "<system-family-name>":
      case "<-non-standard-font>":
        throw new ShapeError(systemFontMessage(text), "unsupported-value");
      default:
        throw new ShapeError(`cannot read \`${text}\`.`);
    }
  }
  const size = found["font-size"];
  if (size === undefined || families.length === 0) {
    throw new ShapeError("not a valid value for `font`.");
  }
  return [
    ["font-style", found["font-style"] ?? "normal"],
    ["font-weight", found["font-weight"] ?? "normal"],
    ["font-size", size],
    ["line-height", found["line-height"] ?? "normal"],
    ["font-family", families.map((family) => family.join(" ")).join(", ")],
    ["font-variant-numeric", "normal"],
  ];
}
