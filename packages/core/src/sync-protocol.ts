import type { CommentClaim } from "./claims.ts";
import { isCommandOutput, isUndoneWork, readUndoConflicts } from "./command-output.ts";
import type { CommentId } from "./comments.ts";
import type { NodeId } from "./document.ts";
import { type Edit, EDIT_IDS, type EditCommand } from "./edit.ts";
import { isLibraryHash, MAX_LIBRARY_IMAGES } from "./library.ts";
import {
  copyAuthor,
  describe,
  exactKeys,
  type Fields,
  invalid,
  isAuthor,
  isFields,
  isId,
  isNonNegativeInteger,
  isPatch,
  type ParseResult,
  readList,
  readMessage,
  valid,
} from "./message-fields.ts";
import type { Patch } from "./patch.ts";
import type { UndoConflict } from "./undo-author.ts";
import type { Author } from "./session.ts";

/**
 * How a view of a document and the host that has it talk over a network (#265): the messages, their
 * validators and the addresses. `docs/server.md` has the rules. The client is
 * `sync-client.ts`, the host `packages/server`. The app's IPC (`bridge.ts`) is apart, and private.
 *
 * One WebSocket is one view of one document. `hello` and `welcome` tie it to an environment (a run
 * of a host), a document and a view; the generation (one opening of the file) can change under it,
 * so every later message about the document names it. The document's text comes over HTTP, and what
 * changes after it over the socket.
 */

/**
 * The versions of these messages this build speaks, the one it prefers first. 2: a view edits
 * (#267), with one editor at a time.
 */
export const SYNC_PROTOCOLS: readonly number[] = [2];

/**
 * What a view may ask for beyond following the document, and a host may refuse. `write`: edits,
 * commands, undo and redo, while it is the document's editor. `presence`: telling its selection, and
 * hearing of the other views'. `state`: hearing what the host knows of the document beside its text
 * (`SyncState`), and undoing what was done for a comment. With `visibility`, a view can tell a
 * hidden browser page apart from a design that is no longer selected.
 */
export const SYNC_FEATURES = ["write", "presence", "state", "visibility"] as const;
export type SyncFeature = (typeof SYNC_FEATURES)[number];

export function isSyncFeature(value: unknown): value is SyncFeature {
  return SYNC_FEATURES.some((feature) => feature === value);
}

/** The most UTF-16 units a view's message may have: the host closes the socket on a longer one. */
export const MAX_SYNC_MESSAGE_LENGTH = 8 * 1024 * 1024;
/** How often the host sends `beat`. A side that hears nothing for much longer ends the socket. */
export const SYNC_BEAT_MS = 15_000;

/** Where a host serves all this, beside its MCP endpoint. */
export const SYNC_PATH = "/sync";
export const SYNC_SOCKET_PATH = `${SYNC_PATH}/socket`;

/** What every request and every message is about. */
export type SyncScope = {
  environment: string;
  document: string;
  generation: number;
  view: string;
};

const resourcePath = ({ document, generation, view }: SyncScope, name: string) =>
  `${SYNC_PATH}/documents/${encodeURIComponent(document)}/${generation}/${name}` +
  `?view=${encodeURIComponent(view)}`;
/** The document's text: a `SyncSnapshot`. */
export const snapshotPath = (scope: SyncScope) => resourcePath(scope, "snapshot");
/** An image the document uses, by its hash (`asset://<hash>`). */
export const imagePath = (scope: SyncScope, hash: string) => resourcePath(scope, `images/${hash}`);
/** The images the document uses that the host cannot give: a list of hashes. */
export const missingImagesPath = (scope: SyncScope) => resourcePath(scope, "missing-images");

export type SyncResource = Pick<SyncScope, "document" | "generation" | "view"> &
  ({ kind: "snapshot" } | { kind: "missing-images" } | { kind: "image"; hash: string });

/** What a request target made by one of the functions above asks for; `undefined` for any other. */
export function parseSyncResource(target: string): SyncResource | undefined {
  const match =
    /^\/sync\/documents\/([\w-]{1,100})\/([1-9]\d{0,14})\/(?:(snapshot|missing-images)|images\/([0-9a-f]{64}))\?view=([\w-]{1,100})$/.exec(
      target,
    );
  if (match === null) return undefined;
  const [, document = "", generation, kind, hash = "", view = ""] = match;
  const scope = { document, generation: Number(generation), view };
  if (kind === undefined) return { ...scope, kind: "image", hash };
  return { ...scope, kind: kind === "snapshot" ? kind : "missing-images" };
}

/** Validates the answer at `missingImagesPath`; `undefined` when it is not one. */
export function readMissingImages(value: unknown): string[] | undefined {
  return readList(value, MAX_LIBRARY_IMAGES, (one) => (isLibraryHash(one) ? one : undefined));
}

/**
 * What a page shows apart from one document (#266): the designs of the host (a `ProjectsReport`)
 * and their thumbnails, by the hash of the file; the downloaded fonts (a list of `CachedFontFace`)
 * and their files; the images the designs use (a `LibraryReport`), and each of them; the agents that
 * called and their last calls (`AgentsActivity`); what those agents changed and checked in the open
 * documents (`AgentWork`), a list of its own as an app and a server of two versions do meet: one
 * older has no such list, and one that asks for `agents` alone reads it as before.
 */
export const HOST_LISTS = ["files", "fonts", "library", "agents", "work"] as const;
export type HostList = (typeof HOST_LISTS)[number];
export const hostListPath = (list: HostList) => `${SYNC_PATH}/${list}`;
export const thumbnailPath = (hash: string) => `${SYNC_PATH}/files/${hash}`;
export const fontPath = (hash: string) => `${SYNC_PATH}/fonts/${hash}`;
export const libraryImagePath = (hash: string) => `${SYNC_PATH}/library/${hash}`;

/**
 * Where a person signs in on a host that others than its machine reach: `POST {"token"}` for a
 * session, or `{"code", "attempt"}` for one more device (`invitation.ts`), `GET` for who it is and what
 * they may open (`Account`), `DELETE` to end it.
 */
export const SESSION_PATH = "/auth/session";
/** Under a project's own path: where the bytes of an image are sent to its library. */
export const IMAGES_PATH = "/images";
/** The address of a project of such a host: its page, and what comes before every path above. */
export const projectPath = (id: string) => `/projects/${id}`;

/** Who signed in, and the projects they were given. */
export type Account = {
  id: string;
  name: string;
  /** When the session ends, or the credential that was given, ISO 8601. */
  expiresAt: string;
  projects: { id: string; name: string; writes: boolean }[];
};

/** Validates the answer at `SESSION_PATH`; `undefined` when it is not one. */
export function readAccount(value: unknown): Account | undefined {
  if (!isFields(value) || typeof value.name !== "string") return undefined;
  if (typeof value.id !== "string" || typeof value.expiresAt !== "string") return undefined;
  const projects = readList(value.projects, MAX_LIBRARY_IMAGES, (one) => {
    if (!isFields(one)) return undefined;
    const { id, name, writes } = one;
    if (typeof id !== "string" || !/^[0-9a-f]+$/.test(id)) return undefined;
    return typeof name !== "string" || typeof writes !== "boolean"
      ? undefined
      : { id, name, writes };
  });
  return projects && { id: value.id, name: value.name, expiresAt: value.expiresAt, projects };
}

/** Which server this is (`HostIdentity` of `packages/server`): asked before it is trusted. */
export const HOST_PATH = `${SYNC_PATH}/host`;
/** Which lists changed, as they do: one `HostList` a message (server-sent events). */
export const HOST_EVENTS_PATH = `${SYNC_PATH}/events`;
/** What a program of this machine asks, never a page: `POST`, with its input as JSON. */
export const hostActionPath = (name: string) => `${SYNC_PATH}/actions/${name}`;

/** `hash`: a file of the list; `null` for the list itself. */
export type HostResource = { list: HostList; hash: string | null };

/** What a request target made by one of these asks for; `undefined` for any other. */
export function parseHostResource(target: string): HostResource | undefined {
  const match = /^\/sync\/([a-z]+)(?:\/([0-9a-f]{64}))?$/.exec(target);
  const list = HOST_LISTS.find((one) => one === match?.[1]);
  return list === undefined ? undefined : { list, hash: match?.[2] ?? null };
}

/** The document at `revision`: the first change to apply to it is the next one. */
export type SyncSnapshot = Omit<SyncScope, "view"> & { revision: number; text: string };

/**
 * What a view asks of the host: a registered command, whose IDs the host draws and whose output it
 * answers; an edit, which ran in the view already (`Edit`); or a step in the history. `over`: the
 * last operation of the view that had no answer when the person asked for the step. They saw it, so
 * without it the step would be made over something else.
 */
export type SyncOperation =
  | { kind: "command"; name: string; input: unknown }
  | ({ kind: "edit" } & Edit)
  | { kind: "undo" | "redo"; over: number | null }
  /** Undoes what agents changed for a comment. Asked with `state` granted only. */
  | { kind: "undo-comment"; commentId: CommentId; over: number | null };

/** True for a visible selected tab, "hidden" for a selected tab on a hidden page, false otherwise. */
export type SyncFocus = boolean | "hidden";

export type SyncClientMessage =
  /**
   * The first message. `schema`: the document format this build reads, which must be the host's, as
   * patches are for one format. `environment`: the one `document.id` and `resume` are from, `null`
   * on a first connection. `path` finds the document when the ID does not, as after a restart.
   * `resume`: the view this was, whose operations the host may still know, and the last change it
   * holds, `null` to get the whole document again. `focused`: the person looks at it. `editing`: it
   * asks to be the document's editor if there is none; it stays the one it was.
   */
  | {
      type: "hello";
      protocols: readonly number[];
      schema: number;
      features: readonly string[];
      environment: string | null;
      document: { id: string | null; path: string | null };
      resume: { view: string; generation: number; revision: number | null } | null;
      focused: boolean;
      editing: boolean;
    }
  /**
   * Asks for `operation`, once however often it is sent: `n` numbers the operations of the view, so
   * with it names this one. `base`: the last change the view held when it was made, and so what the
   * person had seen.
   */
  | { type: "operation"; generation: number; n: number; base: number; operation: SyncOperation }
  /**
   * The person began gesture `n`, or goes on with it: agents' writes wait, until operation `n`, its
   * `release` or `RESERVATION_MS` without either. Nothing answers.
   */
  | { type: "reserve"; generation: number; n: number }
  /** Gesture `n` was cancelled: there will be no operation `n`. */
  | { type: "release"; generation: number; n: number }
  /** Makes this view the document's editor, in place of the one there is. */
  | { type: "take-over" }
  | { type: "selection"; generation: number; nodeIds: readonly NodeId[] }
  | { type: "focus"; focused: SyncFocus }
  /** Answers the host's. */
  | { type: "beat" };

/**
 * One accepted change. `n`: the operation of this very view it is the result of, else `null`. What
 * others call their operations is not told.
 */
export type SyncChange = {
  revision: number;
  author: Author;
  patches: Patch[];
  n: number | null;
};

/** A view of the document, this one (`self`) or another. `view` numbers them, and is no secret. */
export type SyncViewer = { view: number; self: boolean; focused: boolean; nodeIds: NodeId[] };

/**
 * What the host knows of a document beside its text, whole each time something of it changed. `path`:
 * where its file is now. `unsaved`: a change is not on disk; `saveError`: why the last save failed,
 * until one goes well. `working`: the artboards agents work on. `comments`: those made since the file
 * was opened, and those something was done for (`CommentChanges`): nothing is known of the others.
 */
export type SyncState = {
  path: string;
  canUndo: boolean;
  canRedo: boolean;
  unsaved: boolean;
  saveError: string | null;
  working: { agent: string; nodeIds: NodeId[] }[];
  claims: CommentClaim[];
  comments: SyncCommentWork[];
};

/** `beforeOpen`: the file was opened with the comment in it, so what was done before is not known. */
export type SyncCommentWork = {
  id: CommentId;
  entries: number;
  olderDropped: boolean;
  beforeOpen: boolean;
};

/** Who edits the document: this view, another one with a link, or none (`SyncServerMessage`). */
export const SYNC_EDITORS = ["self", "other", "nobody"] as const;
export type SyncEditor = (typeof SYNC_EDITORS)[number];

/**
 * How long an agent's write waits for the person's gesture to end, and is then refused as `busy`:
 * well under what a client of the MCP waits for its call.
 */
export const AGENT_WAIT_MS = 5_000;
/** How long a gesture holds agents' writes after its last `reserve`: a view says so more often. */
export const RESERVATION_MS = 6_000;

/**
 * Why the host ends the connection. All are final but `unavailable`: it is stopping. `access-ended`:
 * the person's access was revoked or expired.
 */
export type SyncRefusalReason =
  | "unsupported-protocol"
  | "unsupported-schema"
  | "unknown-document"
  | "cannot-open"
  | "invalid-message"
  | "access-ended"
  | "unavailable";

/**
 * Why an operation was not made. Nothing changed, but for `uncertain`: the change may have been
 * made, or be in the file, so making it again could make it twice. `conflict`: someone else
 * changed the same thing after `base`. `stale`: an undo or a redo asked before a change of someone
 * else was seen, or a `base` too old to compare with. `expired-generation`: the file was read again
 * since. `operation-reused`: `n` named another operation. `not-editing`: another view is the
 * document's editor.
 */
export type SyncOutcomeReason =
  | "invalid-input"
  | "unknown-command"
  | "rejected"
  | "conflict"
  | "stale"
  | "expired-generation"
  | "nothing-to-undo"
  | "nothing-to-redo"
  | "unknown-comment"
  | "busy"
  | "save-failed"
  | "not-allowed"
  | "not-editing"
  | "operation-reused"
  | "too-large"
  | "unavailable"
  | "uncertain";

export type SyncOutcomeFailure = {
  ok: false;
  reason: SyncOutcomeReason;
  message: string;
  /** With `rejected`, the IDs the document has nothing for. */
  unknownIds?: string[];
  /** With `conflict`, for `undo-comment`: what changed again since, that undoing would take back. */
  conflicts?: UndoConflict[];
};

/**
 * `revision`: the change it made, `null` when it changed nothing. `output`: a command's, what
 * `undo-comment` undid (`UndoAuthorSuccess`), `null` for the rest.
 */
export type SyncOutcome =
  | { ok: true; revision: number | null; output: unknown }
  | SyncOutcomeFailure;

export type SyncServerMessage =
  /**
   * Answers `hello`. `features`: those granted, of the ones asked. `view`: the one resumed, or a new
   * one when it is not the one asked, whose operations are then unknown here. `revision`: every
   * change after it is sent. `resumed`: those between the one `resume` gave and it are too, right
   * after this; else the text has to be read.
   */
  | {
      type: "welcome";
      protocol: number;
      features: SyncFeature[];
      environment: string;
      document: string;
      generation: number;
      view: string;
      path: string;
      revision: number;
      resumed: boolean;
    }
  | { type: "change"; generation: number; change: SyncChange }
  /** Answers operation `n`, before or after its `change`. */
  | { type: "result"; n: number; outcome: SyncOutcome }
  /** The file was read again: another opening, whose text has to be read. As `welcome` for the rest. */
  | { type: "reopened"; generation: number; revision: number }
  | { type: "presence"; generation: number; views: SyncViewer[] }
  /** To a view granted `write`, after `welcome` and at each change. */
  | { type: "editor"; who: SyncEditor }
  /** To a view granted `state`: after `welcome` or `reopened`, and once something of it changed. */
  | { type: "state"; generation: number; state: SyncState }
  /** `revision`: the last change sent. */
  | { type: "beat"; generation: number; revision: number }
  /** The document was closed, for everyone. Nothing comes after. */
  | { type: "closed" }
  /** Nothing comes after. */
  | { type: "refused"; reason: SyncRefusalReason; message: string };

const MAX_NAMED = 100;
const MAX_ID_LENGTH = 200;
const MAX_PATH_LENGTH = 4096;
/** The most nodes a selection tells: more than a person picks one by one. */
export const MAX_SELECTED = 10_000;

const readString = (value: unknown, max: number) =>
  typeof value === "string" && value.length <= max ? value : undefined;
/** An ID of this protocol. */
const readIdText = (value: unknown) => readString(value, MAX_ID_LENGTH);
/** One of the document: the file format sets no limit to its length. */
const readNodeId = (value: unknown) => (typeof value === "string" ? value : undefined);
const isTextOrNull = (value: unknown, max: number): value is string | null =>
  value === null || readString(value, max) !== undefined;

/** Validates what a view sent. Never throws. */
export function parseSyncClientMessage(value: unknown): ParseResult<SyncClientMessage> {
  const message = readMessage(value);
  if (!message.ok) return message;
  const fields = message.value;
  switch (fields.type) {
    case "hello":
      return readHello(fields);
    case "operation": {
      const shape = exactKeys(fields, ["type", "generation", "n", "base", "operation"]);
      if (shape !== undefined) return shape;
      const { generation, n, base } = fields;
      if (!isId(generation) || !isId(n) || !isNonNegativeInteger(base)) {
        return invalid("operation: `generation`, `n` and `base` must be integers from 1, 1 and 0.");
      }
      const operation = readOperation(fields.operation);
      if (operation === undefined) return invalid("operation: `operation` is not an operation.");
      return valid({ type: "operation", generation, n, base, operation });
    }
    case "reserve":
    case "release": {
      const shape = exactKeys(fields, ["type", "generation", "n"]);
      if (shape !== undefined) return shape;
      const { type, generation, n } = fields;
      if (!isId(generation) || !isId(n)) return invalid(`${type}: not a generation and a number.`);
      return valid({ type, generation, n });
    }
    case "take-over":
      return exactKeys(fields, ["type"]) ?? valid({ type: "take-over" });
    case "selection": {
      const shape = exactKeys(fields, ["type", "generation", "nodeIds"]);
      if (shape !== undefined) return shape;
      const nodeIds = readList(fields.nodeIds, MAX_SELECTED, readNodeId);
      if (!isId(fields.generation) || nodeIds === undefined) {
        return invalid("selection: not a generation and a list of node IDs.");
      }
      return valid({ type: "selection", generation: fields.generation, nodeIds });
    }
    case "focus": {
      const shape = exactKeys(fields, ["type", "focused"]);
      if (shape !== undefined) return shape;
      if (typeof fields.focused !== "boolean" && fields.focused !== "hidden") {
        return invalid("focus: unknown focus state.");
      }
      return valid({ type: "focus", focused: fields.focused });
    }
    case "beat":
      return exactKeys(fields, ["type"]) ?? valid({ type: "beat" });
    default:
      return invalid(`Unknown message type ${describe(fields.type)}.`);
  }
}

function readHello(fields: Fields): ParseResult<SyncClientMessage> {
  // Only what every version has is read before the versions are compared: a later one may add fields.
  const protocols = readList(fields.protocols, MAX_NAMED, (one) => (isId(one) ? one : undefined));
  if (protocols === undefined) return invalid("hello: `protocols` is not a list of versions.");
  const common = protocols.some((protocol) => SYNC_PROTOCOLS.includes(protocol));
  const { schema, environment, document, resume, focused, editing } = fields;
  if (!common) {
    return valid({
      type: "hello",
      protocols,
      schema: 0,
      features: [],
      environment: null,
      document: { id: null, path: null },
      resume: null,
      focused: false,
      editing: false,
    });
  }
  const shape = exactKeys(fields, [
    "type",
    "protocols",
    "schema",
    "features",
    "environment",
    "document",
    "resume",
    "focused",
    "editing",
  ]);
  if (shape !== undefined) return shape;
  if (!isNonNegativeInteger(schema)) return invalid("hello: `schema` is not a version.");
  const features = readList(fields.features, MAX_NAMED, readIdText);
  if (features === undefined) return invalid("hello: `features` is not a list of names.");
  if (!isTextOrNull(environment, MAX_ID_LENGTH)) return invalid("hello: `environment` is no ID.");
  if (
    !isFields(document) ||
    exactKeys(document, ["id", "path"]) !== undefined ||
    !isTextOrNull(document.id, MAX_ID_LENGTH) ||
    !isTextOrNull(document.path, MAX_PATH_LENGTH)
  ) {
    return invalid("hello: `document` is not an ID and a path.");
  }
  if (typeof focused !== "boolean") return invalid("hello: `focused` is no boolean.");
  if (typeof editing !== "boolean") return invalid("hello: `editing` is no boolean.");
  const view = resume === null ? null : readResume(resume);
  if (view === undefined) return invalid("hello: `resume` is not a view.");
  return valid({
    type: "hello",
    protocols,
    schema,
    features,
    environment,
    document: { id: document.id, path: document.path },
    resume: view,
    focused,
    editing,
  });
}

function readResume(value: unknown) {
  if (!isFields(value) || exactKeys(value, ["view", "generation", "revision"]) !== undefined) {
    return undefined;
  }
  const { generation, revision } = value;
  const view = readIdText(value.view);
  if (view === undefined || !isId(generation)) return undefined;
  if (revision !== null && !isNonNegativeInteger(revision)) return undefined;
  return { view, generation, revision };
}

/** A command's name and input are only carried here: the host's registry checks them. */
function readOperation(value: unknown): SyncOperation | undefined {
  if (!isFields(value)) return undefined;
  if (value.kind === "undo" || value.kind === "redo") {
    const { over } = value;
    if (exactKeys(value, ["kind", "over"]) !== undefined) return undefined;
    return over === null || isId(over) ? { kind: value.kind, over } : undefined;
  }
  if (value.kind === "undo-comment") {
    const { over } = value;
    const commentId = readNodeId(value.commentId);
    if (exactKeys(value, ["kind", "commentId", "over"]) !== undefined) return undefined;
    if (commentId === undefined || (over !== null && !isId(over))) return undefined;
    return { kind: value.kind, commentId, over };
  }
  if (value.kind === "edit") return readEdit(value);
  const { kind, name, input } = value;
  if (kind !== "command" || typeof name !== "string") return undefined;
  if (exactKeys(value, ["kind", "name", "input"]) !== undefined) return undefined;
  return { kind, name, input };
}

function readEdit(value: Fields): SyncOperation | undefined {
  if (exactKeys(value, ["kind", "ids", "entry", "commands"]) !== undefined) return undefined;
  const { ids, entry } = value;
  if (typeof ids !== "string" || !EDIT_IDS.test(ids)) return undefined;
  if (entry !== "gesture" && entry !== "command" && entry !== "merged") return undefined;
  const commands = readList(value.commands, Infinity, readEditCommand);
  if (commands === undefined || commands.length === 0) return undefined;
  return { kind: "edit", ids, entry, commands };
}

function readEditCommand(value: unknown): EditCommand | undefined {
  if (!isFields(value)) return undefined;
  if (exactKeys(value, ["name", "input", "copied", "created"]) !== undefined) return undefined;
  const { name, input } = value;
  const copied = readList(value.copied, Infinity, readNodeId);
  const created = readList(value.created, Infinity, readNodeId);
  if (typeof name !== "string" || copied === undefined || created === undefined) return undefined;
  return { name, input, copied, created };
}

const REFUSALS: Readonly<Record<SyncRefusalReason, true>> = {
  "unsupported-protocol": true,
  "unsupported-schema": true,
  "unknown-document": true,
  "cannot-open": true,
  "invalid-message": true,
  "access-ended": true,
  unavailable: true,
};
const OUTCOMES: Readonly<Record<SyncOutcomeReason, true>> = {
  "invalid-input": true,
  "unknown-command": true,
  rejected: true,
  conflict: true,
  stale: true,
  "expired-generation": true,
  "nothing-to-undo": true,
  "nothing-to-redo": true,
  "unknown-comment": true,
  busy: true,
  "save-failed": true,
  "not-allowed": true,
  "not-editing": true,
  "operation-reused": true,
  "too-large": true,
  unavailable: true,
  uncertain: true,
};
const oneOf = <K extends string>(values: Readonly<Record<K, true>>, value: unknown): value is K =>
  typeof value === "string" && Object.hasOwn(values, value);

/** Validates what the host sent. Never throws. An outcome's output is left to `isOutputOf`. */
export function parseSyncServerMessage(value: unknown): ParseResult<SyncServerMessage> {
  const message = readMessage(value);
  if (!message.ok) return message;
  const fields = message.value;
  switch (fields.type) {
    case "welcome":
      return readWelcome(fields);
    case "change": {
      const shape = exactKeys(fields, ["type", "generation", "change"]);
      if (shape !== undefined) return shape;
      const change = readChange(fields.change);
      if (!isId(fields.generation) || change === undefined) {
        return invalid("change: not a generation and a change.");
      }
      return valid({ type: "change", generation: fields.generation, change });
    }
    case "result": {
      const shape = exactKeys(fields, ["type", "n", "outcome"]);
      if (shape !== undefined) return shape;
      const outcome = readOutcome(fields.outcome);
      if (!isId(fields.n) || outcome === undefined) {
        return invalid("result: not the number of an operation and its outcome.");
      }
      return valid({ type: "result", n: fields.n, outcome });
    }
    case "beat":
    case "reopened": {
      const shape = exactKeys(fields, ["type", "generation", "revision"]);
      if (shape !== undefined) return shape;
      const { type, generation, revision } = fields;
      if (!isId(generation) || !isNonNegativeInteger(revision)) {
        return invalid(`${type}: not a generation and a revision.`);
      }
      return valid({ type, generation, revision });
    }
    case "presence": {
      const shape = exactKeys(fields, ["type", "generation", "views"]);
      if (shape !== undefined) return shape;
      const views = readList(fields.views, Infinity, readViewer);
      if (!isId(fields.generation) || views === undefined) {
        return invalid("presence: not a generation and a list of views.");
      }
      return valid({ type: "presence", generation: fields.generation, views });
    }
    case "editor": {
      const shape = exactKeys(fields, ["type", "who"]);
      if (shape !== undefined) return shape;
      const who = SYNC_EDITORS.find((one) => one === fields.who);
      return who === undefined ? invalid("editor: unknown `who`.") : valid({ type: "editor", who });
    }
    case "state": {
      const shape = exactKeys(fields, ["type", "generation", "state"]);
      if (shape !== undefined) return shape;
      const state = readState(fields.state);
      if (!isId(fields.generation) || state === undefined) {
        return invalid("state: not a generation and a state.");
      }
      return valid({ type: "state", generation: fields.generation, state });
    }
    case "closed":
      return exactKeys(fields, ["type"]) ?? valid({ type: "closed" });
    case "refused": {
      const { reason } = fields;
      // Not its exact keys: a host of a later version says it does not speak ours with this too.
      if (typeof fields.message !== "string") return invalid("refused: `message` is no string.");
      if (!oneOf(REFUSALS, reason)) return invalid("refused: unknown `reason`.");
      return valid({ type: "refused", reason, message: fields.message });
    }
    default:
      return invalid(`Unknown message type ${describe(fields.type)}.`);
  }
}

function readWelcome(fields: Fields): ParseResult<SyncServerMessage> {
  const shape = exactKeys(fields, [
    "type",
    "protocol",
    "features",
    "environment",
    "document",
    "generation",
    "view",
    "path",
    "revision",
    "resumed",
  ]);
  if (shape !== undefined) return shape;
  const { protocol, generation, path, revision, resumed } = fields;
  const [environment, document, view] = [fields.environment, fields.document, fields.view].map(
    readIdText,
  );
  const features = readList(fields.features, MAX_NAMED, (one) =>
    isSyncFeature(one) ? one : undefined,
  );
  if (!isId(protocol) || !SYNC_PROTOCOLS.includes(protocol)) {
    return invalid("welcome: `protocol` is not one that was offered.");
  }
  if (features === undefined) return invalid("welcome: `features` is not a list of features.");
  if (environment === undefined || document === undefined || view === undefined) {
    return invalid("welcome: `environment`, `document` and `view` must be IDs.");
  }
  if (!isId(generation) || !isNonNegativeInteger(revision)) {
    return invalid("welcome: not a generation and a revision.");
  }
  if (typeof path !== "string") return invalid("welcome: `path` must be a string.");
  if (typeof resumed !== "boolean") return invalid("welcome: `resumed` must be a boolean.");
  return valid({
    type: "welcome",
    protocol,
    features,
    environment,
    document,
    generation,
    view,
    path,
    revision,
    resumed,
  });
}

function readChange(value: unknown): SyncChange | undefined {
  if (!isFields(value)) return undefined;
  if (exactKeys(value, ["revision", "author", "patches", "n"]) !== undefined) return undefined;
  const { revision, author, n } = value;
  // Each patch's value is checked as it is applied (`applyPatches`).
  const patches = readList(value.patches, Infinity, (one) => (isPatch(one) ? one : undefined));
  if (!isId(revision) || !isAuthor(author) || patches === undefined) return undefined;
  if (n !== null && !isId(n)) return undefined;
  return { revision, author: copyAuthor(author), patches, n };
}

function readViewer(value: unknown): SyncViewer | undefined {
  if (!isFields(value)) return undefined;
  if (exactKeys(value, ["view", "self", "focused", "nodeIds"]) !== undefined) return undefined;
  const { view, self, focused } = value;
  const nodeIds = readList(value.nodeIds, MAX_SELECTED, readNodeId);
  if (!isId(view) || typeof self !== "boolean" || typeof focused !== "boolean") return undefined;
  return nodeIds === undefined ? undefined : { view, self, focused, nodeIds };
}

function readState(value: unknown): SyncState | undefined {
  if (!isFields(value)) return undefined;
  const keys = [
    "path",
    "canUndo",
    "canRedo",
    "unsaved",
    "saveError",
    "working",
    "claims",
    "comments",
  ];
  if (exactKeys(value, keys) !== undefined) return undefined;
  const { path, canUndo, canRedo, unsaved, saveError } = value;
  if (typeof path !== "string" || typeof canUndo !== "boolean" || typeof canRedo !== "boolean") {
    return undefined;
  }
  if (typeof unsaved !== "boolean" || (saveError !== null && typeof saveError !== "string")) {
    return undefined;
  }
  const working = readList(value.working, Infinity, (one) => {
    if (!isFields(one) || exactKeys(one, ["agent", "nodeIds"]) !== undefined) return undefined;
    const { agent } = one;
    const nodeIds = readList(one.nodeIds, Infinity, readNodeId);
    return typeof agent !== "string" || nodeIds === undefined ? undefined : { agent, nodeIds };
  });
  const claims = readList(value.claims, Infinity, (one) => {
    if (!isFields(one) || exactKeys(one, ["commentId", "agent"]) !== undefined) return undefined;
    const { commentId, agent } = one;
    return typeof commentId !== "string" || typeof agent !== "string"
      ? undefined
      : { commentId, agent };
  });
  const comments = readList(value.comments, Infinity, readCommentWork);
  if (working === undefined || claims === undefined || comments === undefined) return undefined;
  return { path, canUndo, canRedo, unsaved, saveError, working, claims, comments };
}

function readCommentWork(value: unknown): SyncCommentWork | undefined {
  if (!isFields(value)) return undefined;
  if (exactKeys(value, ["id", "entries", "olderDropped", "beforeOpen"]) !== undefined) {
    return undefined;
  }
  const { id, entries, olderDropped, beforeOpen } = value;
  if (typeof id !== "string" || !isNonNegativeInteger(entries)) return undefined;
  if (typeof olderDropped !== "boolean" || typeof beforeOpen !== "boolean") return undefined;
  return { id, entries, olderDropped, beforeOpen };
}

function readOutcome(value: unknown): SyncOutcome | undefined {
  if (!isFields(value)) return undefined;
  if (value.ok === true) {
    if (exactKeys(value, ["ok", "revision", "output"]) !== undefined) return undefined;
    const { revision, output } = value;
    if (revision !== null && !isId(revision)) return undefined;
    return { ok: true, revision, output };
  }
  const { unknownIds, conflicts, ...rest } = value;
  if (exactKeys(rest, ["ok", "reason", "message"]) !== undefined) return undefined;
  const { ok, reason, message } = rest;
  if (ok !== false || !oneOf(OUTCOMES, reason) || typeof message !== "string") return undefined;
  const failure: SyncOutcomeFailure = { ok, reason, message };
  if (unknownIds !== undefined) {
    const ids = readList(unknownIds, Infinity, readNodeId);
    if (ids === undefined) return undefined;
    failure.unknownIds = ids;
  }
  if (conflicts !== undefined) {
    const found = readUndoConflicts(conflicts);
    if (found === undefined) return undefined;
    failure.conflicts = found;
  }
  return failure;
}

/** Whether the output of an accepted operation is one of its kind: only who asked knows which. */
export function isOutputOf(operation: SyncOperation, output: unknown): boolean {
  if (operation.kind === "undo-comment") return isUndoneWork(output);
  if (operation.kind !== "command") return output === null;
  return isCommandOutput(operation.name, output);
}

/** Validates the envelope of a snapshot. Its text is the caller's to open (`openDocument`). */
export function parseSyncSnapshot(value: unknown): ParseResult<SyncSnapshot> {
  if (!isFields(value)) return invalid("A snapshot must be an object.");
  const shape = exactKeys(value, ["environment", "document", "generation", "revision", "text"]);
  if (shape !== undefined) return shape;
  const { generation, revision, text } = value;
  const [environment, document] = [value.environment, value.document].map(readIdText);
  if (environment === undefined || document === undefined || typeof text !== "string") {
    return invalid("A snapshot needs an environment, a document and a text.");
  }
  if (!isId(generation) || !isNonNegativeInteger(revision)) {
    return invalid("A snapshot needs a generation and a revision.");
  }
  return valid({ environment, document, generation, revision, text });
}
