import { boundedCache } from "./bounded-cache.ts";
import { asciiLowercase, generateValue, parseCssValue, withoutImportant } from "./css-parse.ts";
import { type CssNode, walk } from "./css-tree.js";
import { validateDeclaration } from "./css-values.ts";
import { FORBIDDEN_SEGMENTS } from "./patch.ts";

/** The token types: those of milestone 1, then `gradient` with the second wave of the subset (#56). */
export const TOKEN_TYPES = [
  "color",
  "dimension",
  "number",
  "fontFamily",
  "fontWeight",
  "shadow",
  "gradient",
] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];
const TOKEN_TYPE_SET: ReadonlySet<string> = new Set(TOKEN_TYPES);

/** A custom property name, e.g. `--color-primary`. */
export type TokenName = string;
export const TOKEN_NAME_PATTERN = /^--[A-Za-z0-9_-]+$/;

/**
 * A token's value in each mode, keyed by mode name: every mode of the document, no other key. A
 * value is a literal of the token's type in canonical form, or an alias: exactly `var(--other)`,
 * another token of the same type.
 */
export type Token = { type: TokenType; values: Record<string, string> };
/** `modes` is the ordered list of mode names, never empty; the first one is the default. */
export type Tokens = { modes: string[]; items: Record<TokenName, Token> };

/** The mode of a new document, and the only mode of every file written before modes. */
export const DEFAULT_MODE = "default";
/** The longest mode name. */
export const MAX_MODE_NAME_LENGTH = 64;

/** The first mode: what a call without a mode reads, and what a render shows by default. */
export function firstMode(tokens: Readonly<Tokens>): string {
  return tokens.modes[0] ?? DEFAULT_MODE;
}

/**
 * `tokens` as they read in `mode`: the same items, with `mode` first among the modes, so that every
 * reader of the first mode reads `mode`. `tokens` itself when `mode` is already first or unknown.
 */
export function tokensInMode(tokens: Readonly<Tokens>, mode: string): Tokens {
  const { modes } = tokens;
  if (modes[0] === mode || !modes.includes(mode)) return tokens as Tokens;
  return { modes: [mode, ...modes.filter((each) => each !== mode)], items: tokens.items };
}

/**
 * A mode name: 1 to `MAX_MODE_NAME_LENGTH` characters, no control character, no space at either
 * end, and none of the keys a patch path never goes through (`__proto__`, `constructor`,
 * `prototype`), since it is a key of every token's `values`.
 */
export function isModeName(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.length > MAX_MODE_NAME_LENGTH) {
    return false;
  }
  if (value.trim() !== value || FORBIDDEN_SEGMENTS.has(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

export const MODE_NAME_RULE =
  `1 to ${MAX_MODE_NAME_LENGTH} characters, no control character, no space at either end, and ` +
  "not `__proto__`, `constructor` or `prototype`";

export function isTokenType(value: unknown): value is TokenType {
  return typeof value === "string" && TOKEN_TYPE_SET.has(value);
}

export type TokenValueResult =
  /**
   * `value` is the literal in canonical form, as `validateDeclaration` writes values, or the alias
   * `var(--other)`, with `alias` the token it names. Whether that token exists and fits is the
   * document's question (`checkAlias`).
   */
  | { ok: true; value: string; alias?: TokenName }
  | { ok: false; reason: "invalid-token-value"; message: string };

/** The MVP longhand whose grammar a token type borrows. */
const PROPERTY_OF_TYPE: Readonly<Partial<Record<TokenType, string>>> = {
  color: "color",
  fontFamily: "font-family",
  fontWeight: "font-weight",
  shadow: "box-shadow",
  gradient: "background-image",
};
/** A gradient token holds one gradient: not an image, not a list of layers, not `none`. */
const GRADIENT = /^(?:linear|radial|conic)-gradient\(/;

/**
 * Checks a token's value against its type, and returns it in canonical form: a literal, or an alias
 * written as the whole value (`var(--other)`, no fallback). Never throws.
 */
export function validateTokenValue(type: TokenType, value: string): TokenValueResult {
  if (withoutImportant(value) !== undefined) {
    return {
      ok: false,
      reason: "invalid-token-value",
      message: `\`${value}\`: remove \`!important\`, a token's value takes no flag.`,
    };
  }
  if (/var\(/i.test(value)) {
    const alias = tokenReference(value);
    if (alias !== undefined) return { ok: true, value: `var(${alias})`, alias };
    return {
      ok: false,
      reason: "invalid-token-value",
      message:
        "An alias must be the whole value, naming one token with no fallback: `var(--other)`.",
    };
  }
  const property = PROPERTY_OF_TYPE[type];
  if (property !== undefined) {
    const declaration = validateDeclaration(property, value);
    if (declaration.ok && (type !== "gradient" || isOneGradient(declaration.value))) {
      return { ok: true, value: declaration.value };
    }
  } else {
    const node = singleNode(value, type === "number" ? isNumber : isDimension);
    if (node !== null) {
      if (node.type === "Dimension") node.unit = asciiLowercase(node.unit);
      return { ok: true, value: generateValue(node) };
    }
  }
  return { ok: false, reason: "invalid-token-value", message: `Not a valid ${type} value.` };
}

/** A canonical `background-image` value made of a single gradient. */
function isOneGradient(canonical: string): boolean {
  const ast = parseCssValue(canonical);
  return (
    ast?.type === "Value" &&
    ast.children.size === 1 &&
    ast.children.first?.type === "Function" &&
    GRADIENT.test(canonical)
  );
}

type NodeTest = (node: { type: string; value?: unknown; unit?: unknown }) => boolean;

const isNumber: NodeTest = (node) => node.type === "Number";
const LENGTH_UNITS: ReadonlySet<string> = new Set(["px", "em", "rem"]);
/** A length in `px`, `em` or `rem`, a percentage or a unitless `0`. */
const isDimension: NodeTest = (node) =>
  (node.type === "Dimension" &&
    typeof node.unit === "string" &&
    LENGTH_UNITS.has(asciiLowercase(node.unit))) ||
  node.type === "Percentage" ||
  (node.type === "Number" && Number(node.value) === 0);

/** The only node of `value`, if it passes `test`. */
function singleNode(value: string, test: NodeTest): CssNode | null {
  const ast = parseCssValue(value);
  if (ast === null || ast.type !== "Value" || ast.children.size !== 1) return null;
  const node = ast.children.first;
  return node !== null && test(node) ? node : null;
}

export type ResolveTokenResult =
  | { ok: true; value: string }
  | {
      ok: false;
      /**
       * `unknown-token`: the token, or a token an alias points to, does not exist (or has no value
       * in the mode). `unknown-mode`: the document has no such mode. `alias-cycle`: following the
       * aliases comes back to a token already passed.
       */
      reason: "unknown-token" | "unknown-mode" | "alias-cycle";
      message: string;
      /** Of an `alias-cycle`: the first token of the loop met, the one asked when it is in it. */
      loopsTo?: TokenName;
    };

/**
 * The literal value of token `name` in `mode` (the first mode by default), following its aliases
 * in that mode. Never throws, whatever the tokens hold.
 */
export function resolveToken(
  tokens: Readonly<Tokens>,
  name: string,
  mode: string = firstMode(tokens),
): ResolveTokenResult {
  if (!tokens.modes.includes(mode)) {
    return { ok: false, reason: "unknown-mode", message: `There is no mode \`${mode}\`.` };
  }
  const passed = new Set<string>();
  let last = name;
  let current = name;
  for (;;) {
    const token = Object.hasOwn(tokens.items, current) ? tokens.items[current] : undefined;
    const value =
      token !== undefined && Object.hasOwn(token.values, mode) ? token.values[mode] : undefined;
    if (value === undefined) {
      const message =
        passed.size === 0
          ? `There is no token \`${name}\`.`
          : `\`${last}\` points to \`${current}\`, which does not exist.`;
      return { ok: false, reason: "unknown-token", message };
    }
    passed.add(current);
    last = current;
    const alias = tokenReference(value);
    if (alias === undefined) return { ok: true, value };
    if (passed.has(alias)) {
      return {
        ok: false,
        reason: "alias-cycle",
        loopsTo: alias,
        message: `In mode \`${mode}\`, aliases go round in a loop: ${[...passed, alias].map((n) => `\`${n}\``).join(" → ")}.`,
      };
    }
    current = alias;
  }
}

/**
 * The tokens whose value, in some mode, leads to `name` through aliases (directly or through other
 * aliases), `name` excluded. Their resolved values change when `name`'s does.
 */
export function aliasDependents(tokens: Readonly<Tokens>, name: TokenName): Set<TokenName> {
  const pointing = new Map<TokenName, TokenName[]>();
  for (const [other, token] of Object.entries(tokens.items)) {
    for (const value of Object.values(token.values)) {
      const alias = tokenReference(value);
      if (alias === undefined) continue;
      const list = pointing.get(alias) ?? [];
      // A token that points there in several modes is once in it: they follow each other.
      if (list.at(-1) !== other) list.push(other);
      pointing.set(alias, list);
    }
  }
  const found = new Set<TokenName>();
  const queue = [name];
  while (queue.length > 0) {
    for (const other of pointing.get(queue.pop() as TokenName) ?? []) {
      if (other === name || found.has(other)) continue;
      found.add(other);
      queue.push(other);
    }
  }
  return found;
}

/** A token value that points to another token: the token holding it and the mode. */
export type AliasReference = { token: TokenName; mode: string };

/** Every token value that is an alias of `name`, in the order of `items` then of `modes`. */
export function aliasesOf(tokens: Readonly<Tokens>, name: TokenName): AliasReference[] {
  const found: AliasReference[] = [];
  for (const [other, token] of Object.entries(tokens.items)) {
    for (const mode of tokens.modes) {
      const value = Object.hasOwn(token.values, mode) ? token.values[mode] : undefined;
      if (value !== undefined && tokenReference(value) === name) found.push({ token: other, mode });
    }
  }
  return found;
}

export type AliasCheck =
  | { ok: true }
  | { ok: false; reason: "unknown-token" | "token-mismatch"; message: string };

/**
 * Whether token `name`, of `type`, may point to `alias`: a token that exists, is not `name` itself
 * and has the same type. Cycles through other tokens are `resolveToken`'s to find.
 */
export function checkAlias(
  tokens: Readonly<Tokens>,
  name: TokenName,
  type: TokenType,
  alias: TokenName,
): AliasCheck {
  if (alias === name) {
    return {
      ok: false,
      reason: "token-mismatch",
      message: `\`${name}\` cannot point to itself.`,
    };
  }
  const target = Object.hasOwn(tokens.items, alias) ? tokens.items[alias] : undefined;
  if (target === undefined) {
    return {
      ok: false,
      reason: "unknown-token",
      message: `\`${name}\` points to \`${alias}\`, which does not exist.`,
    };
  }
  if (target.type !== type) {
    return {
      ok: false,
      reason: "token-mismatch",
      message: `\`${name}\` is a ${type} token: it cannot point to \`${alias}\`, a ${target.type} token.`,
    };
  }
  return { ok: true };
}

/** One `var()` of a value: the token it names, and where the call and the name are written. */
export type VarUse = {
  readonly name: TokenName;
  readonly start: number;
  readonly end: number;
  readonly nameStart: number;
  readonly nameEnd: number;
};

/** Every `var()` of a value, as `readVarUses` finds them. */
export type VarUses = {
  /** The well-formed ones (`var(--name)`), in reading order. */
  readonly uses: readonly VarUse[];
  /** Why another one is not well-formed: it has a fallback, or names no custom property. */
  readonly problem: "fallback" | "invalid" | null;
  /** The value is one `var()` and nothing else. */
  readonly whole: boolean;
};

const NO_VAR: VarUses = { uses: [], problem: null, whole: false };

/**
 * Every `var()` `value` calls, wherever it is written in it (#160). A value that cannot be read
 * has none. Never throws.
 */
export function readVarUses(value: string): VarUses {
  // Most values hold no `var(`: skip the parse, and the cache.
  return /var\(/i.test(value) ? varUses.get(value, () => findVarUses(value)) : NO_VAR;
}

/** `readVarUses`'s answers: parsing a value again for each style is a large part of a read (#66). */
const varUses = boundedCache<VarUses>(20_000, 600);

function findVarUses(value: string): VarUses {
  const ast = parseCssValue(value, true);
  if (ast === null || ast.type !== "Value") return NO_VAR;
  const uses: VarUse[] = [];
  let problem: VarUses["problem"] = null;
  walk(ast, (node) => {
    if (!isVarCall(node)) return;
    const [name, after] = node.type === "Function" ? node.children.toArray() : [];
    if (name?.type !== "Identifier" || !name.name.startsWith("--")) problem ??= "invalid";
    else if (after !== undefined) {
      problem ??= after.type === "Operator" && after.value === "," ? "fallback" : "invalid";
    } else if (node.loc && name.loc) {
      uses.push({
        name: name.name,
        start: node.loc.start.offset,
        end: node.loc.end.offset,
        nameStart: name.loc.start.offset,
        nameEnd: name.loc.end.offset,
      });
    }
  });
  if (uses.length === 0 && problem === null) return NO_VAR;
  const only = ast.children.size === 1 ? ast.children.first : null;
  return { uses, problem, whole: only !== null && isVarCall(only) };
}

function isVarCall(node: CssNode): boolean {
  return node.type === "Function" && asciiLowercase(node.name) === "var";
}

/**
 * The token a value refers to: its name when `value` is exactly `var(--name)` (in any case or
 * spacing CSS reads), `undefined` for any other value. Never throws. What a value that may hold a
 * `var()` anywhere refers to is `tokenReferences`.
 */
export function tokenReference(value: string): TokenName | undefined {
  const { uses, problem, whole } = readVarUses(value);
  return whole && problem === null ? uses[0]?.name : undefined;
}

/** Every token `value` names in a `var()`, anywhere in it, each once, in reading order. */
export function tokenReferences(value: string): TokenName[] {
  return [...new Set(readVarUses(value).uses.map(({ name }) => name))];
}

/** `value` with each `var()` that names `name` naming `newName` instead, the rest as written. */
export function renameTokenReferences(value: string, name: TokenName, newName: TokenName): string {
  let out = "";
  let from = 0;
  for (const use of readVarUses(value).uses) {
    if (use.name !== name) continue;
    out += value.slice(from, use.nameStart) + newName;
    from = use.nameEnd;
  }
  return out + value.slice(from);
}

/**
 * What separates a text written in a `var()`'s place from its neighbors. CSS substitutes tokens,
 * not text: an empty comment keeps two of them apart without adding the space that would change
 * what is read (`var(--x)px` is `8 px`, and `calc(1px +var(--s))` stays invalid).
 */
export const TOKEN_SEPARATOR = "/**/";

/** `value` with each of `uses` (in reading order) written as `textOf` says. */
export function replaceVarUses(
  value: string,
  uses: readonly VarUse[],
  textOf: (use: VarUse, index: number) => string,
): string {
  let out = "";
  let from = 0;
  uses.forEach((use, index) => {
    const text = textOf(use, index);
    out += `${value.slice(from, use.start)}${TOKEN_SEPARATOR}${text}${TOKEN_SEPARATOR}`;
    from = use.end;
  });
  return out + value.slice(from);
}
