import { expect, test } from "bun:test";
import { isCommandOutput, isUndoneWork, readUndoConflicts } from "../src/command-output.ts";

const human = { kind: "human" };

test("what a command gives must have the shape of its output", () => {
  const CLAMPED = { reason: "index-clamped", message: "m", index: 5, used: 2 };
  const MOVED = {
    moved: [{ id: "2-a", parent: "1-a", index: 0 }],
    affectedParents: [{ id: "1-a", childCount: 1, children: ["2-a"] }],
  };
  const COPY = { sourceId: "2-a", id: "5-a", named: [{ sourceId: "3-a", id: "6-a" }] };
  const accepted: [string, unknown][] = [
    ["createPage", { pageId: "1-a" }],
    ["createNode", { nodeId: "2-a" }],
    ["createArtboard", { nodeId: "2-a" }],
    ["createArtboard", { nodeId: "2-a", diagnostics: [] }],
    [
      "createArtboard",
      {
        nodeId: "2-a",
        diagnostics: [
          { property: "width", value: "1px", reason: "unsupported-property", message: "no" },
        ],
      },
    ],
    ["deleteNodes", { deleted: ["2-a", "3-a"], deletedCount: 7 }],
    ["moveNodes", { moved: [], affectedParents: [] }],
    ["moveNodes", MOVED],
    ["moveNodes", { ...MOVED, childrenCut: true }],
    ["setNodeProps", {}],
    ["setText", {}],
    ["setImageSource", {}],
    ["setToken", {}],
    ["deleteToken", {}],
    ["renamePage", {}],
    ["deletePage", { deletedCount: 2 }],
    ["deletePage", { deletedCount: 0 }],
    ["movePage", {}],
    ["setTokens", {}],
    ["duplicateNodes", { nodeIds: ["5-a", "6-a"], copies: [] }],
    ["duplicateNodes", { nodeIds: ["5-a"], copies: [COPY], namedCut: true }],
    ["createVariants", { nodeIds: ["5-a"], copies: [COPY] }],
    ["createVariants", { nodeIds: ["5-a"], copies: [COPY], namedCut: true }],
    // In a batch, each diagnostic names its update.
    [
      "setStyles",
      {
        diagnostics: [
          { property: "x", value: "y", reason: "invalid-value", message: "m", update: 3 },
        ],
      },
    ],
    [
      "setText",
      {
        diagnostics: [{ reason: "converted-element", message: "m", tag: "x", update: 0 }],
      },
    ],
    // An `index` past the end is said (#129).
    ["moveNodes", { ...MOVED, diagnostics: [CLAMPED] }],
    ["movePage", { diagnostics: [CLAMPED] }],
    ["createNode", { nodeId: "2-a", diagnostics: [CLAMPED] }],
    ["duplicateNodes", { nodeIds: ["5-a"], copies: [], diagnostics: [CLAMPED] }],
    [
      "insertHtml",
      {
        nodeIds: ["4-a"],
        named: [],
        copies: [],
        diagnostics: [CLAMPED, { reason: "unsupported-element", message: "no", tag: "svg" }],
      },
    ],
    ["addComment", { commentId: "8-a" }],
    ["replyToComment", { replyId: "9-a" }],
    ["resolveComment", {}],
    ["deleteComment", {}],
    [
      "insertHtml",
      {
        nodeIds: ["7-a"],
        named: [],
        copies: [],
        deleted: ["2-a"],
        deletedCount: 3,
        diagnostics: [
          {
            reason: "unknown-clone",
            message: "no",
            tag: "od-clone",
            attribute: "node",
            value: "x",
          },
          { reason: "clone-text-ambiguous", message: "no", tag: "od-clone" },
          { reason: "clone-text-unknown", message: "no", tag: "od-text" },
          {
            reason: "clone-text-ambiguous-name",
            message: "no",
            tag: "od-text",
            attribute: "name",
            value: "Line",
          },
        ],
      },
    ],
    [
      "setStyles",
      {
        diagnostics: [
          { property: "float", value: "left", reason: "unsupported-property", message: "no" },
          { property: "color", value: null, reason: "invalid-value", message: "no" },
        ],
      },
    ],
    [
      "insertHtml",
      {
        nodeIds: ["4-a"],
        named: [
          { id: "4-a", name: "Card" },
          { id: "6-a", name: "Card" },
        ],
        copies: [],
        namedCut: true,
        diagnostics: [
          { reason: "unsupported-element", message: "no", tag: "svg" },
          {
            reason: "unsupported-image-source",
            message: "no",
            tag: "img",
            attribute: "src",
            value: "https://example.com/a.png",
          },
          { reason: "unsupported-unit", message: "no", tag: "div", property: "width" },
        ],
      },
    ],
    [
      "setSvg",
      {
        diagnostics: [
          { reason: "unsupported-text", message: "no", tag: "#text", value: "x" },
          {
            reason: "unsupported-reference",
            message: "no",
            tag: "use",
            attribute: "href",
            value: "https://x",
          },
        ],
      },
    ],
  ];
  for (const [name, output] of accepted) {
    expect([name, isCommandOutput(name, output)]).toEqual([name, true]);
  }
  const rejected: [string, unknown][] = [
    ["createPage", null],
    ["createPage", {}],
    ["createPage", { pageId: 1 }],
    ["createPage", { pageId: "1-a", extra: true }],
    ["createArtboard", { nodeId: "2-a", diagnostics: null }],
    [
      "createArtboard",
      { nodeId: "2-a", diagnostics: [{ property: "x", value: "y", reason: "r", message: "m" }] },
    ],
    ["deleteNodes", { deleted: "2-a", deletedCount: 1 }],
    ["deleteNodes", { deleted: ["2-a"] }],
    ["deleteNodes", { deleted: ["2-a"], deletedCount: -1 }],
    ["deleteNodes", { deleted: ["2-a"], deletedCount: 1.5 }],
    ["setText", { surprise: 1 }],
    ["setStyles", { diagnostics: [null] }],
    ["setStyles", { diagnostics: [{ property: "x", value: 1, reason: "r", message: "m" }] }],
    ["insertHtml", { nodeIds: [1], named: [], copies: [], diagnostics: [] }],
    ["insertHtml", { nodeIds: [], named: [], copies: [], diagnostics: [], deleted: "2-a" }],
    [
      "insertHtml",
      {
        nodeIds: [],
        named: [],
        copies: [],
        diagnostics: [],
        deleted: ["2-a"],
        deletedCount: "3",
      },
    ],
    // A replacement gives both, or neither: one alone is not an output of insertHtml.
    ["insertHtml", { nodeIds: [], named: [], copies: [], diagnostics: [], deleted: ["2-a"] }],
    ["insertHtml", { nodeIds: [], named: [], copies: [], diagnostics: [], deletedCount: 3 }],
    [
      "insertHtml",
      {
        nodeIds: [],
        named: [],
        copies: [],
        diagnostics: [{ reason: "no-such", message: "m", tag: "x" }],
      },
    ],
    // `named` is always there, a list of `{ id, name }`; `namedCut` is only ever `true`.
    ["insertHtml", { nodeIds: [], copies: [], diagnostics: [] }],
    ["insertHtml", { nodeIds: [], named: {}, copies: [], diagnostics: [] }],
    ["insertHtml", { nodeIds: [], named: [{ id: "2-a" }], copies: [], diagnostics: [] }],
    ["insertHtml", { nodeIds: [], named: [{ id: "2-a", name: 3 }], copies: [], diagnostics: [] }],
    [
      "insertHtml",
      { nodeIds: [], named: [{ id: "2-a", name: "A", x: 1 }], copies: [], diagnostics: [] },
    ],
    ["insertHtml", { nodeIds: [], named: [], copies: [], namedCut: false, diagnostics: [] }],
    ["renamePage", { pageId: "1-a" }],
    ["deletePage", {}],
    ["deletePage", { deleted: ["2-a"] }],
    ["deletePage", { deletedCount: null }],
    ["movePage", { index: 0 }],
    ["duplicateNodes", { nodeIds: "5-a" }],
    ["duplicateNodes", {}],
    ["duplicateNodes", { nodeIds: ["5-a"] }],
    ["createVariants", { nodeIds: ["5-a"], copies: [{ ...COPY, named: ["6-a"] }] }],
    ["createVariants", { nodeIds: ["5-a"], copies: [{ ...COPY, sourceId: 2 }] }],
    ["createVariants", { nodeIds: ["5-a"], copies: [], namedCut: false }],
    ["insertHtml", { nodeIds: [], named: [], diagnostics: [] }],
    [
      "setStyles",
      {
        diagnostics: [
          { property: "x", value: "y", reason: "invalid-value", message: "m", update: -1 },
        ],
      },
    ],
    [
      "setTextStyles",
      {
        diagnostics: [
          { property: "x", value: "y", reason: "invalid-value", message: "m", update: 0 },
        ],
      },
    ],
    ["moveNodes", { ...MOVED, diagnostics: [{ ...CLAMPED, used: -1 }] }],
    ["moveNodes", { ...MOVED, diagnostics: [{ ...CLAMPED, tag: "div" }] }],
    ["moveNodes", {}],
    ["moveNodes", { ...MOVED, childrenCut: false }],
    ["moveNodes", { ...MOVED, moved: [{ id: "2-a", parent: "1-a", index: -1 }] }],
    ["moveNodes", { ...MOVED, affectedParents: [{ id: "1-a", children: ["2-a"] }] }],
    ["moveNodes", { ...MOVED, affectedParents: [{ id: "1-a", childCount: 1, children: [2] }] }],
    ["movePage", { diagnostics: [{ reason: "unsupported-element", message: "m", tag: "x" }] }],
    ["setStyles", { diagnostics: [CLAMPED] }],
    // `setSvg` gives the sanitizer's diagnostics only: no other reason, no `property`.
    ["setSvg", { diagnostics: [{ reason: "invalid-flag", message: "m", tag: "svg" }] }],
    [
      "setSvg",
      { diagnostics: [{ reason: "unsupported-element", message: "m", tag: "g", property: "x" }] },
    ],
    // Reasons are those the commands give.
    ["setStyles", { diagnostics: [{ property: "x", value: null, reason: "r", message: "m" }] }],
    [
      "insertHtml",
      {
        nodeIds: [],
        named: [],
        copies: [],
        diagnostics: [{ reason: "dropped-element", message: "m", tag: "a" }],
      },
    ],
    // Sparse arrays, and arrays whose own methods were replaced.
    ["deleteNodes", { deleted: Array.from({ length: 2 }).fill("2-a", 1), deletedCount: 2 }],
    [
      "deleteNodes",
      { deleted: Object.assign(["2-a"], { every: () => true, 1: 5 }), deletedCount: 2 },
    ],
    ["noSuchCommand", {}],
  ];
  for (const [name, output] of rejected) {
    expect(isCommandOutput(name, output)).toBe(false);
  }
  // An array whose own `every` is not a function is still read, without throwing.
  const deleted = Object.assign(["2-a"], { every: 1 });
  expect(isCommandOutput("deleteNodes", { deleted, deletedCount: 1 })).toBe(true);
});

test("the work undone says what it changed, in a list that may be cut", () => {
  const done = { entries: 0, changes: [], changeCount: 0, olderDropped: false };
  const change = { kind: "node", id: "1-a", change: "removed" };
  for (const output of [
    done,
    {
      entries: 3,
      changes: [
        change,
        { kind: "page", id: "2-a", change: "restored" },
        { kind: "token", id: "--ink", change: "changed" },
        { kind: "comment", id: "3-a", change: "removed" },
        { kind: "modes", change: "changed" },
        { kind: "notes", change: "removed" },
        { kind: "document", change: "changed" },
      ],
      changeCount: 44,
      olderDropped: true,
    },
  ]) {
    expect(isUndoneWork(output)).toBe(true);
  }
  for (const bad of [
    null,
    { ...done, entries: -1 },
    { ...done, entries: 1.5 },
    { ...done, olderDropped: "no" },
    { ...done, patches: [] },
    { ...done, changes: [{ kind: "node", change: "removed" }] },
    { ...done, changes: [{ kind: "modes", id: "x", change: "changed" }] },
    { ...done, changes: [{ kind: "notes", id: "x", change: "changed" }] },
    { ...done, changes: [{ ...change, change: "moved" }] },
    { ...done, changes: [{ ...change, kind: "relation" }] },
    { ...done, changeCount: -1 },
    { entries: 1, changes: [], olderDropped: false },
  ]) {
    expect(isUndoneWork(bad)).toBe(false);
  }
});

test("the conflicts that kept a work from being undone name what changed since, and who did it", () => {
  const conflicts = [
    { kind: "node", id: "1-a", by: [human, { kind: "agent", id: "b" }] },
    { kind: "modes", by: [] },
  ];
  expect<unknown>(readUndoConflicts(conflicts)).toEqual(conflicts);
  for (const bad of [
    null,
    {},
    [{ kind: "node", id: "1-a" }],
    [{ kind: "node", id: "1-a", by: [{ kind: "x" }] }],
    [{ kind: "node", by: [human] }],
  ]) {
    expect(readUndoConflicts(bad)).toBeUndefined();
  }
});
