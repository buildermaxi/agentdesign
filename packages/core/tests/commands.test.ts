import { describe, expect, test } from "bun:test";
import {
  COMMAND_NAMES,
  computeCommand,
  createDocument,
  createIdGenerator,
  executeCommand,
  getChildren,
  getPages,
  type Patch,
  serializeDocument,
} from "../src/index.ts";
import { ASSETS, SVG_ICONS } from "../src/testing.ts";
import { cloneDocument, deepFreeze, workspace } from "./helpers.ts";

describe("createIdGenerator", () => {
  test("hands out `<base-36 counter>-<suffix>` from 1, without duplicates", () => {
    const ids = createIdGenerator("k3x");
    const doc = createDocument();
    const seen = Array.from({ length: 40 }, () => ids.next(doc));
    expect(seen.slice(0, 3)).toEqual(["1-k3x", "2-k3x", "3-k3x"]);
    expect(seen[35]).toBe("10-k3x");
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of seen) expect(id).toMatch(/^[0-9a-z]+-k3x$/);
  });

  test("skips IDs already used by a page or a node", () => {
    const doc = createDocument();
    doc.pages["1-s"] = { name: "P", sortKey: "a0" };
    doc.nodes["2-s"] = {
      type: "Frame",
      name: "F",
      tag: "div",
      styles: {},
      hidden: false,
      locked: false,
    };
    expect(createIdGenerator("s").next(doc)).toBe("3-s");
  });

  test("is deterministic for the same suffix and calls", () => {
    const doc = createDocument();
    const a = createIdGenerator("z");
    const b = createIdGenerator("z");
    expect([a.next(doc), a.next(doc)]).toEqual([b.next(doc), b.next(doc)]);
  });

  test.each(["", "A", "a-b", "é", " a"])("refuses the suffix %p", (suffix) => {
    expect(() => createIdGenerator(suffix)).toThrow(TypeError);
  });
});

describe("executeCommand", () => {
  test("rejects an unknown command without touching the document", () => {
    const w = workspace();
    w.page();
    for (const name of ["nope", "toString", "constructor", "__proto__", ""]) {
      w.rejected(name, { name: "x" }, "unknown-command");
    }
  });

  // Each case is wrapped in an array: `test.each` spreads array cases into arguments.
  test.each([
    [null],
    ["name"],
    [42],
    [[]],
    [new Map([["name", "x"]])],
    [{ name: 3 }],
    [{ name: "x", extra: true }],
    [{}],
  ] as unknown[][])("rejects the invalid input %p", (input) => {
    const w = workspace();
    w.page();
    w.rejected("createPage", input, "invalid-input");
  });

  test("rejects a missing input", () => {
    const w = workspace();
    w.rejected("createPage", undefined, "invalid-input");
  });

  test("rejects an input whose fields cannot be read", () => {
    const w = workspace();
    const hostile = {
      get name(): string {
        throw new Error("trap");
      },
    };
    w.rejected("createPage", hostile, "invalid-input");
  });

  test("computes every command's patches on a deeply frozen document", () => {
    const w = workspace();
    const pageId = w.page();
    const div = w.frame(pageId);
    const p = w.text(div, "hello");
    const span = w.frame(div, "span");
    const image = w.image(div);
    const icon = w.svg(div);
    const second = w.page("Second");
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("addMode", { name: "dark" });
    const { commentId } = w.ok<{ commentId: string }>("addComment", {
      nodeId: p,
      text: "Hi",
    }).output;
    const inputs: Record<string, unknown> = {
      createPage: { name: "Two" },
      renamePage: { pageId, name: "Renamed" },
      deletePage: { pageId },
      movePage: { pageId: second, index: 0 },
      createNode: { parent: div, index: 1, type: "Frame", tag: "section", name: "S" },
      createArtboard: { pageId, name: "Board", width: 390, height: 844 },
      deleteNodes: { nodeIds: [div] },
      moveNodes: { nodeIds: [span, p], parent: div, index: 0 },
      setArtboardPositions: { positions: [{ nodeId: div, x: 10, y: -20 }] },
      duplicateNodes: { nodeIds: [div, p] },
      createVariants: { artboardId: div, count: 2, names: ["A", "B"] },
      setNodeProps: { nodeIds: [div, p], name: "N", hidden: true, locked: true },
      setTag: { nodeId: div, tag: "section" },
      setText: { nodeId: p, text: "bye" },
      setTextStyles: {
        nodeId: p,
        start: 0,
        end: 1,
        declarations: [{ property: "font-weight", value: "700" }],
      },
      setImageSource: { nodeId: image, src: ASSETS[1] },
      setSvg: { nodeId: icon, markup: SVG_ICONS.fill },
      setStyles: { nodeIds: [div], declarations: [{ property: "padding", value: "8px" }] },
      setToken: { name: "--d", type: "dimension", value: "4px" },
      setTokens: {
        tokens: [
          { name: "--d", type: "dimension", value: "4px" },
          { name: "--c", type: "color", value: "blue", mode: "dark" },
        ],
      },
      deleteToken: { name: "--c" },
      renameToken: { name: "--c", newName: "--e" },
      addMode: { name: "brand" },
      renameMode: { name: "dark", newName: "night" },
      deleteMode: { name: "dark" },
      moveMode: { name: "dark", index: 0 },
      insertHtml: { replace: p, html: `<span>x</span><od-clone node="${span}"></od-clone>` },
      addComment: { nodeId: div, text: "Tighter?" },
      replyToComment: { commentId, text: "Yes" },
      resolveComment: { commentId },
      deleteComment: { commentId },
      setNotes: { text: "Calm." },
    };
    expect(Object.keys(inputs).toSorted()).toEqual(COMMAND_NAMES.toSorted());

    const frozen = deepFreeze(cloneDocument(w.doc));
    for (const name of COMMAND_NAMES) {
      const signed = { author: { kind: "human" } as const, time: 0 };
      const computed = computeCommand(frozen, name, inputs[name], {
        ids: createIdGenerator("f"),
        ...signed,
      });
      expect(computed).toMatchObject({ ok: true });
      if (!computed.ok) continue;
      expect(computed.patches.length).toBeGreaterThan(0);
      const live = cloneDocument(w.doc);
      const executed = executeCommand(live, name, inputs[name], {
        ids: createIdGenerator("f"),
        ...signed,
      });
      expect(executed).toMatchObject({ ok: true, patches: computed.patches });
    }
    expect(serializeDocument(frozen)).toBe(serializeDocument(w.doc));
  });
});

describe("createPage", () => {
  test("adds pages after the existing ones, with a single `add` patch", () => {
    const w = workspace();
    const first = w.page("One");
    const { output, patches } = w.ok<{ pageId: string }>("createPage", { name: "Two" });
    expect(output.pageId).not.toBe(first);
    expect(patches).toEqual([
      { op: "add", path: ["pages", output.pageId], value: expect.any(Object) },
    ]);
    expect(getPages(w.doc)).toEqual([first, output.pageId]);
  });

  test.each(["", "a\nb", "\u0000"])("rejects the name %p", (name) => {
    workspace().rejected("createPage", { name }, "invalid-input", "name");
  });
});

/** Patches touching anything other than `id`'s own entries. */
function patchesOutside(patches: readonly Patch[], ids: readonly string[]): Patch[] {
  return patches.filter((patch) => !ids.includes(patch.path[1] as string));
}

function withChildren() {
  const w = workspace();
  const pageId = w.page();
  const parent = w.frame(pageId);
  const children = [w.frame(parent), w.frame(parent), w.frame(parent)];
  return { w, parent, children };
}

describe("createNode", () => {
  test.each([
    [0, 0],
    [1, 1],
    [3, 3],
    [undefined, 3],
  ])("inserts at index %p", (index, position) => {
    const { w, parent, children } = withChildren();
    const input = {
      parent,
      type: "Frame",
      tag: "div",
      name: "New",
      ...(index === undefined ? {} : { index }),
    };
    const { output, patches } = w.ok<{ nodeId: string }>("createNode", input);
    const expected = [...children];
    expected.splice(position, 0, output.nodeId);
    expect(getChildren(w.doc, parent)).toEqual(expected);
    expect(patches.map((patch) => [patch.op, patch.path])).toEqual([
      ["add", ["nodes", output.nodeId]],
      ["add", ["relations", output.nodeId]],
    ]);
    expect(patchesOutside(patches, [output.nodeId])).toEqual([]);
  });

  test("creates a node with empty styles, not hidden, not locked", () => {
    const { w, parent } = withChildren();
    const { output } = w.ok<{ nodeId: string }>("createNode", {
      parent,
      type: "Frame",
      tag: "section",
      name: "Card",
    });
    expect(w.doc.nodes[output.nodeId]).toEqual({
      type: "Frame",
      name: "Card",
      tag: "section",
      styles: {},
      hidden: false,
      locked: false,
    });
  });

  test("normalizes the text of a Text node for its tag, keeping its line breaks", () => {
    const { w, parent } = withChildren();
    const block = w.text(parent, "  a \n b ", "p");
    const inline = w.text(parent, "  a \n b ", "span");
    expect(w.doc.nodes[block]).toMatchObject({ type: "Text", text: "a\nb" });
    expect(w.doc.nodes[inline]).toMatchObject({ type: "Text", text: " a\nb " });
  });

  test("creates an artboard directly under a page", () => {
    const w = workspace();
    const pageId = w.page();
    const board = w.frame(pageId, "main");
    expect(getChildren(w.doc, pageId)).toEqual([board]);
  });

  const base = { type: "Frame", tag: "div", name: "N" };
  const rejections: [string, (ids: Ids) => unknown, string, string][] = [
    ["unknown parent", () => ({ ...base, parent: "zz-z" }), "rejected", "not a page or a node"],
    ["Text parent", (ids) => ({ ...base, parent: ids.text }), "rejected", "not a Frame"],
    [
      "nesting rule (div under p)",
      (ids) => ({ ...base, parent: ids.p }),
      "rejected",
      "inside a `p`",
    ],
    ["unknown tag", (ids) => ({ ...base, parent: ids.div, tag: "table" }), "invalid-input", "tag"],
    ["empty name", (ids) => ({ ...base, parent: ids.div, name: "" }), "invalid-input", "name"],
    [
      "control in name",
      (ids) => ({ ...base, parent: ids.div, name: "a\tb" }),
      "invalid-input",
      "name",
    ],
    [
      "negative index",
      (ids) => ({ ...base, parent: ids.div, index: -1 }),
      "invalid-input",
      "index",
    ],
    [
      "fractional index",
      (ids) => ({ ...base, parent: ids.div, index: 0.5 }),
      "invalid-input",
      "index",
    ],
    [
      "unknown type",
      (ids) => ({ ...base, parent: ids.div, type: "Icon" }),
      "invalid-input",
      "type",
    ],
    [
      "an Svg, which only insertHtml creates",
      (ids) => ({ ...base, parent: ids.div, type: "Svg", tag: "svg" }),
      "invalid-input",
      "insertHtml",
    ],
    [
      "svg on a Frame",
      (ids) => ({ ...base, parent: ids.div, tag: "svg" }),
      "invalid-input",
      "Svg node only",
    ],
    [
      "Text without text",
      (ids) => ({ ...base, parent: ids.div, type: "Text" }),
      "invalid-input",
      "text",
    ],
    [
      "Frame with text",
      (ids) => ({ ...base, parent: ids.div, text: "x" }),
      "invalid-input",
      "text",
    ],
    ["missing parent", () => ({ ...base }), "invalid-input", "parent"],
    [
      "styles given",
      (ids) => ({ ...base, parent: ids.div, styles: {} }),
      "invalid-input",
      "styles",
    ],
  ];

  type Ids = { div: string; p: string; text: string };

  test.each(rejections)("rejects: %s", (_, input, reason, message) => {
    const w = workspace();
    const pageId = w.page();
    const div = w.frame(pageId);
    w.frame(div);
    w.frame(div);
    w.frame(div);
    // `div` has 4 children: index 4 is the end, past it is the end too (#129).
    const p = w.frame(div, "p");
    const text = w.text(p, "t", "span");
    w.rejected("createNode", input({ div, p, text }), reason, message);
  });
});
