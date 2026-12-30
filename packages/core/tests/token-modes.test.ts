import { describe, expect, test } from "bun:test";
import {
  canonicalJson,
  createSession,
  documentInMode,
  type Document,
  exportHtml,
  exportRenderPage,
  type JsonValue,
  openDocument,
  resolveStyleValue,
  resolveToken,
  serializeDocument,
  type StyleDiagnostic,
  type Tokens,
  validateDocument,
  SCHEMA_VERSION,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

const FIXTURE = new URL("./fixtures/before-modes.opendesign", import.meta.url);

/** A page with a frame and a text, and the modes `light` (first) and `dark`. */
function twoModes() {
  const w = workspace();
  const pageId = w.page();
  const div = w.frame(pageId);
  const p = w.text(div, "hello");
  w.ok("addMode", { name: "dark" });
  w.ok("renameMode", { name: "default", newName: "light" });
  return { w, pageId, div, p };
}

function values(w: ReturnType<typeof workspace>, name: string): Record<string, string> | undefined {
  return w.doc.tokens.items[name]?.values;
}

describe("modes", () => {
  test("a file written before modes needs no change for them: only schema 6's comments are added", async () => {
    // Schema 5 files opened unchanged with modes (#63); schema 6 (#65) adds an empty `comments`,
    // and 7 (rich text, #72) changes nothing.
    const text = await Bun.file(FIXTURE).text();
    const opened = openDocument(text);
    expect(opened).toMatchObject({ ok: true, migratedFrom: 5 });
    if (!opened.ok) return;
    expect(opened.document.tokens.modes).toEqual(["default"]);
    const expected = { ...(JSON.parse(text) as Document), schema: SCHEMA_VERSION, comments: {} };
    // And 12 (#170) drops the type's names, all an import gave then: "Amount", "Cancel" and "Send"
    // were chosen, though they are the text of their node.
    const defaults = new Set(["Frame", "Text"]);
    for (const node of Object.values(expected.nodes)) {
      if (defaults.has(node.name ?? "")) delete node.name;
    }
    expect(serializeDocument(opened.document)).toBe(
      canonicalJson(expected as unknown as JsonValue),
    );
  });

  test("addMode appends a mode where every token takes its value in the first mode", () => {
    const w = workspace();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("setToken", { name: "--d", type: "color", value: "var(--c)" });
    const { patches } = w.ok("addMode", { name: "Brand B" });
    expect(w.doc.tokens.modes).toEqual(["default", "Brand B"]);
    expect(values(w, "--c")).toEqual({ default: "red", "Brand B": "red" });
    expect(values(w, "--d")).toEqual({ default: "var(--c)", "Brand B": "var(--c)" });
    expect(patches).toHaveLength(3);
  });

  test.each([
    ["taken", { name: "default" }, "rejected", "already exists"],
    ["empty", { name: "" }, "invalid-input", "mode name"],
    ["spaces at an end", { name: "dark " }, "invalid-input", "mode name"],
    ["forbidden key", { name: "constructor" }, "invalid-input", "mode name"],
    ["too long", { name: "x".repeat(65) }, "invalid-input", "mode name"],
    ["not a string", { name: 1 }, "invalid-input", "mode name"],
    ["extra key", { name: "dark", index: 0 }, "invalid-input", "index"],
  ] as const)("addMode rejects: %s", (_, input, reason, message) => {
    workspace().rejected("addMode", input, reason, message);
  });

  test("renameMode keeps the mode's place and every value in it", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("setToken", { name: "--c", type: "color", value: "black", mode: "dark" });
    w.ok("renameMode", { name: "dark", newName: "night" });
    expect(w.doc.tokens.modes).toEqual(["light", "night"]);
    expect(values(w, "--c")).toEqual({ light: "red", night: "black" });
    expect(w.ok("renameMode", { name: "night", newName: "night" }).patches).toEqual([]);
  });

  test.each([
    ["unknown mode", { name: "dim", newName: "x" }, "rejected", "no mode `dim`"],
    ["taken name", { name: "dark", newName: "light" }, "rejected", "already exists"],
    ["invalid name", { name: "dark", newName: "" }, "invalid-input", "newName"],
  ] as const)("renameMode rejects: %s", (_, input, reason, message) => {
    twoModes().w.rejected("renameMode", input, reason, message);
  });

  test("deleteMode removes every value in it, and its undo restores them all", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("setToken", { name: "--d", type: "dimension", value: "4px" });
    w.ok("setToken", { name: "--c", type: "color", value: "black", mode: "dark" });
    w.ok("setToken", { name: "--d", type: "dimension", value: "8px", mode: "dark" });
    const before = serializeDocument(w.doc);
    const session = createSession({ document: w.doc, sessionSuffix: "u" });
    const deleted = session.execute("deleteMode", { name: "dark" }, { author: HUMAN, time: 0 });
    expect(deleted.ok).toBe(true);
    expect(w.doc.tokens.modes).toEqual(["light"]);
    expect(values(w, "--c")).toEqual({ light: "red" });
    expect(validateDocument(w.doc).ok).toBe(true);
    // One history entry: one undo brings back the mode and both values.
    expect(session.undo().ok).toBe(true);
    expect(serializeDocument(w.doc)).toBe(before);
    expect(values(w, "--d")).toEqual({ light: "4px", dark: "8px" });
  });

  test("the first mode cannot be deleted; moved after another, it can", () => {
    const { w } = twoModes();
    w.rejected("deleteMode", { name: "light" }, "rejected", "first mode");
    w.ok("moveMode", { name: "dark", index: 0 });
    expect(w.doc.tokens.modes).toEqual(["dark", "light"]);
    w.ok("deleteMode", { name: "light" });
    expect(w.doc.tokens.modes).toEqual(["dark"]);
  });

  test("moveMode counts `index` among the other modes", () => {
    const { w } = twoModes();
    w.ok("addMode", { name: "brand" });
    w.ok("moveMode", { name: "light", index: 2 });
    expect(w.doc.tokens.modes).toEqual(["dark", "brand", "light"]);
    expect(w.ok("moveMode", { name: "light", index: 2 }).patches).toEqual([]);
    // Past the end is the end, as for pages (#129).
    expect(w.ok("moveMode", { name: "dark", index: 3 }).output).toEqual({
      diagnostics: [
        {
          reason: "index-clamped",
          index: 3,
          used: 2,
          message:
            "`index` 3 is past the end (there are 2 other modes): placed at the end, index 2.",
        },
      ],
    });
    expect(w.doc.tokens.modes).toEqual(["brand", "light", "dark"]);
    w.rejected("moveMode", { name: "dim", index: 0 }, "rejected", "no mode");
    w.rejected("moveMode", { name: "light", index: -1 }, "invalid-input", "index");
    // Without an index, nothing moves: `index` is required, even present as `undefined`.
    w.rejected("moveMode", { name: "light", index: undefined }, "invalid-input", "index");
    w.rejected("moveMode", { name: "light" }, "invalid-input", "index");
  });
});

describe("setToken in modes", () => {
  test("without a mode: a new token gets its value in every mode, an existing one in the first", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    expect(values(w, "--c")).toEqual({ light: "red", dark: "red" });
    w.ok("setToken", { name: "--c", type: "color", value: "blue" });
    expect(values(w, "--c")).toEqual({ light: "blue", dark: "red" });
  });

  test("with a mode: that mode only; a new token still gets it in every mode", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--c", type: "color", value: "red", mode: "dark" });
    expect(values(w, "--c")).toEqual({ light: "red", dark: "red" });
    const { patches } = w.ok("setToken", {
      name: "--c",
      type: "color",
      value: "#000",
      mode: "dark",
    });
    expect(patches).toEqual([
      { op: "update", path: ["tokens", "items", "--c", "values", "dark"], value: "#000" },
    ]);
    expect(values(w, "--c")).toEqual({ light: "red", dark: "#000" });
  });

  test("rejects a mode the document does not have, naming its modes", () => {
    const { w } = twoModes();
    w.rejected(
      "setToken",
      { name: "--c", type: "color", value: "red", mode: "dim" },
      "rejected",
      "There is no mode `dim`: the modes are `light`, `dark`.",
    );
    w.rejected("setToken", { name: "--c", type: "color", value: "red", mode: "" }, "invalid-input");
  });

  test("a style valid in one mode and not in another is refused, naming the mode", () => {
    const { w, div } = twoModes();
    w.ok("setToken", { name: "--w", type: "dimension", value: "1px" });
    w.ok("setStyles", {
      nodeIds: [div],
      declarations: [{ property: "border-top-width", value: "var(--w)" }],
    });
    // The token change: refused, the document unchanged.
    w.rejected(
      "setToken",
      { name: "--w", type: "dimension", value: "50%", mode: "dark" },
      "rejected",
      `\`--w: 50%\` in mode \`dark\` is not valid for the styles that use it: (\`${div}\`, \`border-top-width\`).`,
    );
    // The style: a token whose value fits in `light` only.
    w.ok("setToken", { name: "--x", type: "dimension", value: "2px" });
    w.ok("setToken", { name: "--x", type: "dimension", value: "50%", mode: "dark" });
    const { output } = w.ok<{ diagnostics: StyleDiagnostic[] }>("setStyles", {
      nodeIds: [div],
      declarations: [{ property: "border-top-width", value: "var(--x)" }],
    });
    expect(output.diagnostics).toEqual([
      expect.objectContaining({
        reason: "token-mismatch",
        message:
          "`border-top-width: var(--x)`: in mode `dark`, the value of `--x`, `50%`, is not valid " +
          "for `border-top-width`.",
      }),
    ]);
    expect(w.doc.nodes[div]?.styles["border-top-width"]).toBe("var(--w)");
  });
});

test("`border-top` keeps its tokens: each mode gives its own width and color (#119)", () => {
  const { w, div } = twoModes();
  w.ok("setToken", { name: "--w", type: "dimension", value: "1px" });
  w.ok("setToken", { name: "--w", type: "dimension", value: "3px", mode: "dark" });
  w.ok("setToken", { name: "--line", type: "color", value: "#eee" });
  w.ok("setToken", { name: "--line", type: "color", value: "#333", mode: "dark" });
  const { output } = w.ok<{ diagnostics: StyleDiagnostic[] }>("setStyles", {
    nodeIds: [div],
    style: "border-top: var(--w) solid var(--line)",
  });
  expect(output.diagnostics).toEqual([]);
  const read = (mode: string) =>
    ["width", "style", "color"].map((kind) => {
      const property = `border-top-${kind}`;
      const value = w.doc.nodes[div]?.styles[property] as string;
      return resolveStyleValue(property, value, w.doc.tokens, mode);
    });
  expect(read("light")).toEqual(["1px", "solid", "#eee"]);
  expect(read("dark")).toEqual(["3px", "solid", "#333"]);
  // A value that would not fit there any more is refused, the style that uses it named.
  w.rejected(
    "setToken",
    { name: "--w", type: "dimension", value: "50%", mode: "dark" },
    "rejected",
    `(\`${div}\`, \`border-top-width\`)`,
  );
});

describe("aliases", () => {
  test("a token points to another of its type, per mode, and resolves through it", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--white", type: "color", value: "#fff" });
    w.ok("setToken", { name: "--black", type: "color", value: "#000" });
    w.ok("setToken", { name: "--bg", type: "color", value: "VAR( --white )" });
    w.ok("setToken", { name: "--bg", type: "color", value: "var(--black)", mode: "dark" });
    w.ok("setToken", { name: "--surface", type: "color", value: "var(--bg)" });
    expect(values(w, "--bg")).toEqual({ light: "var(--white)", dark: "var(--black)" });
    expect(resolveToken(w.doc.tokens, "--surface")).toEqual({ ok: true, value: "#fff" });
    expect(resolveToken(w.doc.tokens, "--surface", "light")).toEqual({ ok: true, value: "#fff" });
    expect(resolveToken(w.doc.tokens, "--surface", "dark")).toEqual({ ok: true, value: "#000" });
  });

  test.each([
    ["an unknown token", "var(--nope)", "`--c` points to `--nope`, which does not exist."],
    ["itself", "var(--c)", "`--c` cannot point to itself."],
    ["another type", "var(--w)", "`--c` is a color token: it cannot point to `--w`, a dimension"],
  ])("refuses an alias of %s, the document unchanged", (_, value, message) => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("setToken", { name: "--w", type: "dimension", value: "1px" });
    w.rejected("setToken", { name: "--c", type: "color", value }, "rejected", message);
  });

  test("refuses a loop of aliases, in the mode where it would close", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--a", type: "color", value: "red" });
    w.ok("setToken", { name: "--b", type: "color", value: "var(--a)" });
    w.ok("setToken", { name: "--c", type: "color", value: "blue" });
    w.ok("setToken", { name: "--c", type: "color", value: "var(--b)", mode: "dark" });
    w.rejected(
      "setToken",
      { name: "--a", type: "color", value: "var(--c)", mode: "dark" },
      "rejected",
      "In mode `dark`, aliases go round in a loop: `--a` → `--c` → `--b` → `--a`.",
    );
    // In `light`, `--c` is a literal: no loop there.
    w.ok("setToken", { name: "--a", type: "color", value: "var(--c)", mode: "light" });
  });

  test("refuses partial or fallback `var()` as invalid input", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--a", type: "color", value: "red" });
    w.rejected(
      "setToken",
      { name: "--b", type: "color", value: "var(--a, red)" },
      "invalid-input",
      "whole value",
    );
    w.rejected(
      "setToken",
      { name: "--w", type: "dimension", value: "calc(var(--a) * 2)" },
      "invalid-input",
      "whole value",
    );
  });

  test("a change reaching a style through an alias is checked against that style", () => {
    const { w, div } = twoModes();
    w.ok("setToken", { name: "--base", type: "dimension", value: "1px" });
    w.ok("setToken", { name: "--border", type: "dimension", value: "var(--base)" });
    w.ok("setStyles", {
      nodeIds: [div],
      declarations: [{ property: "border-top-width", value: "var(--border)" }],
    });
    w.rejected(
      "setToken",
      { name: "--base", type: "dimension", value: "50%" },
      "rejected",
      `(\`${div}\`, \`border-top-width\`)`,
    );
  });

  test("deleting or retyping a token others point to is refused with the list", () => {
    const { w, div } = twoModes();
    w.ok("setToken", { name: "--a", type: "color", value: "red" });
    w.ok("setToken", { name: "--b", type: "color", value: "blue" });
    w.ok("setToken", { name: "--b", type: "color", value: "var(--a)", mode: "dark" });
    w.ok("setStyles", { nodeIds: [div], declarations: [{ property: "color", value: "var(--a)" }] });
    w.rejected(
      "deleteToken",
      { name: "--a" },
      "rejected",
      `\`--a\` is still used by: (\`${div}\`, \`color\`); the tokens \`--b\` (mode \`dark\`).`,
    );
    w.rejected(
      "setToken",
      { name: "--a", type: "dimension", value: "1px" },
      "rejected",
      "Tokens point to it: `--b` (mode `dark`).",
    );
    w.ok("setStyles", { nodeIds: [div], declarations: [{ property: "color", value: null }] });
    w.rejected("deleteToken", { name: "--a" }, "rejected", "the tokens `--b` (mode `dark`)");
  });

  test("renameToken rewrites the aliases of the old name in every mode", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--a", type: "color", value: "red" });
    w.ok("setToken", { name: "--b", type: "color", value: "var(--a)" });
    w.ok("setToken", { name: "--c", type: "color", value: "red" });
    w.ok("setToken", { name: "--c", type: "color", value: "var(--a)", mode: "dark" });
    w.ok("renameToken", { name: "--a", newName: "--z" });
    expect(values(w, "--b")).toEqual({ light: "var(--z)", dark: "var(--z)" });
    expect(values(w, "--c")).toEqual({ light: "red", dark: "var(--z)" });
  });

  test("a new mode copies the aliases of the first, and resolves as it does", () => {
    const { w } = twoModes();
    w.ok("setToken", { name: "--a", type: "color", value: "red" });
    w.ok("setToken", { name: "--b", type: "color", value: "var(--a)" });
    w.ok("addMode", { name: "brand" });
    expect(resolveToken(w.doc.tokens, "--b", "brand")).toEqual({ ok: true, value: "red" });
  });
});

describe("resolveToken", () => {
  const tokens: Tokens = {
    modes: ["light", "dark"],
    items: {
      "--a": { type: "color", values: { light: "var(--b)", dark: "#000" } },
      "--b": { type: "color", values: { light: "var(--a)", dark: "var(--a)" } },
      "--c": { type: "color", values: { light: "var(--gone)", dark: "#fff" } },
    },
  };

  test("follows aliases in the mode asked, the first by default", () => {
    expect(resolveToken(tokens, "--b", "dark")).toEqual({ ok: true, value: "#000" });
    expect(resolveToken(tokens, "--c", "dark")).toEqual({ ok: true, value: "#fff" });
  });

  test("reports a loop, a missing target and an unknown mode, never looping", () => {
    expect(resolveToken(tokens, "--a")).toMatchObject({ ok: false, reason: "alias-cycle" });
    expect(resolveToken(tokens, "--c")).toEqual({
      ok: false,
      reason: "unknown-token",
      message: "`--c` points to `--gone`, which does not exist.",
    });
    expect(resolveToken(tokens, "--a", "dim")).toMatchObject({ ok: false, reason: "unknown-mode" });
  });
});

function themed() {
  const { w, pageId, div, p } = twoModes();
  w.ok("setToken", { name: "--white", type: "color", value: "#fff" });
  w.ok("setToken", { name: "--bg", type: "color", value: "var(--white)" });
  w.ok("setToken", { name: "--bg", type: "color", value: "#111", mode: "dark" });
  w.ok("setStyles", {
    nodeIds: [div],
    declarations: [{ property: "background-color", value: "var(--bg)" }],
  });
  return { w, pageId, div, p };
}

describe("rendering in a mode", () => {
  test("the render page carries each token's value in the mode asked, aliases as `var()`", () => {
    const { w, div } = themed();
    const light = exportRenderPage(w.doc, div);
    const dark = exportRenderPage(w.doc, div, { mode: "dark" });
    expect(light.ok && light.html).toContain("--white: #fff; --bg: var(--white)");
    expect(dark.ok && dark.html).toContain("--white: #fff; --bg: #111");
    expect(exportRenderPage(w.doc, div, { mode: "light" })).toEqual(light);
    expect(exportRenderPage(w.doc, div, { mode: "dim" })).toMatchObject({
      ok: false,
      reason: "unknown-mode",
    });
  });

  test("the resolved export writes the values of the mode asked", () => {
    const { w, div } = themed();
    const html = (mode?: string) => {
      const exported = exportHtml(w.doc, div, { tokens: "resolved", ...(mode ? { mode } : {}) });
      return exported.ok ? exported.html : exported.reason;
    };
    expect(html()).toContain("background-color: #fff");
    expect(html("dark")).toContain("background-color: #111");
    expect(html("dim")).toBe("unknown-mode");
    expect(exportHtml(w.doc, div).ok && exportHtml(w.doc, div)).toMatchObject({
      html: expect.stringContaining("background-color: var(--bg)"),
    });
  });

  test("documentInMode puts the mode first and shares the rest", () => {
    const { w } = themed();
    const dark = documentInMode(w.doc, "dark");
    expect(dark?.tokens.modes).toEqual(["dark", "light"]);
    expect(dark?.nodes).toBe(w.doc.nodes);
    expect(documentInMode(w.doc, "light")).toBe(w.doc);
    expect(documentInMode(w.doc, "dim")).toBeUndefined();
  });
});

const HUMAN = { kind: "human" } as const;
