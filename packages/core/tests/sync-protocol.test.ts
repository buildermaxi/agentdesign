import { describe, expect, test } from "bun:test";
import {
  fontPath,
  HOST_LISTS,
  hostListPath,
  imagePath,
  libraryImagePath,
  missingImagesPath,
  parseHostResource,
  parseSyncClientMessage,
  parseSyncResource,
  parseSyncServerMessage,
  parseSyncSnapshot,
  readMissingImages,
  snapshotPath,
  thumbnailPath,
} from "../src/index.ts";

/** A document may name its nodes as long as it likes. */
const LONG_ID = `1-${"a".repeat(300)}`;
const HASH = "ab".repeat(32);
const human = { kind: "human" };

const HELLO = {
  type: "hello",
  protocols: [2],
  schema: 1,
  features: ["write", "later"],
  environment: null,
  document: { id: null, path: "/a.opendesign" },
  resume: { view: "v", generation: 1, revision: null },
  focused: true,
  editing: true,
};
const COMMAND = { kind: "command", name: "setText", input: { any: 1 } };
const EDIT_COMMAND = { name: "deleteNodes", input: {}, copied: ["a"], created: ["1-abcdef1"] };
const EDIT = { kind: "edit", ids: "abcdef1", entry: "gesture", commands: [EDIT_COMMAND] };
const OPERATION = { type: "operation", generation: 1, n: 1, base: 0, operation: COMMAND };
const WELCOME = {
  type: "welcome",
  protocol: 2,
  features: ["write"],
  environment: "e",
  document: "d",
  generation: 1,
  view: "v",
  path: "/a.opendesign",
  revision: 0,
  resumed: false,
};
const PATCHES = [
  { op: "add", path: ["a", 0], value: 1 },
  { op: "remove", path: ["a"] },
];
const CHANGE = {
  type: "change",
  generation: 1,
  change: { revision: 1, author: { kind: "agent", id: "a" }, patches: PATCHES, n: null },
};
const change = (fields: object) => ({ ...CHANGE, change: { ...CHANGE.change, ...fields } });
const result = (outcome: object) => ({ type: "result", n: 1, outcome });
const VIEWS = [{ view: 1, self: true, focused: false, nodeIds: ["a", LONG_ID] }];

const STATE = {
  path: "/a.opendesign",
  canUndo: true,
  canRedo: false,
  unsaved: true,
  saveError: "No space left.",
  working: [{ agent: "a", nodeIds: ["a", LONG_ID] }],
  claims: [{ commentId: "c", agent: "a" }],
  comments: [{ id: "c", entries: 2, olderDropped: false, beforeOpen: true }],
};
const state = (fields: object) => ({
  type: "state",
  generation: 1,
  state: { ...STATE, ...fields },
});

const FROM_VIEW: Record<string, unknown>[] = [
  HELLO,
  { ...HELLO, resume: null, environment: "e" },
  OPERATION,
  { ...OPERATION, operation: { kind: "undo", over: null } },
  { ...OPERATION, operation: { kind: "redo", over: 3 } },
  { ...OPERATION, operation: { kind: "undo-comment", commentId: LONG_ID, over: 3 } },
  { ...OPERATION, operation: EDIT },
  { type: "reserve", generation: 1, n: 1 },
  { type: "release", generation: 1, n: 1 },
  { type: "take-over" },
  { type: "selection", generation: 1, nodeIds: ["a", LONG_ID] },
  { type: "focus", focused: false },
  { type: "focus", focused: "hidden" },
  { type: "beat" },
];
const FROM_HOST: Record<string, unknown>[] = [
  WELCOME,
  CHANGE,
  { ...CHANGE, change: { ...CHANGE.change, author: human, n: 3 } },
  { type: "result", n: 1, outcome: { ok: true, revision: 1, output: {} } },
  { type: "result", n: 1, outcome: { ok: true, revision: null, output: null } },
  {
    type: "result",
    n: 1,
    outcome: { ok: false, reason: "rejected", message: "", unknownIds: ["a", LONG_ID] },
  },
  {
    type: "result",
    n: 1,
    outcome: {
      ok: false,
      reason: "rejected",
      message: "",
      conflicts: [{ kind: "node", id: LONG_ID, by: [human, { kind: "agent", id: "a" }] }],
    },
  },
  { type: "reopened", generation: 2, revision: 0 },
  { type: "presence", generation: 1, views: VIEWS },
  { type: "editor", who: "other" },
  state({}),
  state({ saveError: null, working: [], claims: [], comments: [] }),
  { type: "beat", generation: 1, revision: 4 },
  { type: "closed" },
  { type: "refused", reason: "cannot-open", message: "No." },
];

describe.each([
  ["a view", parseSyncClientMessage, FROM_VIEW],
  ["a host", parseSyncServerMessage, FROM_HOST],
] as const)("the messages of %s", (_who, parse, messages) => {
  test("are read as they were sent", () => {
    for (const message of messages) {
      const travelled: unknown = JSON.parse(JSON.stringify(message));
      expect(parse(travelled)).toEqual({ ok: true, value: message } as never);
    }
  });

  test("are refused with a field missing, of another type, or, but for a last word, one more", () => {
    for (const message of messages) {
      for (const key of Object.keys(message)) {
        const { [key]: _gone, ...rest } = message;
        expect([message.type, key, parse(rest).ok]).toEqual([message.type, key, false]);
        for (const wrong of [undefined, -1, 0.5, [[]], { x: 1 }]) {
          const changed = parse({ ...message, [key]: wrong });
          expect([message.type, key, wrong, changed.ok]).toEqual([message.type, key, wrong, false]);
        }
      }
      if (message.type !== "refused") expect(parse({ ...message, more: 1 }).ok).toBe(false);
    }
    for (const value of [null, undefined, "hello", 3, [], [HELLO], { type: "nope" }, new Map()]) {
      expect(parse(value).ok).toBe(false);
    }
  });
});

describe("inside the messages", () => {
  test.each([
    ["an operation of no kind", { ...OPERATION, operation: { kind: "other" } }],
    ["a step with an input", { ...OPERATION, operation: { kind: "undo", over: null, input: 1 } }],
    ["a step over nothing said", { ...OPERATION, operation: { kind: "undo" } }],
    ["an undo for no comment", { ...OPERATION, operation: { kind: "undo-comment", over: null } }],
    ["an edit with no command", { ...OPERATION, operation: { ...EDIT, commands: [] } }],
    ["an edit of no entry", { ...OPERATION, operation: { ...EDIT, entry: "other" } }],
    ["an edit whose IDs are anyone's", { ...OPERATION, operation: { ...EDIT, ids: "a" } }],
    ["an edit whose IDs are no IDs", { ...OPERATION, operation: { ...EDIT, ids: "__proto__" } }],
    [
      "an edit with half a command",
      { ...OPERATION, operation: { ...EDIT, commands: [{ name: "x", input: 1, copied: [] }] } },
    ],
    ["a gesture with no number", { type: "reserve", generation: 1, n: 0 }],
    ["a command with no input", { ...OPERATION, operation: { kind: "command", name: "x" } }],
    ["the operation 0", { ...OPERATION, n: 0 }],
    ["an unknown focus state", { type: "focus", focused: "background" }],
    ["a selection of another thing", { type: "selection", generation: 1, nodeIds: [1] }],
    ["too many nodes", { type: "selection", generation: 1, nodeIds: Array(10_001).fill("a") }],
    ["a document with no path", { ...HELLO, document: { id: null } }],
    ["a view with no revision", { ...HELLO, resume: { view: "v", generation: 1 } }],
  ])("a view's: %s is refused", (_name, message) => {
    expect(parseSyncClientMessage(message).ok).toBe(false);
  });

  test.each([
    ["the change 0", change({ revision: 0 })],
    ["a patch with no path", change({ patches: [{ op: "remove", path: [] }] })],
    ["a patch with no value", change({ patches: [{ op: "add", path: ["a"] }] })],
    ["another author", change({ author: { kind: "robot" } })],
    ["an unknown reason", result({ ok: false, reason: "toString", message: "" })],
    ["an outcome with no output", result({ ok: true, revision: 1 })],
    [
      "a conflict with nobody known",
      result({
        ok: false,
        reason: "rejected",
        message: "",
        conflicts: [{ kind: "node", id: "a" }],
      }),
    ],
    ["an editor nobody is", { type: "editor", who: "me" }],
    ["a feature nobody has", { ...WELCOME, features: ["fly"] }],
    ["a protocol nobody offered", { ...WELCOME, protocol: 1 }],
    ["a state with something missing", state({ canUndo: undefined })],
    ["a state with something more", state({ other: 1 })],
    ["the mark of nobody", state({ working: [{ nodeIds: [] }] })],
    ["a claim on nothing", state({ claims: [{ agent: "a" }] })],
    [
      "less than no change for a comment",
      state({ comments: [{ ...STATE.comments[0], entries: -1 }] }),
    ],
    ["a view with no number", { type: "presence", generation: 1, views: [{ self: true }] }],
  ])("a host's: %s is refused", (_name, message) => {
    expect(parseSyncServerMessage(message).ok).toBe(false);
  });

  test("a `hello` of another version is read whatever else it says: it has to be answered", () => {
    expect(parseSyncClientMessage({ type: "hello", protocols: [7], who: "knows" })).toMatchObject({
      ok: true,
      value: { protocols: [7] },
    });
    expect(parseSyncClientMessage({ type: "hello", protocols: [7, 2], who: "knows" }).ok).toBe(
      false,
    );
  });
});

test("the address of a resource says what it is, and nothing else is one", () => {
  const scope = { environment: "e", document: "d-1", generation: 2, view: "v-1" };
  const { environment: _environment, ...asked } = scope;
  expect(parseSyncResource(snapshotPath(scope))).toEqual({ ...asked, kind: "snapshot" });
  expect(parseSyncResource(imagePath(scope, HASH))).toEqual({
    ...asked,
    kind: "image",
    hash: HASH,
  });
  expect(parseSyncResource(missingImagesPath(scope))).toEqual({ ...asked, kind: "missing-images" });
  const path = snapshotPath(scope);
  for (const target of [
    "",
    "/sync",
    path.replace("?view=v-1", ""),
    `${path}&more=1`,
    path.replace("/2/", "/0/"),
    path.replace("d-1", "../d-1"),
    path.replace("d-1", "%2e%2e"),
    imagePath(scope, "abc"),
    imagePath(scope, HASH.toUpperCase()),
    `http://127.0.0.1${path}`,
  ]) {
    expect([target, parseSyncResource(target)]).toEqual([target, undefined]);
  }
});

test("the address of what a host lists says which list, or which of its files", () => {
  for (const list of HOST_LISTS) {
    expect(parseHostResource(hostListPath(list))).toEqual({ list, hash: null });
  }
  expect(parseHostResource(thumbnailPath(HASH))).toEqual({ list: "files", hash: HASH });
  expect(parseHostResource(fontPath(HASH))).toEqual({ list: "fonts", hash: HASH });
  expect(parseHostResource(libraryImagePath(HASH))).toEqual({ list: "library", hash: HASH });
  for (const target of [
    "/sync",
    "/sync/other",
    "/sync/files/",
    "/sync/files?x=1",
    thumbnailPath("abc"),
    `${fontPath(HASH)}/more`,
    fontPath(HASH.toUpperCase()),
  ]) {
    expect([target, parseHostResource(target)]).toEqual([target, undefined]);
  }
});

test("a list of missing images is one of hashes", () => {
  expect(readMissingImages([HASH])).toEqual([HASH]);
  for (const value of [null, {}, ["abc"], [HASH, 1]]) {
    expect(readMissingImages(value)).toBeUndefined();
  }
});

test("a snapshot is refused unless it is whole", () => {
  const whole = { environment: "e", document: "d", generation: 1, revision: 0, text: "{}" };
  expect(parseSyncSnapshot(whole)).toEqual({ ok: true, value: whole });
  for (const key of Object.keys(whole)) {
    expect(parseSyncSnapshot({ ...whole, [key]: null }).ok).toBe(false);
  }
  expect(parseSyncSnapshot({ ...whole, more: 1 }).ok).toBe(false);
  expect(parseSyncSnapshot(null).ok).toBe(false);
});
