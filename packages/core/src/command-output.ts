import type { CommandName } from "./commands/registry.ts";
import type { CssDiagnosticReason } from "./css-parse.ts";
import type { ImportDiagnosticReason } from "./html-import.ts";
import { isAuthor, isFields, isNonNegativeInteger } from "./message-fields.ts";
import type { SvgDiagnosticReason } from "./svg.ts";
import type { UndoChange, UndoConflict } from "./undo-author.ts";

/**
 * What a command gives, as a view reads it from the host that ran it: a value of another process is
 * `unknown` until it has the shape its command's output has.
 */

type Check = (value: unknown) => boolean;
type Shape = {
  required: Readonly<Record<string, Check>>;
  optional?: Readonly<Record<string, Check>>;
  /** Optional keys present all together or not at all. */
  together?: readonly (readonly string[])[];
};

const isString: Check = (value) => typeof value === "string";
const isCount: Check = (value) => isNonNegativeInteger(value);
const isStringOrNull: Check = (value) => value === null || typeof value === "string";
const isTrue: Check = (value) => value === true;
/** Every element, holes included, read by index: an array's own methods may have been replaced. */
const arrayOf =
  (check: Check): Check =>
  (value) => {
    if (!Array.isArray(value)) return false;
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i) || !check(value[i])) return false;
    }
    return true;
  };
const oneOf =
  (values: Readonly<Record<string, true>>): Check =>
  (value) =>
    typeof value === "string" && Object.hasOwn(values, value);
const shaped =
  (shape: Shape): Check =>
  (value) =>
    matches(value, shape);

/** Every reason, once: a reason added to the union does not typecheck until it is listed here. */
const CSS_REASONS: Readonly<Record<CssDiagnosticReason, true>> = {
  "syntax-error": true,
  "unsupported-property": true,
  "invalid-value": true,
  "unsupported-value": true,
  "unsupported-unit": true,
  "unsupported-function": true,
  "important-not-supported": true,
  "unknown-token": true,
  "token-mismatch": true,
  "var-fallback-not-supported": true,
  "var-fallback-used": true,
  "var-in-shorthand-not-supported": true,
  "depends-on-refused": true,
};
const IMPORT_REASONS: Readonly<Record<ImportDiagnosticReason, true>> = {
  ...CSS_REASONS,
  "unsupported-element": true,
  "unsupported-image-source": true,
  "converted-element": true,
  "invalid-nesting": true,
  "unsupported-attribute": true,
  "invalid-type": true,
  "invalid-name": true,
  "invalid-flag": true,
  "ignored-tag": true,
  "implied-element": true,
  "implied-end-tag": true,
  "ignored-end-tag": true,
  "unknown-clone": true,
  "clone-text-ambiguous": true,
  "clone-text-unknown": true,
  "clone-text-ambiguous-name": true,
  "unsupported-reference": true,
  "unsupported-token": true,
  "unsupported-text": true,
};

const SVG_REASONS: Readonly<Record<SvgDiagnosticReason, true>> = {
  "unsupported-element": true,
  "unsupported-attribute": true,
  "unsupported-reference": true,
  "unsupported-token": true,
  "unsupported-text": true,
};
const NO_OUTPUT: Shape = { required: {} };
const STYLE_SHAPE = {
  required: {
    property: isString,
    value: isStringOrNull,
    reason: oneOf(CSS_REASONS),
    message: isString,
  },
};
const STYLE_DIAGNOSTIC = shaped(STYLE_SHAPE);
const IMPORT_SHAPE = {
  required: { reason: oneOf(IMPORT_REASONS), message: isString, tag: isString },
  optional: { attribute: isString, property: isString, value: isString },
};
const IMPORT_DIAGNOSTIC = shaped(IMPORT_SHAPE);
/** The diagnostics of a command with a batch form: there, each gives the index of its `update`. */
const UPDATE_STYLE_DIAGNOSTIC = shaped({ ...STYLE_SHAPE, optional: { update: isCount } });
const UPDATE_IMPORT_DIAGNOSTIC = shaped({
  ...IMPORT_SHAPE,
  optional: { ...IMPORT_SHAPE.optional, update: isCount },
});

const NAMED_NODE = shaped({ required: { id: isString, name: isString } });
const COPIES = arrayOf(
  shaped({
    required: {
      sourceId: isString,
      id: isString,
      named: arrayOf(shaped({ required: { sourceId: isString, id: isString } })),
    },
  }),
);
const INDEX_DIAGNOSTIC = shaped({
  required: {
    reason: oneOf({ "index-clamped": true }),
    message: isString,
    index: isCount,
    used: isCount,
  },
});
const INSERT_DIAGNOSTIC: Check = (value) => INDEX_DIAGNOSTIC(value) || IMPORT_DIAGNOSTIC(value);
/** The output of a command whose `index` may be past the end: `diagnostics` only then. */
const CLAMPED: Readonly<Record<string, Check>> = { diagnostics: arrayOf(INDEX_DIAGNOSTIC) };

const SVG_DIAGNOSTIC = shaped({
  required: { reason: oneOf(SVG_REASONS), message: isString, tag: isString },
  optional: { attribute: isString, value: isString },
});

/** The output of each command. A new command must add its own: this does not typecheck otherwise. */
const OUTPUTS: Readonly<Record<CommandName, Shape>> = {
  createPage: { required: { pageId: isString } },
  renamePage: NO_OUTPUT,
  deletePage: { required: { deletedCount: isCount } },
  movePage: { required: {}, optional: CLAMPED },
  createNode: { required: { nodeId: isString }, optional: CLAMPED },
  createArtboard: {
    required: { nodeId: isString },
    optional: { diagnostics: arrayOf(STYLE_DIAGNOSTIC) },
  },
  deleteNodes: { required: { deleted: arrayOf(isString), deletedCount: isCount } },
  moveNodes: {
    required: {
      moved: arrayOf(shaped({ required: { id: isString, parent: isString, index: isCount } })),
      affectedParents: arrayOf(
        shaped({ required: { id: isString, childCount: isCount, children: arrayOf(isString) } }),
      ),
    },
    optional: { childrenCut: isTrue, ...CLAMPED },
  },
  setArtboardPositions: NO_OUTPUT,
  duplicateNodes: {
    required: { nodeIds: arrayOf(isString), copies: COPIES },
    optional: { namedCut: isTrue, ...CLAMPED },
  },
  createVariants: {
    required: { nodeIds: arrayOf(isString), copies: COPIES },
    optional: { namedCut: isTrue },
  },
  setNodeProps: NO_OUTPUT,
  setTag: NO_OUTPUT,
  setText: { required: {}, optional: { diagnostics: arrayOf(UPDATE_IMPORT_DIAGNOSTIC) } },
  setTextStyles: { required: { diagnostics: arrayOf(STYLE_DIAGNOSTIC) } },
  setImageSource: NO_OUTPUT,
  setSvg: { required: { diagnostics: arrayOf(SVG_DIAGNOSTIC) } },
  setStyles: { required: { diagnostics: arrayOf(UPDATE_STYLE_DIAGNOSTIC) } },
  setToken: NO_OUTPUT,
  setTokens: NO_OUTPUT,
  deleteToken: NO_OUTPUT,
  renameToken: NO_OUTPUT,
  addMode: NO_OUTPUT,
  renameMode: NO_OUTPUT,
  deleteMode: NO_OUTPUT,
  moveMode: { required: {}, optional: CLAMPED },
  insertHtml: {
    required: {
      nodeIds: arrayOf(isString),
      named: arrayOf(NAMED_NODE),
      copies: COPIES,
      diagnostics: arrayOf(INSERT_DIAGNOSTIC),
    },
    optional: { namedCut: isTrue, deleted: arrayOf(isString), deletedCount: isCount },
    together: [["deleted", "deletedCount"]],
  },
  addComment: { required: { commentId: isString } },
  replyToComment: { required: { replyId: isString } },
  resolveComment: NO_OUTPUT,
  deleteComment: NO_OUTPUT,
  setNotes: NO_OUTPUT,
};

/** A plain object with exactly the required keys and some of the optional ones, each passing its check. */
function matches(value: unknown, { required, optional = {}, together = [] }: Shape): boolean {
  if (!isFields(value)) return false;
  for (const [key, field] of Object.entries(value)) {
    const check = Object.hasOwn(required, key)
      ? required[key]
      : Object.hasOwn(optional, key)
        ? optional[key]
        : undefined;
    if (check === undefined || !check(field)) return false;
  }
  if (!Object.keys(required).every((key) => Object.hasOwn(value, key))) return false;
  return together.every((keys) => {
    const present = keys.filter((key) => Object.hasOwn(value, key)).length;
    return present === 0 || present === keys.length;
  });
}

const UNDO_CHANGES: Readonly<Record<UndoChange, true>> = {
  removed: true,
  restored: true,
  changed: true,
};

/** An `UndoTarget` with exactly the extra fields `extra`, each passing its check. */
function isUndoTarget(value: unknown, extra: Readonly<Record<string, Check>>): boolean {
  if (!isFields(value)) return false;
  const { kind } = value;
  const withId = kind === "node" || kind === "page" || kind === "token" || kind === "comment";
  if (!withId && kind !== "modes" && kind !== "notes" && kind !== "document") return false;
  const required: Record<string, Check> = { kind: isString, ...extra };
  if (withId) required.id = isString;
  return matches(value, { required });
}

/** Whether `output` is one of command `name`. */
export const isCommandOutput = (name: string, output: unknown): boolean =>
  Object.hasOwn(OUTPUTS, name) && matches(output, OUTPUTS[name as CommandName]);

/** Whether `output` is what an undo of someone's work did: an `UndoAuthorSuccess` but its `ok`. */
export const isUndoneWork: (output: unknown) => boolean = shaped({
  required: {
    entries: isCount,
    changes: arrayOf((item) => isUndoTarget(item, { change: oneOf(UNDO_CHANGES) })),
    changeCount: isCount,
    olderDropped: (value) => typeof value === "boolean",
  },
});

const areConflicts = arrayOf((item) => isUndoTarget(item, { by: arrayOf(isAuthor) }));

/** What stood in the way of an undo, or `undefined` when `value` is no list of it. */
export const readUndoConflicts = (value: unknown): UndoConflict[] | undefined =>
  areConflicts(value) ? (value as UndoConflict[]) : undefined;
