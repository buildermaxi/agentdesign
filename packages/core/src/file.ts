import { ARTBOARD_GAP_PX, MAX_COORDINATE, placementWidth } from "./artboards.ts";
import { canonicalJson } from "./canonical-json.ts";
import type { Document } from "./document.ts";
import type { JsonObject, JsonValue } from "./patch.ts";
import { readSchemaVersion, SCHEMA_VERSION } from "./schema.ts";
import { tokenReference } from "./css-styles.ts";
import { hasLoneSign } from "./css-values.ts";
import { rewriteSvgValues } from "./svg.ts";
import { DEFAULT_MODE, resolveToken, type Tokens } from "./tokens.ts";
import { dropDefaultNames } from "./default-names.ts";
import { type DocumentError, validateDocument } from "./validate-document.ts";

/** The text of a `.opendesign` file: the document as canonical JSON. */
export function serializeDocument(doc: Document): string {
  return canonicalJson(doc);
}

/**
 * A pure JSON → JSON function that takes a file from schema `n` to schema `n + 1`. It may assume the
 * file is at schema `n`, and does not need to update `schema`: the runner does. `from` is the schema
 * the file was saved at, which tells what the builds that wrote it could have stored.
 */
export type Migration = (file: JsonObject, from: number) => JsonValue;

/** `migrations[n]` takes a file from schema `n` to schema `n + 1`. */
export type Migrations = Readonly<Record<number, Migration>>;

/**
 * The migrations of this build. 1 → 2 and 2 → 3 change nothing: schema 2 only adds the Image node,
 * which no schema 1 file holds, and schema 3 the Svg node. Schema 4 is the second wave of the CSS
 * subset, which widens what a style or a token may hold, but refuses one value schema 3 accepted: a
 * lone `+` or `-` (`opacity: +`, `rgb(- 0 0)`), so 3 → 4 drops those (`dropLoneSigns`). The version
 * still rises, so an older build refuses a file with images, icons or the new styles as `too-new`
 * instead of `invalid-document`. Schema 5 gives each artboard a position (`placeArtboardsInARow`).
 * Schema 6 adds the comments, none in a file from before (`addComments`). Schema 7 adds rich text
 * (#72): styled `ranges`, line breaks and preserved whitespace in a Text node. 6 → 7 changes nothing:
 * a schema 6 text is already valid as it is, and no text is merged or rewritten. Schema 8 keeps
 * tokens out of an Svg's markup (#113), where no token command saw them: 7 → 8 writes each one as
 * its value in the first mode (`inlineSvgTokens`). Schema 9 widens an Svg's markup (#127): `symbol`,
 * `pattern`, filters and the attributes a `style` inside it becomes. 8 → 9 changes nothing: schema 8
 * markup is already canonical for this sanitizer, which only keeps more. Schema 10 lets a style hold a `var()` anywhere in its value (#160), where
 * schema 9 took it as the whole value only: 9 → 10 changes nothing. Schema 11 is the third wave of
 * the CSS subset (#126), which only widens what a style or a token may hold: 10 → 11 changes nothing.
 * Schema 12 stores a node's name only when one was given (#170): 11 → 12 drops those an import gave
 * (`dropDefaultNames`). Schema 13 keeps `text` and `tspan` in an Svg's markup (#7), with the
 * attributes that style them: 12 → 13 changes nothing, as 8 → 9.
 * Schema 14 adds the project notes (#4), none in a file from before: 13 → 14 changes nothing.
 */
export const MIGRATIONS: Migrations = {
  1: (file) => file,
  2: (file) => file,
  3: dropLoneSigns,
  4: placeArtboardsInARow,
  5: addComments,
  6: (file) => file,
  7: inlineSvgTokens,
  8: (file) => file,
  9: (file) => file,
  10: (file) => file,
  11: dropDefaultNames,
  12: (file) => file,
  13: (file) => file,
};

/** The start of a `var()`, CSS being case-insensitive. */
const VAR_START = /var\(/gi;
/** How deep fallbacks are followed: far past what anyone writes, well within the call stack. */
const MAX_FALLBACK_DEPTH = 32;

/**
 * Writes each `var()` of an Svg's markup as the token's value in the first mode, an alias followed,
 * or else as its fallback. The first mode renders as before; another mode no longer changes the
 * icon, which takes a token only through the node's styles (`color`) from schema 8 on. What still
 * holds a `var()` (an unknown token with no fallback) is dropped by the sanitizer: the attribute
 * then inherits, as the `var()` did. What is not shaped as expected is left for validation.
 */
function inlineSvgTokens(file: JsonObject): JsonValue {
  const tokens = readFirstModeTokens(file);
  const mode = tokens.modes[0] as string;
  const resolve = (name: string) => {
    const resolved = resolveToken(tokens, name, mode);
    return resolved.ok ? resolved.value : undefined;
  };
  const nodes = objectAt(file, "nodes");
  for (const id of Object.keys(nodes ?? {})) {
    const node = objectAt(nodes, id);
    if (node?.type !== "Svg" || typeof node.markup !== "string") continue;
    if (!/var\(/i.test(node.markup)) continue;
    const markup = rewriteSvgValues(node.markup, (value, masked) =>
      inlineVars(value, masked, resolve, 0),
    );
    if (markup !== undefined) node.markup = markup;
  }
  return file;
}

/**
 * `value` with each `var()` written as its token's value, or else as its fallback (its own `var()`s
 * written the same way, up to `MAX_FALLBACK_DEPTH`). Parentheses are matched, so a fallback may
 * hold any function. The scan reads `masked`, where each local `url()` is masked: its ID is never
 * CSS. A `var()` with neither, too deep, or with no closing parenthesis stays as written.
 */
function inlineVars(
  value: string,
  masked: string,
  resolve: (name: string) => string | undefined,
  depth: number,
): string {
  let out = "";
  let last = 0;
  for (const match of masked.matchAll(VAR_START)) {
    if (match.index < last) continue;
    const open = match.index + match[0].length;
    const close = closingParenthesis(masked, open);
    if (close === undefined) break;
    const comma = topLevelComma(masked, open, close);
    const name = value.slice(open, comma ?? close).trim();
    let resolved = resolve(name);
    if (resolved === undefined && comma !== undefined && depth < MAX_FALLBACK_DEPTH) {
      const start = comma + 1;
      const fallback = value.slice(start, close);
      if (fallback.trim() !== "") {
        resolved = inlineVars(fallback, masked.slice(start, close), resolve, depth + 1).trim();
      }
    }
    out += value.slice(last, match.index) + (resolved ?? value.slice(match.index, close + 1));
    last = close + 1;
  }
  return out + value.slice(last);
}

/** The index of the `)` that closes a parenthesis opened just before `from`, if any. */
function closingParenthesis(value: string, from: number): number | undefined {
  let depth = 1;
  for (let i = from; i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")" && --depth === 0) return i;
  }
  return undefined;
}

/** The index of the first `,` outside parentheses between `from` and `to`, if any. */
function topLevelComma(value: string, from: number, to: number): number | undefined {
  let depth = 0;
  for (let i = from; i < to; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")") depth--;
    else if (value[i] === "," && depth === 0) return i;
  }
  return undefined;
}

/** The first-mode token values of a file not validated yet, with the first mode as the only one. */
function readFirstModeTokens(file: JsonObject): Tokens {
  const source = objectAt(file, "tokens");
  const modes = source?.modes;
  const mode = Array.isArray(modes) && typeof modes[0] === "string" ? modes[0] : DEFAULT_MODE;
  const items: Tokens["items"] = {};
  const values = objectAt(source, "items");
  for (const name of Object.keys(values ?? {})) {
    const value = objectAt(objectAt(values, name), "values")?.[mode];
    if (typeof value === "string") items[name] = { type: "color", values: { [mode]: value } };
  }
  return { modes: [mode], items };
}

/** A file from before comments has none: an empty `comments`, unless it holds one already. */
function addComments(file: JsonObject): JsonValue {
  return Object.hasOwn(file, "comments") ? file : { ...file, comments: {} };
}

/**
 * Gives each artboard the position that keeps the row the canvas showed before schema 5: on each
 * page, in page order, from the origin, `ARTBOARD_GAP_PX` apart, tops aligned. An artboard counts
 * the width `placementWidth` reads from its styles; one whose width is not a length it can read
 * (`auto`, a percentage…) counts `ARTBOARD_FALLBACK_WIDTH_PX`, so a wider one may overlap the next
 * until it is dragged apart. What is not shaped as expected is left for validation to report.
 */
function placeArtboardsInARow(file: JsonObject): JsonValue {
  const pages = objectAt(file, "pages");
  const relations = objectAt(file, "relations");
  const nodes = objectAt(file, "nodes");
  if (pages === undefined || relations === undefined) return file;
  const tokens = readTokens(file);
  const byPage = new Map<string, [string, JsonObject][]>();
  for (const id of Object.keys(relations)) {
    const relation = objectAt(relations, id);
    const parent = relation?.parent;
    if (relation === undefined || typeof parent !== "string" || !Object.hasOwn(pages, parent)) {
      continue;
    }
    if (typeof relation.sortKey !== "string") continue;
    const row = byPage.get(parent) ?? [];
    row.push([id, relation]);
    byPage.set(parent, row);
  }
  for (const row of byPage.values()) {
    row.sort(([, a], [, b]) => ((a.sortKey as string) < (b.sortKey as string) ? -1 : 1));
    let x = 0;
    for (const [id, relation] of row) {
      // A row wider than the canvas's limit piles up at its edge, still a valid file.
      relation.position = { x: Math.min(x, MAX_COORDINATE), y: 0 };
      x += placementWidth(readStyles(objectAt(objectAt(nodes, id), "styles")), tokens);
      x += ARTBOARD_GAP_PX;
    }
  }
  return file;
}

/** The string styles of a node not validated yet. */
function readStyles(styles: JsonObject | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [property, value] of Object.entries(styles ?? {})) {
    if (typeof value === "string") out[property] = value;
  }
  return out;
}

/** The default-mode token values of a file not validated yet. */
function readTokens(file: JsonObject): Tokens {
  const items: Tokens["items"] = {};
  const source = objectAt(objectAt(file, "tokens"), "items");
  for (const name of Object.keys(source ?? {})) {
    const value = objectAt(objectAt(source, name), "values")?.[DEFAULT_MODE];
    if (typeof value === "string")
      items[name] = { type: "dimension", values: { [DEFAULT_MODE]: value } };
  }
  return { modes: [DEFAULT_MODE], items };
}

/**
 * Drops each style and token value holding a lone `+` or `-`, with the styles that use such a token.
 * Chrome ignores such a declaration, and a `var()` of such a value too: the file renders the same.
 * What is not shaped as expected is left for validation to report.
 */
function dropLoneSigns(file: JsonObject): JsonValue {
  const dropped = new Set<string>();
  const items = objectAt(objectAt(file, "tokens"), "items");
  for (const name of Object.keys(items ?? {})) {
    const value = objectAt(objectAt(items, name), "values")?.[DEFAULT_MODE];
    if (typeof value === "string" && hasLoneSign(value)) dropped.add(name);
  }
  for (const name of dropped) delete items?.[name];
  const nodes = objectAt(file, "nodes");
  for (const id of Object.keys(nodes ?? {})) {
    const styles = objectAt(objectAt(nodes, id), "styles");
    for (const [property, value] of Object.entries(styles ?? {})) {
      if (typeof value !== "string") continue;
      const token = tokenReference(value);
      if (hasLoneSign(value) || (token !== undefined && dropped.has(token))) {
        delete styles?.[property];
      }
    }
  }
  return file;
}

function objectAt(value: JsonObject | undefined, key: string): JsonObject | undefined {
  const field = value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
  return typeof field === "object" && field !== null && !Array.isArray(field) ? field : undefined;
}

export type MigrationFailureReason =
  /** The file has no valid `schema` field: it is not an `.opendesign` file. */
  | "not-opendesign"
  | "too-new"
  /** No migration takes the file from one of its versions to the next. */
  | "migration-missing"
  /** A migration threw, or returned something other than a JSON object. */
  | "migration-failed";

export type MigrationResult =
  | {
      ok: true;
      /** A new value when a migration ran, `file` itself otherwise. */
      file: JsonObject;
      /** The file's version before migrating, or `null` if it was already at `targetVersion`. */
      migratedFrom: number | null;
    }
  | { ok: false; reason: MigrationFailureReason; message: string };

/**
 * Chains `migrations` from the file's `schema` up to `targetVersion`, setting `schema` after each
 * step. `file` is never modified: the migrations run on a copy. Never throws.
 */
export function runMigrations(
  file: JsonObject,
  migrations: Migrations,
  targetVersion: number,
): MigrationResult {
  const version = readSchemaVersion(file, targetVersion);
  if (!version.ok) {
    const reason = version.reason === "too-new" ? "too-new" : "not-opendesign";
    return { ok: false, reason, message: version.message };
  }
  const from = version.version;
  if (from === targetVersion) return { ok: true, file, migratedFrom: null };

  let current: JsonObject;
  try {
    current = JSON.parse(JSON.stringify(file)) as JsonObject;
  } catch {
    return { ok: false, reason: "migration-failed", message: "The file could not be copied." };
  }
  for (let step = from; step < targetVersion; step++) {
    const migration = Object.hasOwn(migrations, step) ? migrations[step] : undefined;
    if (typeof migration !== "function") {
      return {
        ok: false,
        reason: "migration-missing",
        message: `No migration from schema ${step} to ${step + 1}.`,
      };
    }
    const failed = (why: string): MigrationResult => ({
      ok: false,
      reason: "migration-failed",
      message: `The migration from schema ${step} to ${step + 1} ${why}`,
    });
    try {
      const next: unknown = migration(current, from);
      if (!isPlainObject(next)) return failed("did not return a plain JSON object.");
      // Inside the `try`: reading a returned proxy or getter may throw.
      current = { ...next, schema: step + 1 };
    } catch (error) {
      return failed(error instanceof Error ? `failed: ${error.message}` : "failed.");
    }
  }
  return { ok: true, file: current, migratedFrom: from };
}

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export type OpenDocumentFailureReason =
  /** The text is not JSON. */
  "unreadable-json" | "invalid-document" | MigrationFailureReason;

export type OpenDocumentResult =
  | {
      ok: true;
      document: Document;
      /** The file's version before migrating, or `null` if no migration ran. */
      migratedFrom: number | null;
    }
  | {
      ok: false;
      reason: OpenDocumentFailureReason;
      message: string;
      /** The errors of `validateDocument`, when `reason` is `invalid-document`. */
      errors?: DocumentError[];
    };

/** Only tests of the migration path pass these: a real file always uses the build's own. */
export type OpenDocumentOptions = { migrations?: Migrations; schemaVersion?: number };

/**
 * Reads the text of a `.opendesign` file: parses it, checks its schema version, migrates it to the
 * current schema, then validates it. Never throws.
 */
export function openDocument(text: string, options: OpenDocumentOptions = {}): OpenDocumentResult {
  const { migrations = MIGRATIONS, schemaVersion = SCHEMA_VERSION } = options;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "unreadable-json", message: "The file is not valid JSON." };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "not-opendesign",
      message: "Not an .opendesign file: the file is not a JSON object.",
    };
  }
  const migrated = runMigrations(parsed as JsonObject, migrations, schemaVersion);
  if (!migrated.ok) return migrated;

  const validated = validateDocument(migrated.file);
  if (!validated.ok) {
    return {
      ok: false,
      reason: "invalid-document",
      message: "The file is not a valid document.",
      errors: validated.errors,
    };
  }
  return { ok: true, document: validated.document, migratedFrom: migrated.migratedFrom };
}
