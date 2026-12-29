import { isCoordinate, MAX_COORDINATE } from "./artboards.ts";
import { isAssetReference } from "./assets.ts";
import { isCommentText, isCommentTime, MAX_COMMENT_LENGTH } from "./comments.ts";
import { type StyleReason, type Styles, validateStyle } from "./css-styles.ts";
import {
  type Document,
  IMAGE_TAG,
  isTag,
  isValidName,
  NODE_TYPES,
  normalizeText,
  SVG_TAG,
  type Tag,
  TAGS,
} from "./document.ts";
import { checkInvariants, type InvariantReason } from "./invariants.ts";
import { isNotes, MAX_NOTES_LENGTH } from "./notes.ts";
import { FORBIDDEN_SEGMENTS } from "./patch.ts";
import {
  PRESERVING_WHITE_SPACE,
  RANGE_PROPERTIES,
  rangesProblem,
  type TextRange,
} from "./rich-text.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { isSortKey } from "./sort-key.ts";
import { sanitizeSvgMarkup } from "./svg.ts";
import {
  checkAlias,
  DEFAULT_MODE,
  isModeName,
  isTokenType,
  MODE_NAME_RULE,
  type Token,
  TOKEN_NAME_PATTERN,
  TOKEN_TYPES,
  tokenReference,
  type Tokens,
  validateTokenValue,
} from "./tokens.ts";

export type DocumentErrorReason =
  /** The value is not of the expected JSON type (object, string, boolean, array). */
  | "wrong-type"
  | "missing-key"
  | "unknown-key"
  /** A key the patch applier refuses to go through (`__proto__`, `constructor`, `prototype`). */
  | "forbidden-key"
  | "unsupported-schema"
  | "invalid-id"
  /** The same ID is both a page and a node. */
  | "id-conflict"
  | "invalid-name"
  | "invalid-sort-key"
  /** An artboard's `position` whose `x` or `y` is not a finite number within `MAX_COORDINATE`. */
  | "invalid-position"
  | "invalid-node-type"
  /**
   * A tag that is not accepted, `img` or `svg` on a Frame or a Text node, or another tag on an
   * Image (Svg).
   */
  | "invalid-tag"
  | "text-not-normalized"
  /** A Text node's `ranges` that are not canonical (`rangesProblem`), or a range with a style no range takes. */
  | "invalid-ranges"
  /** Project notes that `readNotes` would not store as they are, or empty ones. */
  | "invalid-notes"
  /** `white-space: pre` or `pre-wrap` on a node that is not a Text: only a Text keeps its whitespace. */
  | "preserved-whitespace-not-on-text"
  /** An Image `src` that is not `asset://` followed by a SHA-256 (64 lowercase hex characters). */
  | "invalid-asset-reference"
  /** An Svg `markup` the sanitizer would change: it must be its own fixed point (`isCanonicalSvg`). */
  | "invalid-svg-markup"
  /** `modes` is not a non-empty list of distinct mode names (`isModeName`). */
  | "invalid-modes"
  /** A token name that is not `--` followed by letters, digits, `_` or `-`. */
  | "invalid-token-name"
  | "invalid-token-type"
  /** A token value its type does not accept. */
  | "invalid-token-value"
  /**
   * Token values that point to each other in a loop, in one mode. An alias to a token that does
   * not exist is `unknown-token`; to one of another type, or to the token itself, `token-mismatch`.
   */
  | "alias-cycle"
  /** A comment's or reply's text that `readCommentText` would not store as it is. */
  | "invalid-comment-text"
  /** A comment's or reply's time that is not an ISO 8601 UTC time with milliseconds. */
  | "invalid-time"
  /** A comment's or reply's author that is neither `{ kind: "human" }` nor an agent with an `id`. */
  | "invalid-author"
  /** A stored style that `validateStyle` rejects. */
  | StyleReason
  /** An object or array is reachable by two paths: the document is not a JSON tree. */
  | "shared-object"
  /** Reading the value threw (a getter or a proxy): it cannot be a parsed JSON document. */
  | "unreadable"
  /** Invariants across entries, checked once the shape is valid. */
  | InvariantReason;

export type DocumentError = {
  /** Where the error is, from the document root: object keys and array indexes. */
  path: (string | number)[];
  reason: DocumentErrorReason;
  message: string;
};

export type ValidateDocumentResult =
  | { ok: true; document: Document }
  | { ok: false; errors: DocumentError[] };

type Path = (string | number)[];
type Dict = Record<string, unknown>;

const DOCUMENT_KEYS = ["schema", "pages", "nodes", "relations", "tokens", "comments", "meta"];
const DOCUMENT_KEY_SET: ReadonlySet<string> = new Set(DOCUMENT_KEYS);
const PAGE_KEYS = ["name", "sortKey"];
const PAGE_KEY_SET: ReadonlySet<string> = new Set(PAGE_KEYS);
const RELATION_KEYS = ["parent", "sortKey"];
const RELATION_KEY_SET: ReadonlySet<string> = new Set([...RELATION_KEYS, "position"]);
const POSITION_KEYS = ["x", "y"];
const POSITION_KEY_SET: ReadonlySet<string> = new Set(POSITION_KEYS);
/** `name` is there only when the node was given one. */
const FRAME_KEYS = ["type", "tag", "styles", "hidden", "locked"];
const FRAME_KEY_SET: ReadonlySet<string> = new Set([...FRAME_KEYS, "name"]);
const TEXT_KEYS = [...FRAME_KEYS, "text"];
const TEXT_KEY_SET: ReadonlySet<string> = new Set([...TEXT_KEYS, "name", "ranges"]);
const RANGE_KEYS = ["start", "end", "styles"];
const RANGE_KEY_SET: ReadonlySet<string> = new Set(RANGE_KEYS);
const IMAGE_KEYS = [...FRAME_KEYS, "src"];
const IMAGE_KEY_SET: ReadonlySet<string> = new Set([...IMAGE_KEYS, "name"]);
const SVG_KEYS = [...FRAME_KEYS, "markup"];
const SVG_KEY_SET: ReadonlySet<string> = new Set([...SVG_KEYS, "name"]);
/** Without a known type, neither `text`, `src` nor `markup` is required or forbidden. */
const ANY_NODE_KEY_SET: ReadonlySet<string> = new Set([...TEXT_KEY_SET, "src", "markup"]);
const NODE_TYPE_SET: ReadonlySet<unknown> = new Set(NODE_TYPES);
const TOKENS_KEYS = ["modes", "items"];
const TOKENS_KEY_SET: ReadonlySet<string> = new Set(TOKENS_KEYS);
const TOKEN_KEYS = ["type", "values"];
const TOKEN_KEY_SET: ReadonlySet<string> = new Set(TOKEN_KEYS);
const COMMENT_KEYS = ["node", "text", "author", "time", "resolved", "replies"];
const COMMENT_KEY_SET: ReadonlySet<string> = new Set(COMMENT_KEYS);
const REPLY_KEYS = ["text", "author", "time"];
const REPLY_KEY_SET: ReadonlySet<string> = new Set(REPLY_KEYS);
const META_KEY_SET: ReadonlySet<string> = new Set(["notes"]);
const ID_PATTERN = /^[0-9a-z]+-[0-9a-z]+$/;

/**
 * Checks the shape of a v1 document read from outside `core` (file, MCP call, IPC message).
 * Reports every error it finds and never throws, whatever the input. On success, `document` is
 * `value` itself, not a copy. The invariants across entries (parents, cycles, sort keys, nesting)
 * are only checked once the shape is valid.
 */
export function validateDocument(value: unknown): ValidateDocumentResult {
  const errors: DocumentError[] = [];
  const treeErrors: DocumentError[] = [];
  try {
    checkDocument(value, [], new Set(), errors, treeErrors);
    if (errors.length === 0) {
      if (treeErrors.length > 0) return { ok: false, errors: treeErrors };
      // The shape is valid and the document is a JSON tree: `value` is typed as a `Document`.
      const doc = value as Document;
      const invariantErrors = checkInvariants(doc);
      return invariantErrors.length === 0
        ? { ok: true, document: doc }
        : { ok: false, errors: invariantErrors };
    }
  } catch {
    errors.push(error([], "unreadable", "The document could not be read as plain JSON."));
  }
  return errors.length === 0 ? { ok: true, document: value as Document } : { ok: false, errors };
}

/**
 * The tokens node styles may refer to, read before the nodes are checked. Tokens with errors are
 * left out, and a style referring to one of them is not reported: the token's own error is.
 */
type TokenContext = { tokens: Tokens; ignored: (name: string) => boolean };

function readTokenContext(value: unknown): TokenContext {
  const scratch: DocumentError[] = [];
  const tokens = expectDict(value, [], "", scratch);
  const modes = tokens === undefined ? undefined : readModes(tokens.modes);
  const items = tokens && expectDict(tokens.items, [], "", scratch);
  // Without a valid list of modes, no style can be checked against the tokens: `modes` reports.
  if (!items || modes === undefined) {
    return { tokens: { modes: [DEFAULT_MODE], items: {} }, ignored: () => true };
  }
  const valid: Record<string, Token> = {};
  const invalid = new Set<string>();
  for (const name in items) {
    if (!Object.hasOwn(items, name)) continue;
    if (checkToken(name, items[name], [name], modes, undefined, scratch, scratch)) {
      valid[name] = items[name] as Token;
    } else {
      invalid.add(name);
    }
  }
  const { broken } = checkAliases({ modes, items: valid }, invalid);
  for (const name of broken) delete valid[name];
  return {
    tokens: { modes, items: valid },
    ignored: (name) => invalid.has(name) || broken.has(name),
  };
}

/** `value` as a list of modes, when it is one: a non-empty array of distinct mode names. */
function readModes(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const seen = new Set<string>();
  for (const mode of value as unknown[]) {
    if (!isModeName(mode) || seen.has(mode)) return undefined;
    seen.add(mode);
  }
  return value as string[];
}

type AliasError = { name: string; mode: string; reason: DocumentErrorReason; message: string };

/**
 * The aliases of `tokens` (each with a valid shape and value) that do not hold: to a token that
 * does not exist or is of another type, or in a loop that comes back to the token, in some mode.
 * `broken` holds those tokens and every token whose aliases lead to one of them or to a token of
 * `invalid`: they are left out of the styles' check, and only the first ones are reported.
 */
function checkAliases(
  tokens: Tokens,
  invalid: ReadonlySet<string>,
): { errors: AliasError[]; broken: Set<string> } {
  const errors: AliasError[] = [];
  const broken = new Set<string>();
  const { modes, items } = tokens;
  const aliasIn = (name: string, mode: string): string | undefined => {
    const value = items[name]?.values[mode];
    return value === undefined ? undefined : tokenReference(value);
  };
  const loopsByMode = new Map(modes.map((mode) => [mode, aliasLoops(items, mode, aliasIn)]));
  for (const [name, token] of Object.entries(items)) {
    for (const mode of modes) {
      const alias = aliasIn(name, mode);
      if (alias === undefined) continue;
      if (invalid.has(alias)) {
        broken.add(name);
        continue;
      }
      const check = checkAlias(tokens, name, token.type, alias);
      if (!check.ok) {
        errors.push({ name, mode, reason: check.reason, message: check.message });
        broken.add(name);
        continue;
      }
      const loop = loopsByMode.get(mode)!;
      const cycle = loop.cycles.get(name);
      if (cycle !== undefined) {
        const shown = [...cycle, name].map((each) => `\`${each}\``).join(" → ");
        errors.push({
          name,
          mode,
          reason: "alias-cycle",
          message: `In mode \`${mode}\`, aliases go round in a loop: ${shown}.`,
        });
        broken.add(name);
      } else if (loop.intoLoop.has(name)) broken.add(name);
    }
  }
  // A token whose aliases lead to a broken one is broken too: found back along the aliases.
  const pointing = new Map<string, string[]>();
  for (const name of Object.keys(items)) {
    for (const mode of modes) {
      const alias = aliasIn(name, mode);
      if (alias === undefined) continue;
      const list = pointing.get(alias);
      if (list === undefined) pointing.set(alias, [name]);
      else list.push(name);
    }
  }
  const pending = [...broken];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const name of pointing.get(next) ?? []) {
      if (broken.has(name)) continue;
      broken.add(name);
      pending.push(name);
    }
  }
  return { errors, broken };
}

/**
 * The loops of aliases in mode `mode`: `cycles` gives each token of a loop the loop from it,
 * itself first; `intoLoop` holds the tokens whose aliases lead into a loop they are not in. Each
 * token is walked once.
 */
function aliasLoops(
  items: Tokens["items"],
  mode: string,
  aliasIn: (name: string, mode: string) => string | undefined,
): { cycles: Map<string, string[]>; intoLoop: Set<string> } {
  const cycles = new Map<string, string[]>();
  const intoLoop = new Set<string>();
  const walked = new Set<string>();
  for (const start of Object.keys(items)) {
    if (walked.has(start)) continue;
    const path: string[] = [];
    const at = new Map<string, number>();
    let loops = false;
    let next: string | undefined = start;
    while (next !== undefined && !walked.has(next)) {
      const seen = at.get(next);
      if (seen !== undefined) {
        const cycle = path.slice(seen);
        cycle.forEach((each, i) => cycles.set(each, [...cycle.slice(i), ...cycle.slice(0, i)]));
        loops = true;
        break;
      }
      at.set(next, path.length);
      path.push(next);
      next = aliasIn(next, mode);
    }
    if (next !== undefined && (cycles.has(next) || intoLoop.has(next))) loops = true;
    for (const each of path) {
      walked.add(each);
      if (loops && !cycles.has(each)) intoLoop.add(each);
    }
  }
  return { cycles, intoLoop };
}

/**
 * Tracks every object visited during shape validation so a second path to the same object is
 * reported once the shape is known to be valid (JSON cannot express shared objects).
 */
function markObject(
  obj: object,
  path: Path,
  seen: Set<object>,
  treeErrors: DocumentError[],
): boolean {
  if (seen.has(obj)) {
    treeErrors.push(
      error([...path], "shared-object", "This object also appears elsewhere in the document."),
    );
    return false;
  }
  seen.add(obj);
  return true;
}

function checkDocument(
  value: unknown,
  path: Path,
  seen: Set<object>,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  const doc = expectDict(value, path, "The document", errors);
  if (!doc || !checkKeys(doc, DOCUMENT_KEYS, DOCUMENT_KEY_SET, path, errors)) return;
  seen.add(doc);

  const tokenContext = readTokenContext(doc.tokens);

  if (doc.schema !== SCHEMA_VERSION) {
    errors.push(error(["schema"], "unsupported-schema", `\`schema\` must be ${SCHEMA_VERSION}.`));
  }

  path.push("pages");
  const pages = expectDict(doc.pages, path, "`pages`", errors);
  if (pages) {
    const trackPages = markObject(pages, path, seen, treeErrors);
    for (const id in pages) {
      if (!Object.hasOwn(pages, id)) continue;
      path.push(id);
      checkPage(id, pages[id], path, trackPages ? seen : undefined, errors, treeErrors);
      path.pop();
    }
  }
  path.pop();

  path.push("nodes");
  const nodes = expectDict(doc.nodes, path, "`nodes`", errors);
  if (nodes) {
    const trackNodes = markObject(nodes, path, seen, treeErrors);
    for (const id in nodes) {
      if (!Object.hasOwn(nodes, id)) continue;
      path.push(id);
      if (pages && Object.hasOwn(pages, id)) {
        errors.push(error([...path], "id-conflict", `\`${id}\` is both a page and a node.`));
      }
      checkNode(
        id,
        nodes[id],
        path,
        trackNodes ? seen : undefined,
        tokenContext,
        errors,
        treeErrors,
      );
      path.pop();
    }
  }
  path.pop();

  path.push("relations");
  const relations = expectDict(doc.relations, path, "`relations`", errors);
  if (relations) {
    const trackRelations = markObject(relations, path, seen, treeErrors);
    for (const id in relations) {
      if (!Object.hasOwn(relations, id)) continue;
      path.push(id);
      checkRelation(id, relations[id], path, trackRelations ? seen : undefined, errors, treeErrors);
      path.pop();
    }
  }
  path.pop();

  path.push("tokens");
  checkTokens(doc.tokens, path, seen, errors, treeErrors);
  path.pop();

  path.push("comments");
  checkComments(doc.comments, path, seen, errors, treeErrors);
  path.pop();

  path.push("meta");
  const meta = expectDict(doc.meta, path, "`meta`", errors);
  if (meta) {
    markObject(meta, path, seen, treeErrors);
    checkKeys(meta, [], META_KEY_SET, path, errors);
    if (Object.hasOwn(meta, "notes") && !isNotes(meta.notes)) {
      errors.push(
        error(
          [...path, "notes"],
          "invalid-notes",
          `\`notes\` must be 1 to ${MAX_NOTES_LENGTH} characters, not only spaces, with line ` +
            "breaks as `\\n` and no control character other than a tab or a line break. It is " +
            "absent when there are none.",
        ),
      );
    }
  }
  path.pop();
}

/**
 * The comments: each pinned to a node by ID (a node that no longer exists leaves it detached, which
 * is valid), with a text, an author, a time, a resolved flag and replies.
 */
function checkComments(
  value: unknown,
  path: Path,
  seen: Set<object>,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  const comments = expectDict(value, path, "`comments`", errors);
  if (!comments) return;
  const track = markObject(comments, path, seen, treeErrors);
  for (const id in comments) {
    if (!Object.hasOwn(comments, id)) continue;
    path.push(id);
    checkId(id, path, errors);
    const comment = expectDict(comments[id], path, "A comment", errors);
    if (comment && checkKeys(comment, COMMENT_KEYS, COMMENT_KEY_SET, path, errors)) {
      if (track) markObject(comment, path, seen, treeErrors);
      const node = expectFieldString(comment.node, path, "node", "`node`", errors);
      if (node !== undefined && !ID_PATTERN.test(node)) {
        errors.push(
          error([...path, "node"], "invalid-id", `\`${node}\` is not an ID (<counter>-<suffix>).`),
        );
      }
      checkMessage(comment, path, track ? seen : undefined, errors, treeErrors);
      expectFieldBoolean(comment.resolved, path, "resolved", "`resolved`", errors);
      path.push("replies");
      const replies = expectDict(comment.replies, path, "`replies`", errors);
      if (replies) {
        const trackReplies = track && markObject(replies, path, seen, treeErrors);
        for (const replyId in replies) {
          if (!Object.hasOwn(replies, replyId)) continue;
          path.push(replyId);
          checkId(replyId, path, errors);
          const reply = expectDict(replies[replyId], path, "A reply", errors);
          if (reply && checkKeys(reply, REPLY_KEYS, REPLY_KEY_SET, path, errors)) {
            if (trackReplies) markObject(reply, path, seen, treeErrors);
            checkMessage(reply, path, trackReplies ? seen : undefined, errors, treeErrors);
          }
          path.pop();
        }
      }
      path.pop();
    }
    path.pop();
  }
}

/** The text, author and time of a comment or a reply. */
function checkMessage(
  message: Dict,
  path: Path,
  seen: Set<object> | undefined,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  if (!isCommentText(message.text)) {
    errors.push(
      error(
        [...path, "text"],
        "invalid-comment-text",
        `\`text\` must be 1 to ${MAX_COMMENT_LENGTH} characters with no space or line break at ` +
          "either end, line breaks as `\\n`, and no control character other than a tab or a line " +
          "break.",
      ),
    );
  }
  if (!isCommentTime(message.time)) {
    errors.push(
      error(
        [...path, "time"],
        "invalid-time",
        "`time` must be an ISO 8601 UTC time with milliseconds, e.g. `2026-01-31T09:30:00.000Z`.",
      ),
    );
  }
  const author = expectDict(message.author, [...path, "author"], "`author`", errors);
  if (author === undefined) return;
  if (seen) markObject(author, [...path, "author"], seen, treeErrors);
  const human = author.kind === "human" && Object.keys(author).length === 1;
  const agent =
    author.kind === "agent" && typeof author.id === "string" && Object.keys(author).length === 2;
  if (!human && !agent) {
    errors.push(
      error(
        [...path, "author"],
        "invalid-author",
        '`author` must be `{ "kind": "human" }` or `{ "kind": "agent", "id": "<name>" }`.',
      ),
    );
  }
}

function checkPage(
  id: string,
  value: unknown,
  path: Path,
  seen: Set<object> | undefined,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  checkId(id, path, errors);
  const page = expectDict(value, path, "A page", errors);
  if (!page || !checkKeys(page, PAGE_KEYS, PAGE_KEY_SET, path, errors)) return;
  if (seen) markObject(page, path, seen, treeErrors);
  checkName(page.name, path, "name", errors);
  checkSortKey(page.sortKey, path, "sortKey", errors);
}

function checkRelation(
  id: string,
  value: unknown,
  path: Path,
  seen: Set<object> | undefined,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  checkId(id, path, errors);
  const relation = expectDict(value, path, "A relation", errors);
  if (!relation || !checkKeys(relation, RELATION_KEYS, RELATION_KEY_SET, path, errors)) return;
  if (seen) markObject(relation, path, seen, treeErrors);
  const parent = expectFieldString(relation.parent, path, "parent", "`parent`", errors);
  if (parent !== undefined && !ID_PATTERN.test(parent)) {
    errors.push(
      error([...path, "parent"], "invalid-id", `\`${parent}\` is not an ID (<counter>-<suffix>).`),
    );
  }
  checkSortKey(relation.sortKey, path, "sortKey", errors);
  if (Object.hasOwn(relation, "position")) {
    const positionPath = [...path, "position"];
    const position = expectDict(relation.position, positionPath, "`position`", errors);
    if (!position || !checkKeys(position, POSITION_KEYS, POSITION_KEY_SET, positionPath, errors)) {
      return;
    }
    if (seen) markObject(position, positionPath, seen, treeErrors);
    for (const axis of POSITION_KEYS) {
      if (!isCoordinate(position[axis])) {
        errors.push(
          error(
            [...positionPath, axis],
            "invalid-position",
            `\`${axis}\` must be a finite number of pixels, at most ${MAX_COORDINATE} from 0.`,
          ),
        );
      }
    }
  }
}

function checkNode(
  id: string,
  value: unknown,
  path: Path,
  seen: Set<object> | undefined,
  tokenContext: TokenContext,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  checkId(id, path, errors);
  const node = expectDict(value, path, "A node", errors);
  if (!node) return;
  const trackChildren = seen ? markObject(node, path, seen, treeErrors) : false;

  const { type } = node;
  const known = NODE_TYPE_SET.has(type);
  if (!known && Object.hasOwn(node, "type")) {
    errors.push(
      error(
        [...path, "type"],
        "invalid-node-type",
        "`type` must be `Frame`, `Text`, `Image` or `Svg`.",
      ),
    );
  }
  const [required, allowed] =
    type === "Text"
      ? [TEXT_KEYS, TEXT_KEY_SET]
      : type === "Image"
        ? [IMAGE_KEYS, IMAGE_KEY_SET]
        : type === "Svg"
          ? [SVG_KEYS, SVG_KEY_SET]
          : [FRAME_KEYS, known ? FRAME_KEY_SET : ANY_NODE_KEY_SET];
  if (!checkKeys(node, required, allowed, path, errors)) return;

  if (Object.hasOwn(node, "name")) checkName(node.name, path, "name", errors);
  const tag = checkTag(node.tag, known ? type : undefined, path, "tag", errors);
  path.push("styles");
  checkStyles(
    node.styles,
    path,
    trackChildren ? seen : undefined,
    tokenContext,
    errors,
    treeErrors,
  );
  path.pop();
  expectFieldBoolean(node.hidden, path, "hidden", "`hidden`", errors);
  expectFieldBoolean(node.locked, path, "locked", "`locked`", errors);
  const styles = isDict(node.styles) ? node.styles : {};
  const preserve =
    typeof styles["white-space"] === "string" && PRESERVING_WHITE_SPACE.has(styles["white-space"]);
  if (preserve && type !== "Text" && known) {
    errors.push(
      error(
        [...path, "styles", "white-space"],
        "preserved-whitespace-not-on-text",
        `\`white-space: ${String(styles["white-space"])}\` keeps a text's whitespace: set it on a Text node, not on a ${String(type)}.`,
      ),
    );
  }
  if (type === "Text") {
    checkText(node.text, tag, preserve, path, "text", errors);
    if (Object.hasOwn(node, "ranges")) {
      checkRanges(
        node.ranges,
        node.text,
        path,
        trackChildren ? seen : undefined,
        tokenContext,
        errors,
        treeErrors,
      );
    }
  }
  if (type === "Image") checkSource(node.src, path, "src", errors);
  if (type === "Svg") checkMarkup(node.markup, path, "markup", errors);
}

/** The tag of a node of type `type` (`undefined` when unknown), if valid; a Frame or Text tag only. */
function checkTag(
  value: unknown,
  type: unknown,
  path: Path,
  field: string,
  errors: DocumentError[],
): Tag | undefined {
  for (const [leafType, leafTag] of [
    ["Image", IMAGE_TAG],
    ["Svg", SVG_TAG],
  ] as const) {
    if (type !== leafType) continue;
    if (value !== leafTag) {
      errors.push(
        error([...path, field], "invalid-tag", `The \`tag\` of an ${type} must be \`${leafTag}\`.`),
      );
    }
    return undefined;
  }
  if (isTag(value)) return value;
  const leafTag = value === IMAGE_TAG || value === SVG_TAG;
  // Without a known type, `img` or `svg` may be right: the type's own error is reported.
  if (type === undefined && leafTag) return undefined;
  errors.push(
    error(
      [...path, field],
      "invalid-tag",
      leafTag
        ? `\`${value}\` is the tag of an ${value === IMAGE_TAG ? "Image" : "Svg"} node only.`
        : `\`tag\` must be one of: ${TAGS.join(", ")}.`,
    ),
  );
  return undefined;
}

function checkSource(value: unknown, path: Path, field: string, errors: DocumentError[]): void {
  const src = expectFieldString(value, path, field, "`src`", errors);
  if (src === undefined || isAssetReference(src)) return;
  errors.push(
    error(
      [...path, field],
      "invalid-asset-reference",
      "`src` must be an image of the library: `asset://` followed by 64 lowercase hexadecimal " +
        "characters (SHA-256). A URL, a `data:` URL or a path is never stored.",
    ),
  );
}

/** `markup` must be canonical sanitized SVG: a file is outside input, so it is sanitized again. */
function checkMarkup(value: unknown, path: Path, field: string, errors: DocumentError[]): void {
  const markup = expectFieldString(value, path, field, "`markup`", errors);
  if (markup === undefined) return;
  const sanitized = sanitizeSvgMarkup(markup);
  if (sanitized.ok && sanitized.diagnostics.length === 0 && sanitized.markup === markup) return;
  const why = !sanitized.ok
    ? sanitized.message
    : sanitized.diagnostics.length > 0
      ? (sanitized.diagnostics[0] as { message: string }).message
      : "It is not in canonical form.";
  errors.push(
    error(
      [...path, field],
      "invalid-svg-markup",
      `\`markup\` must be sanitized SVG in canonical form, which sanitizing leaves unchanged. ${why}`,
    ),
  );
}

function checkStyles(
  value: unknown,
  path: Path,
  seen: Set<object> | undefined,
  tokenContext: TokenContext,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  const styles = expectDict(value, path, "`styles`", errors);
  if (!styles) return;
  if (seen) markObject(styles, path, seen, treeErrors);
  for (const property in styles) {
    if (!Object.hasOwn(styles, property)) continue;
    if (FORBIDDEN_SEGMENTS.has(property)) {
      errors.push(
        error([...path, property], "forbidden-key", `\`${property}\` is not a property.`),
      );
      continue;
    }
    const style = expectFieldString(styles[property], path, property, "A style value", errors);
    if (style === undefined) continue;
    const result = validateStyle(property, style, tokenContext.tokens);
    if (result.ok || (result.token !== undefined && tokenContext.ignored(result.token))) continue;
    errors.push(error([...path, property], result.diagnostic.reason, result.diagnostic.message));
  }
}

function checkText(
  value: unknown,
  tag: Tag | undefined,
  preserve: boolean,
  path: Path,
  field: string,
  errors: DocumentError[],
) {
  const text = expectFieldString(value, path, field, "`text`", errors);
  if (text === undefined || tag === undefined) return;
  if (text !== normalizeText(text, tag, preserve)) {
    errors.push(
      error(
        [...path, field],
        "text-not-normalized",
        "`text` must be normalized for its tag and its `white-space` (normalizeText).",
      ),
    );
  }
}

/**
 * A Text node's `ranges`: a non-empty list of `{ start, end, styles }` in canonical form over its
 * text (`rangesProblem`), each style one a range may set (`RANGE_PROPERTIES`) and valid.
 */
function checkRanges(
  value: unknown,
  text: unknown,
  path: Path,
  seen: Set<object> | undefined,
  tokenContext: TokenContext,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  const rangesPath = [...path, "ranges"];
  if (!Array.isArray(value)) {
    errors.push(error(rangesPath, "wrong-type", "`ranges` must be an array."));
    return;
  }
  if (seen) markObject(value, rangesPath, seen, treeErrors);
  if (value.length === 0) {
    errors.push(
      error(rangesPath, "invalid-ranges", "`ranges` is absent when there is none, never empty."),
    );
    return;
  }
  const ranges: TextRange[] = [];
  let shaped = true;
  for (const [index, item] of value.entries()) {
    const itemPath = [...rangesPath, index];
    const range = expectDict(item, itemPath, "A range", errors);
    if (!range) {
      shaped = false;
      continue;
    }
    if (seen) markObject(range, itemPath, seen, treeErrors);
    if (!checkKeys(range, RANGE_KEYS, RANGE_KEY_SET, itemPath, errors)) {
      shaped = false;
      continue;
    }
    const { start, end } = range;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      errors.push(error(itemPath, "wrong-type", "A range's `start` and `end` must be integers."));
      shaped = false;
    }
    const before = errors.length;
    itemPath.push("styles");
    checkStyles(range.styles, itemPath, seen, tokenContext, errors, treeErrors);
    const styles = isDict(range.styles) ? range.styles : {};
    for (const property of Object.keys(styles)) {
      if (RANGE_PROPERTIES.has(property) || FORBIDDEN_SEGMENTS.has(property)) continue;
      errors.push(
        error(
          [...itemPath, property],
          "invalid-ranges",
          `\`${property}\` is not a style a range takes: it makes a box, which is a node.`,
        ),
      );
    }
    if (errors.length !== before) shaped = false;
    else ranges.push({ start: start as number, end: end as number, styles: styles as Styles });
  }
  if (!shaped || typeof text !== "string") return;
  const problem = rangesProblem(ranges, text);
  if (problem !== undefined) errors.push(error(rangesPath, "invalid-ranges", problem));
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkTokens(
  value: unknown,
  path: Path,
  seen: Set<object>,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): void {
  const tokens = expectDict(value, path, "`tokens`", errors);
  if (!tokens || !checkKeys(tokens, TOKENS_KEYS, TOKENS_KEY_SET, path, errors)) return;
  const trackChildren = markObject(tokens, path, seen, treeErrors);

  const modes = readModes(tokens.modes);
  if (modes === undefined) {
    errors.push(
      error(
        [...path, "modes"],
        "invalid-modes",
        `\`modes\` must be a non-empty list of distinct mode names (${MODE_NAME_RULE}).`,
      ),
    );
  } else if (trackChildren) {
    path.push("modes");
    markObject(tokens.modes as object, path, seen, treeErrors);
    path.pop();
  }
  path.push("items");
  const items = expectDict(tokens.items, path, "`items`", errors);
  if (items) {
    const trackItems = trackChildren && markObject(items, path, seen, treeErrors);
    const valid: Record<string, Token> = {};
    const invalid = new Set<string>();
    for (const name in items) {
      if (!Object.hasOwn(items, name)) continue;
      path.push(name);
      const ok = checkToken(
        name,
        items[name],
        path,
        modes,
        trackItems ? seen : undefined,
        errors,
        treeErrors,
      );
      if (ok) valid[name] = items[name] as Token;
      else invalid.add(name);
      path.pop();
    }
    if (modes !== undefined) {
      for (const { name, mode, reason, message } of checkAliases({ modes, items: valid }, invalid)
        .errors) {
        errors.push(error([...path, name, "values", mode], reason, message));
      }
    }
  }
  path.pop();
}

/** Checks one token; returns true when its shape and value are valid (shared objects aside). */
function checkToken(
  name: string,
  value: unknown,
  path: Path,
  /** The document's modes, the keys of `values`; `undefined` when they are not valid. */
  modes: readonly string[] | undefined,
  seen: Set<object> | undefined,
  errors: DocumentError[],
  treeErrors: DocumentError[],
): boolean {
  const before = errors.length;
  if (!TOKEN_NAME_PATTERN.test(name)) {
    errors.push(
      error(
        [...path],
        "invalid-token-name",
        `\`${name}\` is not a token name (\`--\` then letters, digits, \`_\` or \`-\`).`,
      ),
    );
  }
  const token = expectDict(value, path, "A token", errors);
  if (!token || !checkKeys(token, TOKEN_KEYS, TOKEN_KEY_SET, path, errors)) return false;
  const trackChildren = seen ? markObject(token, path, seen, treeErrors) : false;

  const { type } = token;
  if (!isTokenType(type)) {
    errors.push(
      error(
        [...path, "type"],
        "invalid-token-type",
        `\`type\` must be one of: ${TOKEN_TYPES.join(", ")}.`,
      ),
    );
  }
  path.push("values");
  const values = expectDict(token.values, path, "`values`", errors);
  if (values && trackChildren && seen) markObject(values, path, seen, treeErrors);
  // Every mode, and only those: a value in each, never a fallback to another mode.
  if (values && (modes === undefined || checkKeys(values, modes, new Set(modes), path, errors))) {
    for (const mode of modes ?? Object.keys(values)) {
      const literal = expectFieldString(values[mode], path, mode, "A token value", errors);
      if (literal !== undefined && isTokenType(type)) {
        const result = validateTokenValue(type, literal);
        if (!result.ok) errors.push(error([...path, mode], result.reason, result.message));
      }
    }
  }
  path.pop();
  return errors.length === before;
}

function checkId(id: string, path: Path, errors: DocumentError[]): void {
  if (!ID_PATTERN.test(id)) {
    errors.push(error([...path], "invalid-id", `\`${id}\` is not an ID (<counter>-<suffix>).`));
  }
}

function checkName(value: unknown, path: Path, field: string, errors: DocumentError[]): void {
  if (!isValidName(value)) {
    errors.push(
      error(
        [...path, field],
        "invalid-name",
        "A name must be a non-empty string with no control character.",
      ),
    );
  }
}

function checkSortKey(value: unknown, path: Path, field: string, errors: DocumentError[]): void {
  if (!isSortKey(value))
    errors.push(error([...path, field], "invalid-sort-key", "Not a valid sort key."));
}

/**
 * Reports the missing keys among `required` and the keys outside `allowed`.
 * Returns true when there are none, so the fields can be checked one by one.
 */
function checkKeys(
  dict: Dict,
  required: readonly string[],
  allowed: ReadonlySet<string>,
  path: Path,
  errors: DocumentError[],
): boolean {
  const before = errors.length;
  for (let i = 0; i < required.length; i++) {
    const key = required[i] as string;
    if (!Object.hasOwn(dict, key)) {
      errors.push(error([...path, key], "missing-key", `\`${key}\` is missing.`));
    }
  }
  for (const key in dict) {
    if (Object.hasOwn(dict, key) && !allowed.has(key)) {
      errors.push(error([...path, key], "unknown-key", `Unknown key \`${key}\`.`));
    }
  }
  return errors.length === before;
}

/** A plain dictionary, as `JSON.parse` makes: not an array, a `Map` or a class instance. */
function expectDict(value: unknown, path: Path, what: string, errors: DocumentError[]) {
  if (typeof value === "object" && value !== null) {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) return value as Dict;
  }
  errors.push(error([...path], "wrong-type", `${what} must be a plain object.`));
  return undefined;
}

function expectFieldString(
  value: unknown,
  path: Path,
  field: string,
  what: string,
  errors: DocumentError[],
) {
  if (typeof value === "string") return value;
  errors.push(error([...path, field], "wrong-type", `${what} must be a string.`));
  return undefined;
}

function expectFieldBoolean(
  value: unknown,
  path: Path,
  field: string,
  what: string,
  errors: DocumentError[],
): void {
  if (typeof value !== "boolean")
    errors.push(error([...path, field], "wrong-type", `${what} must be a boolean.`));
}

function error(path: Path, reason: DocumentErrorReason, message: string): DocumentError {
  return { path, reason, message };
}
