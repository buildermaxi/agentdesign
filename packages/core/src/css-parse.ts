import { generate, parse, tokenize, tokenTypes, type CssNode } from "./css-tree.js";
import { trimOf } from "./trim.ts";

/** Why a piece of CSS was not kept. */
export type CssDiagnosticReason =
  /** The text cannot be read as `property: value` declarations. */
  | "syntax-error"
  /** Not one of the MVP longhands, nor one of the accepted shorthands (custom properties included). */
  | "unsupported-property"
  /** The value does not match the property's CSS grammar. */
  | "invalid-value"
  /**
   * A value the grammar allows but the subset does not (`position: fixed`, `inherit`, a named grid
   * line, a `url()` that is not an image of the library…).
   */
  | "unsupported-value"
  /** A dimension in a unit outside `ALLOWED_UNITS` (`vw`, `pt`…). */
  | "unsupported-unit"
  /** A function outside `ALLOWED_FUNCTIONS`, or a `url()` outside `background-image`. */
  | "unsupported-function"
  | "important-not-supported"
  /** `var(--name)` names no token. */
  | "unknown-token"
  /** The value the tokens leave, in some mode, is not accepted for this property. */
  | "token-mismatch"
  /** A stored `var(--name, fallback)`: a fallback is only read on input (`var-fallback-used`). */
  | "var-fallback-not-supported"
  /**
   * `var(--name, fallback)` of an unknown token: the fallback was stored in its place, as CSS would
   * render it. The declaration is kept.
   */
  | "var-fallback-used"
  /** `var()` in a shorthand that does not take one (`flex`, `grid-row`…). */
  | "var-in-shorthand-not-supported"
  /**
   * Valid, but refused with another declaration of the same write that it depends on (a text's
   * `color` whose background was refused): on its own it would render worse than neither.
   */
  | "depends-on-refused";

/** A problem found in CSS, reported rather than silently dropped. Shared by every CSS step of `core`. */
export type CssDiagnostic = {
  /** As received (only lowercased by `parseDeclarationList`). */
  property: string;
  /** As received. */
  value: string;
  reason: CssDiagnosticReason;
  message: string;
};

/** One `property: value` pair of a `style` attribute, as written (only the property name is normalized). */
export type CssDeclaration = {
  /** Lowercase, except custom properties (`--x`), which are case-sensitive and kept as is. */
  property: string;
  /** Text of the value as written, without surrounding whitespace and without `!important`. */
  value: string;
  important: boolean;
};

export type DeclarationListResult = {
  /** In reading order: a later declaration of the same property wins. */
  declarations: CssDeclaration[];
  diagnostics: CssDiagnostic[];
};

/**
 * Reads the content of a `style` attribute into an ordered list of declarations.
 * Never throws: an unreadable chunk yields a `syntax-error` diagnostic and reading goes on with the next one.
 * Properties and values are not validated here.
 */
export function parseDeclarationList(text: string): DeclarationListResult {
  const result: DeclarationListResult = { declarations: [], diagnostics: [] };
  readDeclarationList(text, {
    declaration: (declaration) => result.declarations.push(declaration),
    diagnostic: (diagnostic) => result.diagnostics.push(diagnostic),
  });
  return result;
}

/** Where a declaration is written in the text `readDeclarationList` reads, as offsets into it. */
export type DeclarationLocation = {
  /** The declaration, from its property to the end of its value (or of `!important`). */
  start: number;
  end: number;
  /** Its value as `CssDeclaration.value` gives it, surrounding whitespace left out. */
  valueStart: number;
  valueEnd: number;
};

/** Receives what `readDeclarationList` reads, declarations and diagnostics mixed in reading order. */
export type DeclarationSink = {
  declaration(declaration: CssDeclaration, at: DeclarationLocation): void;
  diagnostic(diagnostic: CssDiagnostic): void;
};

/** `parseDeclarationList`, streaming its output in reading order. */
export function readDeclarationList(text: string, result: DeclarationSink): void {
  // An unclosed comment runs to the end of the input, and css-tree drops comments between declarations
  // without a trace: cut it off and report it, so nothing it swallows disappears silently.
  const comment = unclosedCommentStart(text);
  const readable = comment === null ? text : text.slice(0, comment);
  // css-tree ends the list early after some unreadable chunks (`& a;`): read on from there.
  const { source, endOf } = readings(readable);
  let isCut = false;
  for (
    let start = skipCssSpace(readable, 0);
    start < readable.length;
    start = skipCssSpace(readable, start)
  ) {
    const end = endOf(start);
    // css-tree skips a byte order mark at the start of what it is given: one after a cut is read.
    const lead = isCut && isByteOrderMark(readable, start) ? " " : "";
    const from = start - lead.length;
    const rest = lead + readable.slice(start, end);
    const ast = parseList(lead + source.slice(start, end));
    const list = ast.type === "DeclarationList" ? ast : null;
    for (const node of list?.children ?? []) {
      if (node.type === "Declaration") {
        const written = cssTrim(sourceOf(node, rest));
        const at = {
          start: from + (node.loc?.start.offset ?? 0),
          end: from + (node.loc?.end.offset ?? 0),
          valueStart: from + (node.value.loc?.start.offset ?? 0),
        };
        readDeclaration(
          node.property,
          sourceOf(node.value, rest),
          node.important,
          written,
          at,
          result,
        );
      } else {
        reportUnreadable(sourceOf(node, rest), result);
      }
    }
    const consumed = list?.loc?.end.offset ?? 0;
    if (consumed <= lead.length) {
      reportUnreadable(rest, result);
      break;
    }
    start = from + consumed;
    isCut = start === end;
  }
  if (comment !== null) {
    const swallowed = text.slice(comment);
    result.diagnostic(
      syntaxError("", swallowed, `Cannot read ${JSON.stringify(swallowed)}: unclosed comment.`),
    );
  }
}

/** How many chunks of a declaration list css-tree is given at once: more than a style often has. */
const CHUNKS_AT_ONCE = 16;

/**
 * How css-tree is given a declaration list, as it reads all it is given again after some chunks
 * (`& a;`), and for each error: from an offset of `source`, asked in order, to a few chunks further.
 * `source` is `text`, less what the blocks of rules hold in a long one: they are quoted, never read.
 */
function readings(text: string): { source: string; endOf: (start: number) => number } {
  let count = 0;
  for (const _ of text.matchAll(/[;}]/g)) if (++count > CHUNKS_AT_ONCE) break;
  if (count <= CHUNKS_AT_ONCE) return { source: text, endOf: () => text.length };
  // Skipped, as css-tree does: what follows it may start a rule.
  const first = skipCssSpace(text, 0);
  const { ends, rules } = chunksOf(text, isByteOrderMark(text, first) ? first + 1 : first);
  let source = "";
  for (const { open, end } of rules) {
    source += text.slice(source.length, open + 1);
    source += " ".repeat(Math.max(0, end - 1 - source.length));
  }
  source += text.slice(source.length);
  let next = 0;
  const endOf = (start: number) => {
    while (next < ends.length && (ends[next] as number) <= start) next++;
    return ends[next + CHUNKS_AT_ONCE - 1] ?? text.length;
  };
  return { source, endOf };
}

/** A block of a declaration list, from its `{` to after its `}`, or to the end when left open. */
type Block = { open: number; end: number };

/**
 * Where each chunk of a declaration list ends, as css-tree reads it: after its `;`, or after the
 * block of a rule (`& a { … }`) or an at-rule, given in `rules`. The first one is from `start`.
 */
function chunksOf(text: string, start: number): { ends: number[]; rules: Block[] } {
  const semicolons: number[] = [];
  const blocks: Block[] = [];
  /** Where an at-rule may start: a lone `@` is none. */
  const names = new Set<number>();
  const closers: number[] = [];
  tokenize(text, (type, open, end) => {
    if (closers.length === 0) {
      if (type === tokenTypes.Semicolon) semicolons.push(end);
      if (type === tokenTypes.AtKeyword) names.add(open);
      // Left open, it holds the rest.
      if (type === tokenTypes.LeftCurlyBracket) blocks.push({ open, end: text.length });
    }
    const closer = CLOSERS.get(type);
    if (closer !== undefined) closers.push(closer);
    else if (type === closers.at(-1)) {
      closers.pop();
      const block = blocks.at(-1);
      if (closers.length === 0 && type === tokenTypes.RightCurlyBracket && block) block.end = end;
    }
  });
  const ends: number[] = [];
  const rules: Block[] = [];
  let semicolon = 0;
  let block = 0;
  for (let at = skipCssBlank(text, start); at < text.length; at = skipCssBlank(text, at)) {
    while ((semicolons[semicolon] ?? Infinity) <= at) semicolon++;
    while ((blocks[block]?.open ?? Infinity) < at) block++;
    const line = semicolons[semicolon] ?? text.length;
    const next = blocks[block];
    // What comes before the block of a rule may hold a `;`, not what comes before an at-rule's.
    const holds = next !== undefined && (text[at] === "&" || (names.has(at) && next.open < line));
    if (holds) rules.push(next);
    at = holds ? next.end : line;
    ends.push(at);
  }
  return { ends, rules };
}

const CLOSERS: ReadonlyMap<number, number> = new Map([
  [tokenTypes.Function, tokenTypes.RightParenthesis],
  [tokenTypes.LeftParenthesis, tokenTypes.RightParenthesis],
  [tokenTypes.LeftSquareBracket, tokenTypes.RightSquareBracket],
  [tokenTypes.LeftCurlyBracket, tokenTypes.RightCurlyBracket],
]);

const HAS_OPENER = /[([{]/;
const HAS_CLOSER = /[)\]}]/;
const HAS_GROUP_OR_QUOTE = /[()[\]{}"']/;
const SIMPLE_IDENT = /^(?:--[a-zA-Z0-9_-]*|-?[a-zA-Z_][a-zA-Z0-9_-]*)$/;

/**
 * css-tree 3.2.1 reuses one token buffer across `parse` calls, and while matching brackets it reads the slot
 * at index `source.length`, which a new source does not write: a block opener left there by an earlier call
 * makes it loop forever. That slot is only read when a block opener is popped by a closer, so when `source`
 * contains both we parse as many semicolons first to leave the end-of-input token in that slot.
 */
function parseList(source: string): CssNode {
  primeTokenBuffer(source);
  return parse(source, {
    context: "declarationList",
    parseValue: false,
    // Quoted, never read: each error in one costs the whole of the text.
    parseAtrulePrelude: false,
    positions: true,
    // Errors are read from the `Raw` nodes left in the tree, which carry the offending text.
    onParseError: () => {},
  });
}

function primeTokenBuffer(source: string): void {
  if (HAS_OPENER.test(source) && HAS_CLOSER.test(source)) {
    parse(";".repeat(source.length), { context: "declarationList", parseValue: false });
  }
}

/**
 * Parses a declaration value (as `parseDeclarationList` gives it) into a css-tree `Value` node.
 * Returns null when css-tree cannot read it (it throws on some input even with `onParseError`), and
 * when a comment, string or bracket is left open: css-tree closes it silently, but stored as is, it
 * would swallow the next declaration once serialized (`color: rgb(0,0,0; width: 1px`).
 */
export function parseCssValue(value: string, positions = false): CssNode | null {
  if (unclosedCommentStart(value) !== null || findUnbalanced(value) !== null) return null;
  try {
    primeTokenBuffer(value);
    let failed = false;
    const ast = parse(value, {
      context: "value",
      positions,
      onParseError: () => {
        failed = true;
      },
    });
    return failed || ast.type !== "Value" ? null : ast;
  } catch {
    return null;
  }
}

function reportUnreadable(source: string, result: DeclarationSink): void {
  const chunk = cssTrim(source.replace(/;$/, ""));
  // A block in a style attribute is a rule (`&:hover { … }`, `@media … { … }`), which inline styles
  // cannot hold: say what to do instead.
  const why = chunk.includes("{")
    ? "a `style` attribute holds declarations only, no rule: no pseudo-class (`:hover`, " +
      "`:focus`…), no nested rule, no `@media`. Draw a state as its own artboard."
    : "expected `property: value`.";
  result.diagnostic(syntaxError("", chunk, `Cannot read ${JSON.stringify(chunk)}: ${why}`));
}

function readDeclaration(
  rawProperty: string,
  rawValue: string,
  important: boolean | string,
  written: string,
  at: { start: number; end: number; valueStart: number },
  result: DeclarationSink,
): void {
  const value = cssTrim(rawValue);
  const valueStart = at.valueStart + rawValue.length - rawValue.replace(/^[ \t\n\r\f]+/, "").length;
  const quoted = JSON.stringify(written);
  // css-tree also accepts old IE hacks such as `*color` or `//color` as property names.
  if (!isIdent(rawProperty)) {
    result.diagnostic(
      syntaxError(
        rawProperty,
        value,
        `Cannot read ${quoted}: \`${rawProperty}\` is not a property name.`,
      ),
    );
    return;
  }
  const property = rawProperty.startsWith("--") ? rawProperty : asciiLowercase(rawProperty);

  if (value === "") {
    result.diagnostic(syntaxError(property, value, `Cannot read ${quoted}: empty value.`));
    return;
  }
  const unbalanced = findUnbalanced(value);
  if (unbalanced !== null) {
    result.diagnostic(syntaxError(property, value, `Cannot read ${quoted}: ${unbalanced}.`));
    return;
  }
  // css-tree gives `true` for `!important` as written, and the flag's text for any other case or flag.
  if (important !== true && important !== false && asciiLowercase(important) !== "important") {
    result.diagnostic(
      syntaxError(property, value, `Cannot read ${quoted}: unknown flag \`!${important}\`.`),
    );
    return;
  }
  result.declaration(
    { property, value, important: important !== false },
    { start: at.start, end: at.end, valueStart, valueEnd: valueStart + value.length },
  );
}

/**
 * The CSS tokenizer closes any open string, function or bracket at the end of the input, so
 * `calc(1px` reads as a value. A `style` attribute written like that is a typo, not intent.
 */
function findUnbalanced(value: string): string | null {
  if (!HAS_GROUP_OR_QUOTE.test(value)) return null;
  const open: string[] = [];
  let problem: string | null = null;

  tokenize(value, (type, start, end) => {
    if (problem !== null) return;
    switch (type) {
      case tokenTypes.Function:
      case tokenTypes.LeftParenthesis:
        open.push("(");
        break;
      case tokenTypes.LeftSquareBracket:
        open.push("[");
        break;
      case tokenTypes.LeftCurlyBracket:
        open.push("{");
        break;
      case tokenTypes.RightParenthesis:
        if (open.pop() !== "(") problem = "unexpected `)`";
        break;
      case tokenTypes.RightSquareBracket:
        if (open.pop() !== "[") problem = "unexpected `]`";
        break;
      case tokenTypes.RightCurlyBracket:
        if (open.pop() !== "{") problem = "unexpected `}`";
        break;
      case tokenTypes.String: {
        const token = value.slice(start, end);
        if (token.length < 2 || !endsUnescaped(token, token.charAt(0))) problem = "unclosed string";
        break;
      }
      case tokenTypes.BadString:
        problem = "line break inside a string";
        break;
      case tokenTypes.Url:
        if (!endsUnescaped(value.slice(start, end), ")")) problem = "unclosed `url(`";
        break;
      case tokenTypes.BadUrl:
        problem = "malformed `url()`";
        break;
    }
  });

  const unclosed = open.at(-1);
  if (problem === null && unclosed !== undefined) problem = `unclosed \`${unclosed}\``;
  return problem;
}

/** Whether `token` ends with `closer` that is not escaped by an odd run of backslashes. */
function endsUnescaped(token: string, closer: string): boolean {
  if (!token.endsWith(closer)) return false;
  let backslashes = 0;
  for (let i = token.length - 2; i >= 0 && token[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 0;
}

/** Offset of a comment left open at the end of `text` (only the last token can be one), or null. */
function unclosedCommentStart(text: string): number | null {
  if (!text.includes("/*")) return null;
  let lastType = -1;
  let lastStart = 0;
  let lastEnd = 0;
  tokenize(text, (type, tokenStart, tokenEnd) => {
    lastType = type;
    lastStart = tokenStart;
    lastEnd = tokenEnd;
  });
  return lastType === tokenTypes.Comment &&
    (lastEnd - lastStart < 4 || !text.endsWith("*/", lastEnd))
    ? lastStart
    : null;
}

/** A property name must be a single CSS identifier (custom properties included). */
function isIdent(name: string): boolean {
  if (SIMPLE_IDENT.test(name)) return true;
  let tokens = 0;
  let ident = false;
  tokenize(name, (type, start, end) => {
    tokens++;
    ident = type === tokenTypes.Ident && start === 0 && end === name.length;
  });
  return tokens === 1 && ident;
}

function skipCssSpace(text: string, index: number): number {
  let i = index;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c) break;
    i++;
  }
  return i;
}

/** As css-tree sees one, in either byte order. */
const isByteOrderMark = (text: string, index: number) =>
  text[index] === "\uFEFF" || text[index] === "\uFFFE";

/** The first offset from `index` that is neither whitespace nor in a comment. */
function skipCssBlank(text: string, index: number): number {
  let i = skipCssSpace(text, index);
  while (text.startsWith("/*", i)) {
    const end = text.indexOf("*/", i + 2);
    i = end === -1 ? text.length : skipCssSpace(text, end + 2);
  }
  return i;
}

/** CSS whitespace only: `trim` would also strip characters such as U+00A0, which CSS reads as text. */
export function cssTrim(text: string): string {
  return trimOf(text, CSS_WHITESPACE);
}

function sourceOf(node: CssNode, text: string): string {
  if (node.type === "Raw") return node.value;
  return node.loc === undefined || node.loc === null
    ? ""
    : text.slice(node.loc.start.offset, node.loc.end.offset);
}

/** CSS keywords are case-insensitive in ASCII only (`toLowerCase` would also fold other scripts). */
export function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/**
 * `value` without the `!important` it ends with (any ASCII case, whitespace and comments around the
 * `!`), or `undefined` when it has none: an escaped `\\!` is part of an identifier, not the flag. A
 * value given on its own, as `setStyles` takes it, holds the flag as text: `parseDeclarationList`
 * reads it into a flag instead (#129). Read backwards, once: linear in the value.
 */
export function withoutImportant(value: string): string | undefined {
  const word = "important";
  const end = skipBackward(value, value.length);
  if (end < word.length || asciiLowercase(value.slice(end - word.length, end)) !== word) {
    return undefined;
  }
  const bang = skipBackward(value, end - word.length) - 1;
  if (bang < 0 || value[bang] !== "!") return undefined;
  let slashes = 0;
  while (bang - slashes - 1 >= 0 && value[bang - slashes - 1] === "\\") slashes++;
  if (slashes % 2 === 1) return undefined;
  let kept = bang;
  while (kept > 0 && CSS_WHITESPACE.has(value[kept - 1] as string)) kept--;
  return value.slice(0, kept);
}

const CSS_WHITESPACE: ReadonlySet<string> = new Set([" ", "\t", "\n", "\r", "\f"]);

/** Where `value` ends once the whitespace and the comments before `end` are left out. */
function skipBackward(value: string, end: number): number {
  let at = end;
  for (;;) {
    while (at > 0 && CSS_WHITESPACE.has(value[at - 1] as string)) at--;
    if (at < 4 || value[at - 1] !== "/" || value[at - 2] !== "*") return at;
    const open = value.lastIndexOf("/*", at - 3);
    if (open === -1) return at;
    at = open;
  }
}

function syntaxError(property: string, value: string, message: string): CssDiagnostic {
  return { property, value, reason: "syntax-error", message };
}

/** Tokens that end a component value, and tokens that start one. */
const VALUE_END: ReadonlySet<number> = new Set([
  tokenTypes.Number,
  tokenTypes.Percentage,
  tokenTypes.Dimension,
  tokenTypes.Ident,
  tokenTypes.Hash,
  tokenTypes.String,
  tokenTypes.Url,
  tokenTypes.RightParenthesis,
]);
const VALUE_START: ReadonlySet<number> = new Set([
  tokenTypes.Number,
  tokenTypes.Percentage,
  tokenTypes.Dimension,
  tokenTypes.Ident,
  tokenTypes.Hash,
  tokenTypes.String,
  tokenTypes.Url,
  tokenTypes.Function,
]);

/**
 * A value as text: css-tree's output, with one space between two component values written side by
 * side. css-tree only keeps the spaces the tokenizer needs, so `oklch(70% 0.1 200)` would come out
 * as `oklch(70%0.1 200)`: valid, but hard to read. A space there never changes a value's meaning.
 */
export function generateValue(ast: CssNode): string {
  return generate(ast, {
    decorator: (handlers) => {
      const safe = handlers.tokenBefore.bind(handlers);
      let last = -1;
      handlers.tokenBefore = (previous, type, value) => {
        const code = safe(previous, type, value);
        const space = VALUE_END.has(last) && VALUE_START.has(type);
        last = type;
        // The low bit asks the generator for a space before this token.
        return space ? code | 1 : code;
      };
      return handlers;
    },
  });
}

/** Splits on `separator` outside parentheses, each part trimmed. */
export function splitTop(text: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x28) depth++;
    else if (code === 0x29) depth--;
    else if (depth === 0 && separator.test(text[i] as string)) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}
