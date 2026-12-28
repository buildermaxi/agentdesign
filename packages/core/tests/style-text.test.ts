import { describe, expect, test } from "bun:test";
import { isCommandOutput } from "../src/command-output.ts";
import { importHtml, type StyleDiagnostic } from "../src/index.ts";
import { workspace } from "./helpers.ts";

type Workspace = ReturnType<typeof workspace>;
type Output = { diagnostics: StyleDiagnostic[] };

/** A board holding a Frame and a Text, with a `brand` color token. */
function setup() {
  const w = workspace();
  const page = w.page();
  const board = w.frame(page);
  const frame = w.frame(board);
  const text = w.text(board, "Hello world");
  w.ok("setToken", { name: "--brand", type: "color", value: "#336699" });
  return { w, board, frame, text };
}

const styles = (w: Workspace, id: string) => w.doc.nodes[id]?.styles;

/** What insertHtml reports for a `style` attribute, as setStyles words its diagnostics. */
function attributeDiagnostics(w: Workspace, style: string): StyleDiagnostic[] {
  const html = `<div style="${style.replaceAll('"', "&quot;")}"></div>`;
  return importHtml(html, w.doc.tokens).diagnostics.map(({ reason, message, property, value }) => ({
    property: property ?? "",
    value: value ?? "",
    reason: reason as StyleDiagnostic["reason"],
    message,
  }));
}

describe("setStyles: `style`, CSS text", () => {
  test("sets what the same declarations as a list set: shorthands, tokens, later wins", () => {
    const style = "padding: 4px 8px; color: var(--brand); display: flex; gap: 2px; gap: 6px";
    const a = setup();
    const b = setup();
    const text = a.w.ok<Output>("setStyles", { nodeIds: [a.frame], style }).output;
    const list = b.w.ok<Output>("setStyles", {
      nodeIds: [b.frame],
      declarations: [
        { property: "padding", value: "4px 8px" },
        { property: "color", value: "var(--brand)" },
        { property: "display", value: "flex" },
        { property: "gap", value: "2px" },
        { property: "gap", value: "6px" },
      ],
    }).output;
    expect(text).toEqual({ diagnostics: [] });
    expect(list).toEqual({ diagnostics: [] });
    expect(styles(a.w, a.frame)).toEqual(styles(b.w, b.frame));
    expect(styles(a.w, a.frame)).toMatchObject({
      "padding-top": "4px",
      "padding-left": "8px",
      color: "var(--brand)",
      "row-gap": "6px",
    });
  });

  test("merges into the styles there: unmentioned properties stay", () => {
    const { w, frame } = setup();
    w.ok("setStyles", { nodeIds: [frame], style: "width: 10px; height: 20px" });
    w.ok("setStyles", { nodeIds: [frame], style: "height: 30px" });
    expect(styles(w, frame)).toEqual({ width: "10px", height: "30px" });
  });

  test("an invalid declaration is reported, the others applied, as the list does", () => {
    const { w, frame } = setup();
    const output = w.ok<Output>("setStyles", {
      nodeIds: [frame],
      style: "width: 10px; float: left; color: nonsense; height: 5px",
    }).output;
    expect(styles(w, frame)).toEqual({ width: "10px", height: "5px" });
    const list = setup();
    const expected = list.w.ok<Output>("setStyles", {
      nodeIds: [list.frame],
      declarations: [
        { property: "float", value: "left" },
        { property: "color", value: "nonsense" },
      ],
    }).output;
    expect(output.diagnostics).toEqual(expected.diagnostics);
    expect(output.diagnostics.map(({ reason }) => reason)).toEqual([
      "unsupported-property",
      "invalid-value",
    ]);
  });

  test.each([
    ["!important", "color: red !important; width: 4px"],
    ["a syntax error", "width: 4px; color: rgb(0, 0; height: 2px"],
    ["no property name", "*color: red; width: 4px"],
    ["an empty value", "color: ; width: 4px"],
    ["an unknown flag", "color: red !bogus; width: 4px"],
    ["an unclosed comment", "width: 4px; /* color: red"],
  ])("%s gets the diagnostics a `style` attribute gets, in reading order", (_, style) => {
    const { w, frame } = setup();
    const output = w.ok<Output>("setStyles", { nodeIds: [frame], style }).output;
    const expected = attributeDiagnostics(w, style);
    expect(expected.length).toBeGreaterThan(0);
    expect(output.diagnostics).toEqual(expected);
    expect(styles(w, frame)?.width).toBe("4px");
  });

  test("`white-space: pre` is refused on a Frame, as from the list", () => {
    const { w, frame } = setup();
    const output = w.ok<Output>("setStyles", {
      nodeIds: [frame],
      style: "white-space: pre; width: 1px",
    }).output;
    expect(output.diagnostics.map(({ reason, property }) => [reason, property])).toEqual([
      ["unsupported-value", "white-space"],
    ]);
    expect(styles(w, frame)).toEqual({ width: "1px" });
  });

  test("atomic: a refused declaration in the text refuses the whole call", () => {
    const { w, frame } = setup();
    w.rejected(
      "setStyles",
      { nodeIds: [frame], style: "width: 4px; float: left", atomic: true },
      "rejected",
      "float",
    );
    w.ok("setStyles", { nodeIds: [frame], style: "width: 4px", atomic: true });
    expect(styles(w, frame)).toEqual({ width: "4px" });
  });

  test("an empty text changes nothing", () => {
    const { w, frame } = setup();
    const { output, patches } = w.ok<Output>("setStyles", { nodeIds: [frame], style: "  " });
    expect(output).toEqual({ diagnostics: [] });
    expect(patches).toEqual([]);
  });

  test.each([
    ["both forms", { declarations: [], style: "width: 1px" }, "not both"],
    ["neither", {}, "Give `declarations`"],
    ["a style that is not a string", { style: 3 }, "`style` must be a string"],
    ["a style of null", { style: null }, "`style` must be a string"],
  ])("refuses %s", (_, fields, message) => {
    const { w, frame } = setup();
    w.rejected("setStyles", { nodeIds: [frame], ...fields }, "invalid-input", message);
  });

  test("a form given as `undefined` is absent, as `insertHtml`'s `replace` is", () => {
    const { w, frame, text } = setup();
    w.ok("setStyles", { nodeIds: [frame], style: "width: 3px", declarations: undefined });
    w.ok("setStyles", {
      nodeIds: [frame],
      declarations: [{ property: "height", value: "2px" }],
      style: undefined,
    });
    expect(styles(w, frame)).toEqual({ width: "3px", height: "2px" });
    w.ok("setTextStyles", {
      nodeId: text,
      start: 0,
      end: 1,
      style: "font-weight: 700",
      declarations: undefined,
    });
    w.rejected(
      "setStyles",
      { nodeIds: [frame], style: undefined, declarations: undefined },
      "invalid-input",
      "Give `declarations`",
    );
  });

  test("its output passes the bridge's validation", () => {
    const { w, frame } = setup();
    const { output } = w.ok<Output>("setStyles", {
      nodeIds: [frame],
      style: "color: red !important; ; width: ; float: left",
    });
    expect(output.diagnostics.length).toBeGreaterThan(2);
    expect(isCommandOutput("setStyles", output)).toBe(true);
  });
});

describe("setTextStyles: `style`, CSS text", () => {
  test("styles a part of a text as the same list does", () => {
    const style = "font-weight: 700; color: var(--brand)";
    const a = setup();
    const b = setup();
    a.w.ok("setTextStyles", { nodeId: a.text, start: 0, end: 5, style });
    b.w.ok("setTextStyles", {
      nodeId: b.text,
      start: 0,
      end: 5,
      declarations: [
        { property: "font-weight", value: "700" },
        { property: "color", value: "var(--brand)" },
      ],
    });
    const node = a.w.doc.nodes[a.text];
    expect(node?.type === "Text" ? node.ranges : undefined).toEqual([
      { start: 0, end: 5, styles: { color: "var(--brand)", "font-weight": "700" } },
    ]);
    expect(node).toEqual(b.w.doc.nodes[b.text] as NonNullable<typeof node>);
  });

  test("a style a part of a text does not take, `!important` and a syntax error are reported; the rest applies", () => {
    const { w, text } = setup();
    const output = w.ok<Output>("setTextStyles", {
      nodeId: text,
      start: 6,
      end: 11,
      style: "padding: 4px; color: red !important; width: ; font-style: italic",
    }).output;
    expect(output.diagnostics.map(({ reason, property }) => [reason, property])).toEqual([
      ["unsupported-property", "padding"],
      ["important-not-supported", "color"],
      ["syntax-error", "width"],
    ]);
    const node = w.doc.nodes[text];
    expect(node?.type === "Text" ? node.ranges : undefined).toEqual([
      { start: 6, end: 11, styles: { "font-style": "italic" } },
    ]);
    expect(isCommandOutput("setTextStyles", output)).toBe(true);
  });

  test("atomic refuses the whole call; both forms or neither are refused", () => {
    const { w, text } = setup();
    const at = { nodeId: text, start: 0, end: 1 };
    w.rejected(
      "setTextStyles",
      { ...at, style: "color: red; padding: 1px", atomic: true },
      "rejected",
    );
    w.rejected("setTextStyles", { ...at, style: "color: red", declarations: [] }, "invalid-input");
    w.rejected("setTextStyles", at, "invalid-input", "Give `declarations`");
  });
});
