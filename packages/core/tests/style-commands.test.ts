import { describe, expect, test } from "bun:test";
import { serializeDocument, type StyleDiagnostic, validateDocument } from "../src/index.ts";
import { workspace } from "./helpers.ts";

function nodes() {
  const w = workspace();
  const pageId = w.page();
  const div = w.frame(pageId);
  const p = w.text(div, "hello");
  return { w, pageId, div, p };
}

type Declaration = { property: string; value: string | null };
type Output = { diagnostics: StyleDiagnostic[] };

function setStyles(
  w: ReturnType<typeof workspace>,
  nodeIds: string[],
  declarations: Declaration[],
) {
  return w.ok<Output>("setStyles", { nodeIds, declarations });
}

describe("a prefixed name beside its property (review of #213)", () => {
  const clip = "background-clip";
  const set = (declarations: { property: string; value: string | null }[]) => {
    const w = workspace();
    const id = w.frame(w.page());
    const { output } = w.ok<{ diagnostics: unknown[] }>("setStyles", {
      nodeIds: [id],
      declarations,
    });
    return { value: w.doc.nodes[id]?.styles[clip], refused: output.diagnostics.length };
  };

  test("the property removed, or set since by a shorthand, does not win over it", () => {
    const prefixed = { property: "-webkit-background-clip", value: "text" };
    expect(
      set([{ property: clip, value: "padding-box" }, { property: clip, value: null }, prefixed]),
    ).toEqual({ value: "text", refused: 0 });
    expect(
      set([{ property: clip, value: "text" }, { property: "background", value: "red" }, prefixed]),
    ).toEqual({ value: "text", refused: 0 });
    expect(set([{ property: clip, value: "padding-box" }, prefixed])).toEqual({
      value: "padding-box",
      refused: 1,
    });
  });
});

describe("setStyles", () => {
  test("`padding: 8px` then `padding-left: 0` keeps the left side at 0", () => {
    const { w, div } = nodes();
    const { patches, output } = setStyles(
      w,
      [div],
      [
        { property: "padding", value: "8px" },
        { property: "padding-left", value: "0" },
      ],
    );
    expect(output.diagnostics).toEqual([]);
    expect(w.doc.nodes[div]?.styles).toEqual({
      "padding-top": "8px",
      "padding-right": "8px",
      "padding-bottom": "8px",
      "padding-left": "0",
    });
    expect(patches).toHaveLength(4);
    expect(patches.every((patch) => patch.op === "add")).toBe(true);
  });

  test("merges: unmentioned styles stay, with no patch", () => {
    const { w, div } = nodes();
    setStyles(w, [div], [{ property: "color", value: "red" }]);
    const { patches } = setStyles(w, [div], [{ property: "width", value: "10px" }]);
    expect(patches).toEqual([
      { op: "add", path: ["nodes", div, "styles", "width"], value: "10px" },
    ]);
    expect(w.doc.nodes[div]?.styles).toEqual({ color: "red", width: "10px" });
  });

  test("updates a changed value, and emits nothing for a value already there", () => {
    const { w, div } = nodes();
    setStyles(w, [div], [{ property: "color", value: "red" }]);
    expect(setStyles(w, [div], [{ property: "color", value: "RED" }]).patches).toEqual([]);
    expect(setStyles(w, [div], [{ property: "color", value: "blue" }]).patches).toEqual([
      { op: "update", path: ["nodes", div, "styles", "color"], value: "blue" },
    ]);
  });

  test("`padding: null` removes the 4 sides, a longhand `null` removes itself", () => {
    const { w, div } = nodes();
    setStyles(
      w,
      [div],
      [
        { property: "padding", value: "1px 2px" },
        { property: "color", value: "red" },
      ],
    );
    const { patches } = setStyles(w, [div], [{ property: "padding", value: null }]);
    expect(patches.map((patch) => [patch.op, patch.path[3]])).toEqual([
      ["remove", "padding-bottom"],
      ["remove", "padding-left"],
      ["remove", "padding-right"],
      ["remove", "padding-top"],
    ]);
    setStyles(w, [div], [{ property: "color", value: null }]);
    expect(w.doc.nodes[div]?.styles).toEqual({});
  });

  test.each([
    ["margin", "1px", 4],
    ["inset", "0", 4],
    ["gap", "4px", 2],
    ["overflow", "hidden", 2],
    ["border", "1px solid red", 12],
    ["border-radius", "4px", 4],
    ["flex", "1", 3],
  ])("`%s: null` removes every longhand of the shorthand", (property, value, count) => {
    const { w, div } = nodes();
    setStyles(w, [div], [{ property, value }]);
    expect(Object.keys(w.doc.nodes[div]?.styles ?? {})).toHaveLength(count);
    const { patches } = setStyles(w, [div], [{ property, value: null }]);
    expect(patches).toHaveLength(count);
    expect(w.doc.nodes[div]?.styles).toEqual({});
  });

  test("removing an absent property emits nothing; an unsupported one gives a diagnostic", () => {
    const { w, div } = nodes();
    const { patches, output } = setStyles(
      w,
      [div],
      [
        { property: "width", value: null },
        { property: "border", value: null },
        { property: "float", value: null },
      ],
    );
    expect(patches).toEqual([]);
    expect(output.diagnostics).toEqual([
      {
        property: "float",
        value: null,
        reason: "unsupported-property",
        message: expect.stringContaining("float"),
      },
    ]);
  });

  test("applies the valid declarations and returns the rejected ones", () => {
    const { w, div } = nodes();
    const { output } = setStyles(
      w,
      [div],
      [
        { property: "color", value: "red" },
        { property: "width", value: "10pt" },
        { property: "float", value: "left" },
        { property: "display", value: "flex" },
      ],
    );
    expect(w.doc.nodes[div]?.styles).toEqual({ color: "red", display: "flex" });
    expect(output.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["width", "unsupported-unit"],
      ["float", "unsupported-property"],
    ]);
  });

  test("succeeds with zero patches when nothing is valid", () => {
    const { w, div } = nodes();
    const { patches, output } = setStyles(w, [div], [{ property: "width", value: "auto auto" }]);
    expect(patches).toEqual([]);
    expect(output.diagnostics).toHaveLength(1);
  });

  test("gives each node its own minimal patches", () => {
    const { w, div, p } = nodes();
    setStyles(w, [div], [{ property: "color", value: "red" }]);
    const { patches } = setStyles(
      w,
      [div, p, div],
      [
        { property: "color", value: "red" },
        { property: "opacity", value: "0.5" },
      ],
    );
    expect(patches).toEqual([
      { op: "add", path: ["nodes", div, "styles", "opacity"], value: "0.5" },
      { op: "add", path: ["nodes", p, "styles", "color"], value: "red" },
      { op: "add", path: ["nodes", p, "styles", "opacity"], value: "0.5" },
    ]);
  });

  test("applies a valid `var()` and reports an unknown or mismatched token", () => {
    const { w, div } = nodes();
    w.ok("setToken", { name: "--brand", type: "color", value: "#36f" });
    const { output } = setStyles(
      w,
      [div],
      [
        { property: "color", value: "var( --brand )" },
        { property: "outline-color", value: "var(--missing)" },
        { property: "width", value: "var(--brand)" },
      ],
    );
    expect(w.doc.nodes[div]?.styles).toEqual({ color: "var(--brand)" });
    expect(output.diagnostics.map(({ reason }) => reason)).toEqual([
      "unknown-token",
      "token-mismatch",
    ]);
  });

  test.each([
    ["empty node list", () => ({ nodeIds: [], declarations: [] }), "invalid-input", "empty"],
    [
      "unknown ID",
      (div: string) => ({ nodeIds: [div, "zz-z"], declarations: [] }),
      "rejected",
      "not a node",
    ],
    [
      "declarations not an array",
      (div: string) => ({ nodeIds: [div], declarations: {} }),
      "invalid-input",
      "array",
    ],
    [
      "declaration without value",
      (div: string) => ({ nodeIds: [div], declarations: [{ property: "color" }] }),
      "invalid-input",
      "value",
    ],
    [
      "numeric value",
      (div: string) => ({ nodeIds: [div], declarations: [{ property: "width", value: 4 }] }),
      "invalid-input",
      "value",
    ],
    [
      "extra key",
      (div: string) => ({
        nodeIds: [div],
        declarations: [{ property: "color", value: "red", important: true }],
      }),
      "invalid-input",
      "important",
    ],
    [
      "non-string property",
      (div: string) => ({ nodeIds: [div], declarations: [{ property: 1, value: "red" }] }),
      "invalid-input",
      "property",
    ],
  ] as const)("rejects: %s", (_, input, reason, message) => {
    const { w, div } = nodes();
    w.rejected("setStyles", input(div), reason, message);
  });
});

describe("setToken and deleteToken", () => {
  test("create, modify and delete a token: valid at each step, inverses restore the JSON", () => {
    // `workspace().ok` checks `validateDocument` and the inverse after each command.
    const { w } = nodes();
    const empty = serializeDocument(w.doc);
    const created = w.ok("setToken", { name: "--space", type: "dimension", value: "8PX" });
    expect(created.patches).toEqual([
      {
        op: "add",
        path: ["tokens", "items", "--space"],
        value: { type: "dimension", values: { default: "8px" } },
      },
    ]);
    const modified = w.ok("setToken", { name: "--space", type: "dimension", value: "12px" });
    expect(modified.patches).toEqual([
      { op: "update", path: ["tokens", "items", "--space", "values", "default"], value: "12px" },
    ]);
    expect(w.ok("setToken", { name: "--space", type: "dimension", value: "12px" }).patches).toEqual(
      [],
    );
    const deleted = w.ok("deleteToken", { name: "--space" });
    expect(deleted.patches).toEqual([{ op: "remove", path: ["tokens", "items", "--space"] }]);
    expect(serializeDocument(w.doc)).toBe(empty);
  });

  test("a token used by a style can change to a value that still fits it", () => {
    const { w, div } = nodes();
    w.ok("setToken", { name: "--w", type: "dimension", value: "1px" });
    setStyles(w, [div], [{ property: "width", value: "var(--w)" }]);
    w.ok("setToken", { name: "--w", type: "dimension", value: "50%" });
    expect(validateDocument(w.doc).ok).toBe(true);
  });

  test.each([
    ["invalid name", { name: "brand", type: "color", value: "red" }, "invalid-input", "name"],
    ["unknown type", { name: "--c", type: "size", value: "red" }, "invalid-input", "type"],
    ["invalid value", { name: "--c", type: "color", value: "10px" }, "invalid-input", "color"],
    [
      "partial `var()`",
      { name: "--c", type: "color", value: "var(--o, red)" },
      "invalid-input",
      "alias",
    ],
    [
      "unknown mode",
      { name: "--c", type: "color", value: "red", mode: 1 },
      "invalid-input",
      "mode",
    ],
    ["missing value", { name: "--c", type: "color" }, "invalid-input", "value"],
  ] as const)("setToken rejects: %s", (_, input, reason, message) => {
    nodes().w.rejected("setToken", input, reason, message);
  });

  test("setToken rejects a type change", () => {
    const { w } = nodes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.rejected("setToken", { name: "--c", type: "dimension", value: "4px" }, "rejected", "color");
  });

  test("setToken rejects a value that breaks a style using the token, and lists it", () => {
    const { w, div, p } = nodes();
    w.ok("setToken", { name: "--b", type: "dimension", value: "2px" });
    setStyles(
      w,
      [div, p],
      [
        { property: "border-top-width", value: "var(--b)" },
        { property: "width", value: "var(--b)" },
      ],
    );
    w.rejected(
      "setToken",
      { name: "--b", type: "dimension", value: "50%" },
      "rejected",
      `(\`${div}\`, \`border-top-width\`), (\`${p}\`, \`border-top-width\`)`,
    );
  });

  test("deleteToken rejects a token in use, and lists its references", () => {
    const { w, div } = nodes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    setStyles(
      w,
      [div],
      [
        { property: "color", value: "var(--c)" },
        { property: "border-top-color", value: "var(--c)" },
      ],
    );
    w.rejected(
      "deleteToken",
      { name: "--c" },
      "rejected",
      `(\`${div}\`, \`border-top-color\`), (\`${div}\`, \`color\`)`,
    );
  });

  test("a token inside a value is a reference: refused deleted, checked when set (#160)", () => {
    const { w, div, p } = nodes();
    w.ok("setToken", { name: "--s", type: "dimension", value: "8px" });
    w.ok("setToken", { name: "--base", type: "color", value: "red" });
    w.ok("setToken", { name: "--c", type: "color", value: "var(--base)" });
    setStyles(w, [div], [{ property: "width", value: "calc(var(--s) * 2)" }]);
    setStyles(w, [p], [{ property: "box-shadow", value: "0 1px var(--s) var(--c), 0 0 1px red" }]);
    w.rejected(
      "deleteToken",
      { name: "--s" },
      "rejected",
      `(\`${div}\`, \`width\`), (\`${p}\`, \`box-shadow\`)`,
    );
    w.rejected("deleteToken", { name: "--c" }, "rejected", `(\`${p}\`, \`box-shadow\`)`);
    // A blur is a length: `50%` fits the width, not the shadow. In one mode is enough.
    w.ok("addMode", { name: "dark" });
    w.rejected(
      "setToken",
      { name: "--s", type: "dimension", value: "50%", mode: "dark" },
      "rejected",
      `in mode \`dark\` is not valid for the styles that use it: (\`${p}\`, \`box-shadow\`)`,
    );
    w.ok("setToken", { name: "--s", type: "dimension", value: "1em", mode: "dark" });
  });

  test.each([
    ["unknown token", { name: "--nope" }, "rejected", "no token"],
    ["invalid name", { name: "nope" }, "invalid-input", "name"],
    ["extra key", { name: "--c", type: "color" }, "invalid-input", "type"],
  ] as const)("deleteToken rejects: %s", (_, input, reason, message) => {
    nodes().w.rejected("deleteToken", input, reason, message);
  });
});

describe("setStyles with `atomic`", () => {
  test("applies every declaration when all are accepted", () => {
    const { w, div } = nodes();
    const { output } = w.ok<Output>("setStyles", {
      nodeIds: [div],
      declarations: [
        { property: "padding-top", value: "4px" },
        { property: "padding-left", value: "8px" },
      ],
      atomic: true,
    });
    expect(output.diagnostics).toEqual([]);
    expect(w.doc.nodes[div]?.styles).toEqual({ "padding-top": "4px", "padding-left": "8px" });
  });

  test("rejects the whole call when one declaration is refused, with its message, and changes nothing", () => {
    const { w, div } = nodes();
    w.rejected(
      "setStyles",
      {
        nodeIds: [div],
        declarations: [
          { property: "padding-top", value: "4px" },
          { property: "padding-left", value: "4vw" },
        ],
        atomic: true,
      },
      "rejected",
      "`padding-left: 4vw`: `vw` is not supported",
    );
    w.rejected(
      "setStyles",
      { nodeIds: [div], declarations: [{ property: "cursor", value: null }], atomic: true },
      "rejected",
      "nothing to remove",
    );
    w.rejected(
      "setStyles",
      { nodeIds: [div], declarations: [{ property: "paddingTop", value: null }], atomic: true },
      "rejected",
      "did you mean `padding-top`? There is nothing to remove.",
    );
  });

  test("a fallback stored for an unknown token is kept, its warning returned (#124)", () => {
    const { w, div } = nodes();
    const { output } = w.ok<Output>("setStyles", {
      nodeIds: [div],
      declarations: [{ property: "color", value: "var(--missing, red)" }],
      atomic: true,
    });
    expect(output.diagnostics.map((one) => one.reason)).toEqual(["var-fallback-used"]);
    expect(w.doc.nodes[div]?.styles).toEqual({ color: "red" });
    // A refusal beside it still refuses the whole call.
    w.rejected(
      "setStyles",
      {
        nodeIds: [div],
        declarations: [
          { property: "color", value: "var(--missing, blue)" },
          { property: "padding-left", value: "4vw" },
        ],
        atomic: true,
      },
      "rejected",
      "`padding-left: 4vw`",
    );
    expect(w.doc.nodes[div]?.styles).toEqual({ color: "red" });
  });

  test("a fallback `white-space` no node keeps is not said to be stored; one a Text keeps is (#124)", () => {
    const { w, div, p } = nodes();
    const declarations = [{ property: "white-space", value: "var(--nope, pre)" }];
    const dropped = w.ok<Output>("setStyles", { nodeIds: [div], declarations });
    expect(dropped.output.diagnostics.map((one) => one.reason)).toEqual(["unsupported-value"]);
    const kept = w.ok<Output>("setStyles", { nodeIds: [div, p], declarations });
    expect(kept.output.diagnostics.map((one) => one.reason).toSorted()).toEqual([
      "unsupported-value",
      "var-fallback-used",
    ]);
    expect(w.doc.nodes[p]?.styles["white-space"]).toBe("pre");
  });

  test("without it, or with `false`, the accepted declarations still apply", () => {
    const { w, div } = nodes();
    const { output } = w.ok<Output>("setStyles", {
      nodeIds: [div],
      declarations: [
        { property: "padding-top", value: "4px" },
        { property: "padding-left", value: "4vw" },
      ],
      atomic: false,
    });
    expect(output.diagnostics.map((one) => one.property)).toEqual(["padding-left"]);
    expect(w.doc.nodes[div]?.styles).toEqual({ "padding-top": "4px" });
  });

  test("`atomic` must be a boolean", () => {
    const { w, div } = nodes();
    w.rejected(
      "setStyles",
      { nodeIds: [div], declarations: [], atomic: "yes" },
      "invalid-input",
      "atomic",
    );
    // Explicit `null` is no absent option: it does not fall back to partial application.
    w.rejected(
      "setStyles",
      {
        nodeIds: [div],
        declarations: [
          { property: "width", value: "10px" },
          { property: "height", value: "10vw" },
        ],
        atomic: null,
      },
      "invalid-input",
      "atomic",
    );
  });
});

describe("renameToken", () => {
  test("renames the token and every reference in one command; the inverse restores both", () => {
    const { w, div, p } = nodes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("setToken", { name: "--other", type: "color", value: "blue" });
    setStyles(
      w,
      [div, p],
      [
        { property: "color", value: "var(--c)" },
        { property: "background-color", value: "var(--other)" },
      ],
    );
    setStyles(w, [div], [{ property: "border-top-color", value: "VAR( --c )" }]);
    // `workspace().ok` checks the document is valid and that the inverse restores it.
    const { patches } = w.ok("renameToken", { name: "--c", newName: "--brand" });
    expect(patches[0]).toEqual({
      op: "add",
      path: ["tokens", "items", "--brand"],
      value: { type: "color", values: { default: "red" } },
    });
    expect(patches.at(-1)).toEqual({ op: "remove", path: ["tokens", "items", "--c"] });
    expect(w.doc.tokens.items["--c"]).toBeUndefined();
    expect(w.doc.nodes[div]?.styles).toMatchObject({
      color: "var(--brand)",
      "border-top-color": "var(--brand)",
      "background-color": "var(--other)",
    });
    expect(w.doc.nodes[p]?.styles).toMatchObject({
      color: "var(--brand)",
      "background-color": "var(--other)",
    });
  });

  test("rewrites the name wherever a value holds it, and no other (#160)", () => {
    const { w, div, p } = nodes();
    for (const name of ["--s", "--s2"]) {
      w.ok("setToken", { name, type: "dimension", value: "8px" });
    }
    const value = "calc(var(--s) + var(--s2) + max(var(--s), 1px))";
    setStyles(w, [div], [{ property: "width", value }]);
    w.ok("setTextStyles", {
      nodeId: p,
      start: 0,
      end: 1,
      declarations: [{ property: "letter-spacing", value: "calc(var(--s) / 4)" }],
    });
    w.ok("renameToken", { name: "--s", newName: "--gap" });
    expect(w.doc.nodes[div]?.styles.width).toBe(
      "calc(var(--gap) + var(--s2) + max(var(--gap),1px))",
    );
    expect(w.doc.nodes[p]).toMatchObject({
      ranges: [{ styles: { "letter-spacing": "calc(var(--gap)/4)" } }],
    });
  });

  test("the same name changes nothing", () => {
    const { w } = nodes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    expect(w.ok("renameToken", { name: "--c", newName: "--c" }).patches).toEqual([]);
  });

  test.each([
    ["unknown token", { name: "--nope", newName: "--x" }, "rejected", "no token `--nope`"],
    ["name taken", { name: "--c", newName: "--d" }, "rejected", "already exists"],
    ["invalid new name", { name: "--c", newName: "brand" }, "invalid-input", "`newName`"],
    ["invalid name", { name: "c", newName: "--x" }, "invalid-input", "`name`"],
    ["missing new name", { name: "--c" }, "invalid-input", "newName"],
    ["extra key", { name: "--c", newName: "--x", type: "color" }, "invalid-input", "type"],
  ] as const)("rejects, the document unchanged: %s", (_, input, reason, message) => {
    const { w, div } = nodes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("setToken", { name: "--d", type: "color", value: "blue" });
    setStyles(w, [div], [{ property: "color", value: "var(--c)" }]);
    w.rejected("renameToken", input, reason, message);
  });
});
