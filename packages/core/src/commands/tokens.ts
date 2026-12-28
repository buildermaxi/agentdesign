import { tokenReferences, validateStyle } from "../css-styles.ts";
import type { Document, Node, NodeId } from "../document.ts";
import type { Patch, PathSegment } from "../patch.ts";
import {
  type AliasReference,
  aliasDependents,
  aliasesOf,
  checkAlias,
  firstMode,
  isModeName,
  isTokenType,
  MODE_NAME_RULE,
  renameTokenReferences,
  resolveToken,
  type Token,
  TOKEN_NAME_PATTERN,
  TOKEN_TYPES,
  type TokenName,
  type Tokens,
  type TokenType,
  validateTokenValue,
} from "../tokens.ts";
import { atEntry, readEntries } from "./batch.ts";
import {
  type Command,
  type ComputeOutcome,
  type InputResult,
  invalid,
  readObject,
} from "./contract.ts";

export type SetTokenInput = {
  name: TokenName;
  type: TokenType;
  /** Canonical: a literal, or `var(--other)` for an alias. */
  value: string;
  /** The token `value` points to, when it is an alias. */
  alias?: TokenName;
  mode?: string;
};
export type SetTokenOutput = Record<string, never>;

/**
 * Creates token `name` with `value` in every mode, or sets the value of an existing one in `mode`
 * (the first mode when `mode` is absent), in canonical form. The value may be an alias,
 * `var(--other)`, of a token of the same type, as long as no loop of aliases results. Rejected if
 * the token exists with another type, if `mode` does not exist, or if a style that uses the token
 * (directly or through aliases) would no longer be valid in some mode: every stored style stays
 * valid.
 */
export const setToken: Command<SetTokenInput, SetTokenOutput> = {
  parseInput: readToken,
  compute: (doc, input) => computeTokens(doc, [input], (_, message) => message),
};

export type SetTokensInput = { tokens: SetTokenInput[] };
export type SetTokensOutput = Record<string, never>;

/**
 * Does what `setToken` does for each of `tokens`, in one command (#175): a whole palette, with its
 * modes. All or nothing, the refusal naming the first bad entry. The entries are judged together,
 * as they leave the document, so a token may point to one further down the list. Entries of one
 * token add up in order: one creates it in every mode, the next sets its value in `dark`.
 */
export const setTokens: Command<SetTokensInput, SetTokensOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["tokens"], []);
    if (!fields.ok) return fields;
    const tokens = readEntries(fields.value.tokens, "tokens", readToken);
    return tokens.ok ? { ok: true, value: { tokens: tokens.value } } : tokens;
  },
  compute: (doc, { tokens }) =>
    computeTokens(doc, tokens, (index, message) => atEntry("tokens", index, message)),
};

function readToken(input: unknown): InputResult<SetTokenInput> {
  const fields = readObject(input, ["name", "type", "value"], ["mode"]);
  if (!fields.ok) return fields;
  const { name, type, value, mode } = fields.value;
  const checkedName = readTokenName(name);
  if (!checkedName.ok) return checkedName;
  if (!isTokenType(type)) return invalid(`\`type\` must be one of: ${TOKEN_TYPES.join(", ")}.`);
  if (typeof value !== "string") return invalid("`value` must be a string.");
  if (mode !== undefined && !isModeName(mode)) {
    return invalid(`\`mode\` must be a mode name: ${MODE_NAME_RULE}.`);
  }
  const checked = validateTokenValue(type, value);
  if (!checked.ok) return invalid(`\`${value}\`: ${checked.message}`);
  const parsed: SetTokenInput = { name: checkedName.value, type, value: checked.value };
  if (checked.alias !== undefined) parsed.alias = checked.alias;
  if (mode !== undefined) parsed.mode = mode;
  return { ok: true, value: parsed };
}

/** The patches that write `entries`, or why not: `at` says which entry a message is about. */
function computeTokens(
  doc: Document,
  entries: readonly SetTokenInput[],
  at: (index: number, message: string) => string,
): ComputeOutcome<Record<string, never>> {
  const { modes } = doc.tokens;
  // The tokens once every entry is written: what each is judged with.
  const future: Tokens = { modes, items: { ...doc.tokens.items } };
  const writes: TokenWrite[] = [];
  for (const [i, { name, type, value, mode }] of entries.entries()) {
    const token = findToken(future, name);
    if (token !== undefined && token.type !== type) {
      const pointing = aliasesOf(doc.tokens, name);
      const also = pointing.length === 0 ? "" : ` Tokens point to it: ${listAliases(pointing)}.`;
      return invalid(
        at(i, `\`${name}\` is a ${token.type} token: its type cannot change to ${type}.${also}`),
      );
    }
    if (mode !== undefined && !modes.includes(mode)) {
      return invalid(
        at(i, `There is no mode \`${mode}\`: the modes are ${listModes(doc.tokens)}.`),
      );
    }
    // A new token gets the value in every mode; an existing one in the mode asked, or the first.
    const written = token === undefined ? modes : [mode ?? firstMode(doc.tokens)];
    const values = { ...token?.values };
    for (const each of written) values[each] = value;
    future.items[name] = { type, values };
    writes.push({ name, value, modes: written });
  }
  keepLastWrites(writes);

  const patches: Patch[] = [];
  const affected = new Set<TokenName>();
  for (const name of new Set(entries.map((entry) => entry.name))) {
    const before = findToken(doc.tokens, name);
    const after = future.items[name] as Token;
    const changed = modes.filter((mode) => before?.values[mode] !== after.values[mode]);
    if (changed.length === 0) continue;
    affected.add(name);
    for (const dependent of aliasDependents(future, name)) affected.add(dependent);
    if (before === undefined) {
      patches.push({ op: "add", path: ["tokens", "items", name], value: after });
      continue;
    }
    for (const mode of changed) {
      const path = ["tokens", "items", name, "values", mode];
      patches.push({ op: "update", path, value: after.values[mode] as string });
    }
  }
  if (patches.length === 0) return { ok: true, patches, output: {} };

  // Every alias by itself first: one that cannot be also fails the entries that lead to it.
  for (const [i, { name, type, alias }] of entries.entries()) {
    if (alias === undefined || (writes[i] as TokenWrite).modes.length === 0) continue;
    const check = checkAlias(future, name, type, alias);
    if (!check.ok) return invalid(at(i, check.message));
  }
  for (const [i, { name, modes: written }] of writes.entries()) {
    for (const mode of written) {
      const resolved = resolveToken(future, name, mode);
      // Of a loop, an entry in it is to blame, not one that leads into it: there is always one, as
      // the document had no loop.
      if (!resolved.ok && (resolved.loopsTo ?? name) === name) {
        return invalid(at(i, resolved.message));
      }
    }
  }
  const broken = references(doc, affected).filter(
    (reference) => !validateStyle(reference.property, styleOf(doc, reference), future).ok,
  );
  if (broken.length > 0) {
    const { index, uses } = breakingWrite(doc, future, writes, broken);
    const { name, value, modes: written } = writes[index] as TokenWrite;
    const where = written.length === 1 && modes.length > 1 ? ` in mode \`${written[0]}\`` : "";
    return invalid(
      at(
        index,
        `\`${name}: ${value}\`${where} is not valid for the styles that use it: ${listReferences(uses)}.`,
      ),
    );
  }
  return { ok: true, patches, output: {} };
}

/** What an entry of `setTokens` writes: `value`, in `modes`. */
type TokenWrite = { name: TokenName; value: string; modes: readonly string[] };

/**
 * Takes from each of `writes` the modes a later one writes over: what is left is what it does, so
 * what it is judged on. One written over in full has no mode left.
 */
function keepLastWrites(writes: TokenWrite[]): void {
  const written = new Map<TokenName, Set<string>>();
  for (const write of writes.toReversed()) {
    const later = written.get(write.name) ?? new Set();
    write.modes = write.modes.filter((mode) => !later.has(mode));
    for (const mode of write.modes) later.add(mode);
    written.set(write.name, later);
  }
}

/**
 * The first of `writes` that breaks one of `broken`, styles not valid with the tokens `future`, and
 * those it breaks: the ones valid again once its modes hold what `doc` has. With none of them alone
 * to blame (two wrong parts of one value), the first write that reaches a broken style.
 */
function breakingWrite(
  doc: Document,
  future: Tokens,
  writes: readonly TokenWrite[],
  broken: Reference[],
): { index: number; uses: Reference[] } {
  if (writes.length === 1) return { index: 0, uses: broken };
  let reaching: { index: number; uses: Reference[] } | undefined;
  for (const [index, { name, modes }] of writes.entries()) {
    if (modes.length === 0) continue;
    const token = future.items[name] as Token;
    const names = aliasDependents(future, name).add(name);
    const uses = broken.filter((reference) =>
      tokenReferences(styleOf(doc, reference)).some((each) => names.has(each)),
    );
    if (uses.length === 0) continue;
    reaching ??= { index, uses };
    const before = findToken(doc.tokens, name);
    if (before === undefined) continue;
    const values = { ...token.values };
    for (const mode of modes) values[mode] = before.values[mode] as string;
    const without = { ...future, items: { ...future.items, [name]: { ...token, values } } };
    const fixed = uses.filter(
      (reference) => validateStyle(reference.property, styleOf(doc, reference), without).ok,
    );
    if (fixed.length > 0) return { index, uses: fixed };
  }
  return reaching ?? { index: 0, uses: broken };
}

export type DeleteTokenInput = { name: TokenName };
export type DeleteTokenOutput = Record<string, never>;

/**
 * Deletes token `name`, in every mode. Rejected while a style refers to it or another token points
 * to it: every stored style and alias stays valid.
 */
export const deleteToken: Command<DeleteTokenInput, DeleteTokenOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["name"], []);
    if (!fields.ok) return fields;
    const name = readTokenName(fields.value.name);
    if (!name.ok) return name;
    return { ok: true, value: { name: name.value } };
  },
  compute(doc, { name }) {
    if (findToken(doc.tokens, name) === undefined) return invalid(`There is no token \`${name}\`.`);
    const used = references(doc, new Set([name]));
    const pointing = aliasesOf(doc.tokens, name);
    if (used.length > 0 || pointing.length > 0) {
      const parts: string[] = [];
      if (used.length > 0) parts.push(listReferences(used));
      if (pointing.length > 0) parts.push(`the tokens ${listAliases(pointing)}`);
      return invalid(`\`${name}\` is still used by: ${parts.join("; ")}.`);
    }
    return { ok: true, patches: [{ op: "remove", path: ["tokens", "items", name] }], output: {} };
  },
};

export type RenameTokenInput = { name: TokenName; newName: TokenName };
export type RenameTokenOutput = Record<string, never>;

/**
 * Renames token `name` to `newName` and rewrites every style that refers to it and every token
 * that points to it, in one command (so one history entry): the token keeps its type and values. Rejected when there is no token `name`
 * or a token `newName` already exists. The same name changes nothing.
 */
export const renameToken: Command<RenameTokenInput, RenameTokenOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["name", "newName"], []);
    if (!fields.ok) return fields;
    const name = readTokenName(fields.value.name);
    if (!name.ok) return name;
    const newName = readTokenName(fields.value.newName, "newName");
    if (!newName.ok) return newName;
    return { ok: true, value: { name: name.value, newName: newName.value } };
  },
  compute(doc, { name, newName }) {
    const token = findToken(doc.tokens, name);
    if (token === undefined) return invalid(`There is no token \`${name}\`.`);
    if (newName === name) return { ok: true, patches: [], output: {} };
    if (findToken(doc.tokens, newName) !== undefined) {
      return invalid(`A token \`${newName}\` already exists: pick another name.`);
    }
    const patches: Patch[] = [
      {
        op: "add",
        path: ["tokens", "items", newName],
        value: { type: token.type, values: { ...token.values } },
      },
    ];
    // Every alias of the old name points to the new one, in each mode.
    for (const { token: other, mode } of aliasesOf(doc.tokens, name)) {
      patches.push({
        op: "update",
        path: ["tokens", "items", other, "values", mode],
        value: `var(${newName})`,
      });
    }
    for (const reference of references(doc, new Set([name]))) {
      patches.push({
        op: "update",
        path: referencePath(reference),
        value: renameTokenReferences(styleOf(doc, reference), name, newName),
      });
    }
    patches.push({ op: "remove", path: ["tokens", "items", name] });
    return { ok: true, patches, output: {} };
  },
};

/** A style that names a token: a node's own, or one of a Text node's range `range`. */
type Reference = { nodeId: NodeId; property: string; range?: number };

function referencePath({ nodeId, property, range }: Reference): PathSegment[] {
  return range === undefined
    ? ["nodes", nodeId, "styles", property]
    : ["nodes", nodeId, "ranges", range, "styles", property];
}

export function readTokenName(
  value: unknown,
  field = "name",
): { ok: true; value: TokenName } | { ok: false; message: string } {
  if (typeof value !== "string" || !TOKEN_NAME_PATTERN.test(value)) {
    return invalid(
      `\`${field}\` must be a token name: \`--\` then letters, digits, \`_\` or \`-\`.`,
    );
  }
  return { ok: true, value };
}

export function findToken(tokens: Tokens, name: TokenName): Token | undefined {
  return Object.hasOwn(tokens.items, name) ? tokens.items[name] : undefined;
}

/** Every style whose value names one of `names`, anywhere in it, in the order of `nodes`. */
function references(doc: Document, names: ReadonlySet<TokenName>): Reference[] {
  const found: Reference[] = [];
  const namesOne = (value: string) => tokenReferences(value).some((name) => names.has(name));
  for (const [nodeId, node] of Object.entries(doc.nodes)) {
    for (const [property, value] of Object.entries(node.styles)) {
      if (namesOne(value)) found.push({ nodeId, property });
    }
    if (node.type !== "Text" || node.ranges === undefined) continue;
    for (const [range, { styles }] of node.ranges.entries()) {
      for (const [property, value] of Object.entries(styles)) {
        if (namesOne(value)) found.push({ nodeId, property, range });
      }
    }
  }
  return found;
}

/** Each token once, with the modes where it points: `--b` (modes `light`, `dark`). */
function listAliases(list: readonly AliasReference[]): string {
  const byToken = new Map<TokenName, string[]>();
  for (const { token, mode } of list) byToken.set(token, [...(byToken.get(token) ?? []), mode]);
  return Array.from(byToken, ([token, modes]) => {
    const where = modes.map((mode) => `\`${mode}\``).join(", ");
    return `\`${token}\` (${modes.length === 1 ? "mode" : "modes"} ${where})`;
  }).join(", ");
}

export function listModes(tokens: Readonly<Tokens>): string {
  return tokens.modes.map((mode) => `\`${mode}\``).join(", ");
}

function styleOf(doc: Document, { nodeId, property, range }: Reference): string {
  const node = doc.nodes[nodeId] as Node;
  if (range === undefined || node.type !== "Text") return node.styles[property] as string;
  return node.ranges?.[range]?.styles[property] as string;
}

function listReferences(list: readonly Reference[]): string {
  return list
    .map(({ nodeId, property, range }) =>
      range === undefined
        ? `(\`${nodeId}\`, \`${property}\`)`
        : `(\`${nodeId}\`, \`${property}\` of range ${range})`,
    )
    .join(", ");
}
