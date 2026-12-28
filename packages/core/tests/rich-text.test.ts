import { describe, expect, test } from "bun:test";
import {
  canonicalJson,
  canonicalRanges,
  createSession,
  type Document,
  exportHtml,
  getChildren,
  getPages,
  importHtml,
  type JsonValue,
  normalizeRichText,
  normalizeText,
  normalizeWithOffsets,
  openDocument,
  rangesProblem,
  SCHEMA_VERSION,
  serializeDocument,
  spliceRichText,
  styleRichText,
  type TextNode,
  type TextRange,
  textDifference,
  type Tokens,
  validateDocument,
} from "../src/index.ts";
import { seededRandom, workspace } from "./helpers.ts";

const NO_TOKENS: Tokens = { modes: ["default"], items: {} };
const BOLD = { "font-weight": "bolder" };
const ITALIC = { "font-style": "italic" };
const range = (start: number, end: number, styles: Record<string, string>): TextRange => ({
  start,
  end,
  styles,
});

describe("normalizing with ranges", () => {
  test("offsets follow what is kept: a removed character points at the next kept one", () => {
    const { text, offsets } = normalizeWithOffsets("a  \n b", "p", false);
    expect(text).toBe("a\nb");
    expect([...(offsets ?? [])]).toEqual([0, 1, 1, 1, 2, 2, 3]);
    expect(normalizeWithOffsets("plain", "p", false).offsets).toBeNull();
  });

  test("a random text and ranges: the text is `normalizeText`'s, each range keeps its characters", () => {
    const rng = seededRandom(72);
    const alphabet = ["a", "b", " ", " ", "\n", "\t", "\r", "\0", "é", "🎨"];
    for (let i = 0; i < 500; i++) {
      let raw = "";
      for (let n = Math.floor(rng() * 14); n > 0; n--) {
        raw += alphabet[Math.floor(rng() * alphabet.length)];
      }
      const preserve = rng() < 0.3;
      const tag = rng() < 0.5 ? "p" : "span";
      const start = Math.floor(rng() * (raw.length + 1));
      const end = start + Math.floor(rng() * (raw.length - start + 1));
      const out = normalizeRichText(
        { text: raw, ranges: [range(start, end, BOLD)] },
        tag,
        preserve,
      );
      expect(out.text).toBe(normalizeText(raw, tag, preserve));
      expect(rangesProblem(out.ranges, out.text)).toBeUndefined();
      // Normalizing again changes nothing.
      expect(normalizeRichText(out, tag, preserve)).toEqual(out);
    }
  });

  test("canonical ranges: a later one wins, equal neighbors merge, empty styles and lengths go", () => {
    const text = "abcdef";
    expect(
      canonicalRanges(
        [
          range(0, 3, BOLD),
          range(2, 4, ITALIC),
          range(4, 6, ITALIC),
          range(5, 5, BOLD),
          range(1, 2, {}),
        ],
        text,
      ),
    ).toEqual([range(0, 2, BOLD), range(2, 6, ITALIC)]);
    expect(
      canonicalRanges([range(0, 2, BOLD), range(0, 1, { "font-weight": "bolder" })], text),
    ).toEqual([range(0, 2, BOLD)]);
    // A boundary inside a surrogate pair moves after it.
    expect(canonicalRanges([range(1, 2, BOLD)], "a🎨b")).toEqual([range(1, 3, BOLD)]);
  });

  test.each([
    [[range(0, 0, BOLD)], "0 ≤ start < end"],
    [[range(0, 9, BOLD)], "0 ≤ start < end"],
    [[range(0, 1, {})], "at least one style"],
    [[range(1, 2, BOLD), range(0, 1, ITALIC)], "start after"],
    [[range(0, 1, BOLD), range(1, 2, { "font-weight": "bolder" })], "one range"],
    [[range(0, 3, BOLD)], "surrogate"],
  ] as const)("rangesProblem: %p", (ranges, message) => {
    expect(rangesProblem(ranges, "ab🎨d")).toContain(message);
  });

  test("an insert takes the styles of the character before it, or at the start of the one after", () => {
    const rich = { text: "ab", ranges: [range(1, 2, BOLD)] };
    expect(spliceRichText(rich, 2, 2, "c")).toEqual({ text: "abc", ranges: [range(1, 3, BOLD)] });
    expect(spliceRichText(rich, 1, 1, "x")).toEqual({ text: "axb", ranges: [range(2, 3, BOLD)] });
    expect(spliceRichText({ text: "ab", ranges: [range(0, 1, BOLD)] }, 0, 0, "x")).toEqual({
      text: "xab",
      ranges: [range(0, 2, BOLD)],
    });
    expect(spliceRichText(rich, 0, 2, "")).toEqual({ text: "", ranges: [] });
    // A replacement takes the styles of the first character it replaces.
    expect(spliceRichText(rich, 1, 2, "XY")).toEqual({ text: "aXY", ranges: [range(1, 3, BOLD)] });
  });

  test("styling a part sets over the styles it has, and removing gives back the node's own", () => {
    const rich = { text: "abcd", ranges: [range(0, 2, BOLD)] };
    const styled = styleRichText(rich, 1, 3, [{ property: "font-style", value: "italic" }]);
    expect(styled.ranges).toEqual([
      range(0, 1, BOLD),
      range(1, 2, { ...BOLD, ...ITALIC }),
      range(2, 3, ITALIC),
    ]);
    const removed = styleRichText(styled, 0, 4, [{ property: "font-style", value: null }]);
    expect(removed.ranges).toEqual([range(0, 2, BOLD)]);
  });

  test("the smallest change never cuts a surrogate pair", () => {
    expect(textDifference("a🎨", "a🎭")).toEqual({ from: 1, to: 3, insert: "🎭" });
    expect(textDifference("hello", "help")).toEqual({ from: 3, to: 5, insert: "p" });
    expect(textDifference("same", "same")).toBeNull();
  });
});

/** A Text node holding `value`, inline markup. */
function markedUp(value: string) {
  const w = workspace();
  const id = w.text(w.frame(w.page()), "x");
  w.ok("setText", { nodeId: id, html: value });
  return { w, id, node: () => w.doc.nodes[id] as TextNode };
}

describe("the change an edit made, where several give the same text (#241)", () => {
  test("`edited` says which of two identical characters was deleted", () => {
    expect(textDifference("AA", "A", { start: 0, end: 1 })).toEqual({ from: 0, to: 1, insert: "" });
    expect(textDifference("AA", "A", { start: 1, end: 2 })).toEqual({ from: 1, to: 2, insert: "" });
    // Without it, the last one: what an agent's whole new text gives.
    expect(textDifference("AA", "A")).toEqual({ from: 1, to: 2, insert: "" });
    // Typed between two identical characters, or before them.
    expect(textDifference("AA", "AAA", { start: 1, end: 1 })).toEqual({
      from: 1,
      to: 1,
      insert: "A",
    });
    expect(textDifference("1100", "100", { start: 0, end: 1 })).toEqual({
      from: 0,
      to: 1,
      insert: "",
    });
  });

  test("a repeated emoji is deleted whole, the one edited", () => {
    expect(textDifference("😀😀", "😀", { start: 0, end: 2 })).toEqual({
      from: 0,
      to: 2,
      insert: "",
    });
    expect(textDifference("😀😀", "😀", { start: 2, end: 4 })).toEqual({
      from: 2,
      to: 4,
      insert: "",
    });
    // A span that cuts a pair (no editor gives one) never cuts the change: it takes both pairs.
    expect(textDifference("😀😀", "😀", { start: 1, end: 3 })).toEqual({
      from: 0,
      to: 4,
      insert: "😀",
    });
  });

  test("emoji that share their first half: a change next to them keeps them whole and apart", () => {
    // 😁 and 😀 start with the same code unit: the smallest change is still one emoji.
    expect(textDifference("X😁😀", "X😀")).toEqual({ from: 1, to: 3, insert: "" });
    expect(textDifference("X😀", "X😁😀")).toEqual({ from: 1, to: 1, insert: "😁" });
    expect(textDifference("a😁😀b", "a😀b")).toEqual({ from: 1, to: 3, insert: "" });
    expect(textDifference("X😁😀", "X😀", { start: 1, end: 3 })).toEqual({
      from: 1,
      to: 3,
      insert: "",
    });
    const { w, id, node } = markedUp("X<b>😁</b>😀");
    w.ok("setText", { nodeId: id, text: "X😀" });
    expect(node()).toMatchObject({ text: "X😀" });
    expect(node().ranges).toBeUndefined();
  });

  test("a selection typed over is replaced whole; a change outside `edited` still counts", () => {
    // `AA` selected, `A` typed: the part replaced takes the styles of its first character.
    expect(textDifference("AAA", "AA", { start: 0, end: 2 })).toEqual({
      from: 0,
      to: 2,
      insert: "A",
    });
    // The text changed beyond the span (a space collapsed with it): the change grows to take it.
    expect(textDifference("ab c", "ab", { start: 3, end: 4 })).toEqual({
      from: 2,
      to: 4,
      insert: "",
    });
    // A span that cannot be this change (the text differs outside it) is ignored: inferred.
    expect(textDifference("hello world", "hello world!", { start: 0, end: 0 })).toEqual({
      from: 11,
      to: 11,
      insert: "!",
    });
    expect(textDifference("AA BB", "AA B", { start: 0, end: 1 })).toEqual({
      from: 4,
      to: 5,
      insert: "",
    });
    // A span past the text is a hint, never an error.
    expect(textDifference("ab", "abc", { start: 9, end: 12 })).toEqual({
      from: 2,
      to: 2,
      insert: "c",
    });
  });

  const RED = { color: "#ff0000" };
  const GREEN = { color: "#008000" };

  test.each([
    ["<b>A</b>A", 0, "A", []],
    ["<b>A</b>A", 1, "A", [range(0, 1, BOLD)]],
    ["A<b>A</b>", 0, "A", [range(0, 1, BOLD)]],
    ["A<b>A</b>", 1, "A", []],
    [
      `<span style="color: #ff0000">a</span><span style="color: #008000">a</span>`,
      0,
      "a",
      [range(0, 1, GREEN)],
    ],
    [
      `<span style="color: #ff0000">a</span><span style="color: #008000">a</span>`,
      1,
      "a",
      [range(0, 1, RED)],
    ],
    ["<b>1</b>100 USD", 0, "100 USD", []],
    ["<i>l</i>letter", 0, "letter", []],
    ["<b>😀</b>😀", 0, "😀", []],
    ["😀<b>😀</b>", 0, "😀", [range(0, 2, BOLD)]],
    ["<b>A</b>B", 0, "B", []],
  ] as const)("setText %p, the character at %p deleted, leaves %p", (value, at, text, ranges) => {
    const { w, id, node } = markedUp(value);
    const before = structuredClone(node());
    const unit = value.includes("😀") ? 2 : 1;
    const start = at * unit;
    const session = createSession({ document: w.doc, sessionSuffix: "s" });
    const result = session.execute(
      "setText",
      {
        nodeId: id,
        text: before.text.slice(0, start) + before.text.slice(start + unit),
        edited: { start, end: start + unit },
      },
      { author: { kind: "human" }, time: 0 },
    );
    expect(result.ok).toBe(true);
    const after = structuredClone(node());
    expect(after.text).toBe(text);
    expect(after.ranges ?? []).toEqual([...ranges]);
    // Saved and opened again, the same; Undo gives the text back, Redo the edit.
    const reopened = openDocument(serializeDocument(w.doc));
    if (!reopened.ok) throw new Error(reopened.message);
    expect(reopened.document.nodes[id]).toEqual(after);
    expect(session.undo().ok).toBe(true);
    expect(node()).toEqual(before);
    expect(session.redo().ok).toBe(true);
    expect(node()).toEqual(after);
  });

  test.each([
    ["<b>Red</b> Rose", 3, "Rose"],
    ["<b>A</b> Apple", 1, "Apple"],
    ["<b>New</b> New York", 3, "New York"],
  ] as const)(
    "%p, its first %p characters deleted, leaves %p plain: the space goes with them",
    (value, end, text) => {
      // The layer holds ` Rose`: the document drops the space a block starts with.
      const { w, id, node } = markedUp(value);
      const typed = node().text.slice(end);
      w.ok("setText", { nodeId: id, text: typed, edited: { start: 0, end } });
      expect(node().text).toBe(text);
      expect(node().ranges).toBeUndefined();
    },
  );

  test("the layer's typed spaces: an edit after spaces the document collapsed", () => {
    // The layer holds `x    AA`; the document `x AA`. The first A is at 2 in the document.
    const { w, id, node } = markedUp("x <b>A</b>A");
    w.ok("setText", { nodeId: id, text: "x    A", edited: { start: 2, end: 3 } });
    expect(node()).toMatchObject({ text: "x A" });
    expect(node().ranges).toBeUndefined();
  });

  test("`edited` is refused with `ranges` or `html`, or when it is not a span", () => {
    const { w, id } = markedUp("ab");
    const edited = { start: 0, end: 1 };
    w.rejected("setText", { nodeId: id, html: "b", edited }, "invalid-input", "not both");
    w.rejected(
      "setText",
      { nodeId: id, text: "b", ranges: [], edited },
      "invalid-input",
      "`ranges` or `edited`",
    );
    for (const bad of [
      { start: 1, end: 0 },
      { start: -1, end: 0 },
      { start: 0.5, end: 1 },
      [0, 1],
    ]) {
      w.rejected("setText", { nodeId: id, text: "b", edited: bad }, "invalid-input", "edited");
    }
  });
});

const read = (html: string) => importHtml(html, NO_TOKENS);

describe("importHtml: rich text", () => {
  test("a sentence with a bold word is one Text, the word a range with HTML's own weight", () => {
    expect(read(`<p>Send <b>now</b> please</p>`)).toEqual({
      nodes: [
        {
          type: "Text",
          tag: "p",
          styles: {},
          hidden: false,
          locked: false,
          text: "Send now please",
          ranges: [range(5, 8, BOLD)],
          children: [],
        },
      ],
      diagnostics: [],
    });
  });

  test("nested formatting is flattened, the inner value winning", () => {
    const [node] = read(
      `<p><b>a <i>b</i></b> <span style="color: red; font-weight: 400">c</span></p>`,
    ).nodes;
    expect(node?.text).toBe("a b c");
    expect(node?.ranges).toEqual([
      range(0, 2, BOLD),
      range(2, 3, { ...BOLD, ...ITALIC }),
      range(4, 5, { color: "red", "font-weight": "400" }),
    ]);
  });

  test("formatting that compounds when nested stays nodes, so nothing renders differently", () => {
    for (const html of [
      `<p>a<small>b<small>c</small></small></p>`,
      `<p><u>a<s>b</s></u></p>`,
      `<p><sup>a<sub>b</sub></sup></p>`,
      `<p><span style="font-size: 20px">a<span style="font-size: 2em">b</span></span></p>`,
    ]) {
      expect(read(html).nodes[0]?.type, html).toBe("Frame");
    }
  });

  test("`<br>` is a line break, and the spaces around it collapse", () => {
    const [node] = read(`<p>a <br>\n  b<br><br>c</p>`).nodes;
    expect(node?.text).toBe("a\nb\n\nc");
  });

  test("a preserving white-space keeps the text as written; a `pre` says so in its styles", () => {
    const [kept] = read(`<div style="white-space: pre-wrap">  a\n\t<b>b</b>  </div>`).nodes;
    expect(kept).toMatchObject({
      type: "Text",
      text: "  a\n\tb  ",
      styles: { "white-space": "pre-wrap" },
      ranges: [range(5, 6, BOLD)],
    });
    const [pre] = read(`<pre>x  y\n  z</pre>`).nodes;
    expect(pre).toMatchObject({
      type: "Text",
      tag: "div",
      text: "x  y\n  z",
      styles: { "white-space": "pre" },
    });
  });

  test("a preserving white-space on what becomes a Frame is dropped with a diagnostic", () => {
    const result = read(`<div style="white-space: pre; color: red"><div>a</div>  b</div>`);
    expect(result.nodes[0]).toMatchObject({ type: "Frame", styles: { color: "red" } });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        reason: "unsupported-value",
        property: "white-space",
        value: "pre",
      }),
    ]);
  });

  test("text, `<br>` and formatting around other elements make one anonymous Text", () => {
    const [frame] = read(`<div>Pay <b>now</b><br><button>Go</button></div>`).nodes;
    expect(
      frame?.children.map(({ type, tag, text, ranges }) => ({ type, tag, text, ranges })),
    ).toEqual([
      { type: "Text", tag: "span", text: "Pay now\n", ranges: [range(4, 7, BOLD)] },
      { type: "Text", tag: "button", text: "Go", ranges: undefined },
    ]);
  });

  test("in a flex container each element stays an item of its own", () => {
    const [frame] = read(`<div style="display: flex"><b>a</b> <i>b</i></div>`).nodes;
    expect(frame?.children.map((child) => child.text)).toEqual(["a", "b"]);
  });

  test("a span with a `data-od-*` attribute, or a style that makes a box, is a node", () => {
    expect(read(`<p>a <span data-od-name="B">b</span></p>`).nodes[0]?.type).toBe("Frame");
    expect(read(`<p>a <span style="padding: 2px">b</span></p>`).nodes[0]?.type).toBe("Frame");
  });

  test('`data-od-type="Text"` takes inline formatting', () => {
    const [node] = read(`<p data-od-type="Text"><b>a</b></p>`).nodes;
    expect(node).toMatchObject({ type: "Text", text: "a", ranges: [range(0, 1, BOLD)] });
  });

  test("other attributes of a formatting element are dropped and reported", () => {
    const result = read(`<p>a <b class="x" style="color: rgb(">b</b></p>`);
    expect(result.nodes[0]).toMatchObject({ type: "Text", text: "a b" });
    expect(result.diagnostics.map(({ reason, tag }) => [reason, tag])).toEqual([
      ["unsupported-attribute", "b"],
      [expect.any(String), "b"],
    ]);
  });
});

describe("exportHtml: rich text", () => {
  test("ranges are spans with no `data-od-*`, line breaks are `<br>`, and both read back", () => {
    const w = workspace();
    const frame = w.frame(w.page());
    const id = w.text(frame, "x");
    w.ok("setText", {
      nodeId: id,
      text: "a < b\nbold",
      ranges: [{ start: 6, end: 10, styles: { "font-weight": "700", color: "#c00" } }],
    });
    const exported = exportHtml(w.doc, id);
    expect(exported).toEqual({
      ok: true,
      html:
        `<p data-od-type="Text">a &lt; b<br>` +
        `<span style="color: #c00; font-weight: 700">bold</span></p>`,
    });
    if (!exported.ok) return;
    const [node] = importHtml(exported.html, w.doc.tokens).nodes;
    const stored = w.doc.nodes[id] as TextNode;
    expect(node).toMatchObject({ text: stored.text, ranges: stored.ranges });
  });

  test("a preserved text keeps its spaces through the round trip", () => {
    const w = workspace();
    const id = w.text(w.frame(w.page()), "x");
    w.ok("setStyles", {
      nodeIds: [id],
      declarations: [{ property: "white-space", value: "pre-wrap" }],
    });
    w.ok("setText", { nodeId: id, text: "  a\t b\n\n c  " });
    const exported = exportHtml(w.doc, id);
    if (!exported.ok) throw new Error(exported.message);
    expect(importHtml(exported.html, w.doc.tokens).nodes[0]?.text).toBe("  a\t b\n\n c  ");
  });
});

function bolded() {
  const w = workspace();
  const id = w.text(w.frame(w.page()), "Send now please");
  w.ok("setTextStyles", {
    nodeId: id,
    start: 5,
    end: 8,
    declarations: [{ property: "font-weight", value: "700" }],
  });
  return { w, id, node: () => w.doc.nodes[id] as TextNode };
}

describe("commands: rich text", () => {
  test("setTextStyles adds a range, in one patch, and removing it removes the field", () => {
    const { w, id, node } = bolded();
    expect(node().ranges).toEqual([range(5, 8, { "font-weight": "700" })]);
    const { patches } = w.ok("setTextStyles", {
      nodeId: id,
      start: 0,
      end: 15,
      declarations: [{ property: "font-weight", value: null }],
    });
    expect(patches).toEqual([{ op: "remove", path: ["nodes", id, "ranges"] }]);
    expect(node().ranges).toBeUndefined();
  });

  test("setTextStyles refuses a style that is not a part of a text's, all of it when atomic", () => {
    const { w, id, node } = bolded();
    const { output } = w.ok<{ diagnostics: { property: string }[] }>("setTextStyles", {
      nodeId: id,
      start: 0,
      end: 4,
      declarations: [
        { property: "padding", value: "4px" },
        { property: "color", value: "red" },
      ],
    });
    expect(output.diagnostics.map(({ property }) => property)).toEqual(["padding"]);
    expect(node().ranges?.[0]).toEqual(range(0, 4, { color: "red" }));
    w.rejected(
      "setTextStyles",
      {
        nodeId: id,
        start: 0,
        end: 4,
        declarations: [{ property: "display", value: "block" }],
        atomic: true,
      },
      "rejected",
      "Nothing was changed",
    );
    w.rejected(
      "setTextStyles",
      { nodeId: id, start: 0, end: 99, declarations: [] },
      "rejected",
      "past the end",
    );
  });

  test("a fallback stored for an unknown token is kept by atomic setTextStyles and by setText ranges (#124)", () => {
    const { w, id, node } = bolded();
    const { output } = w.ok<{ diagnostics: { reason: string }[] }>("setTextStyles", {
      nodeId: id,
      start: 0,
      end: 4,
      declarations: [{ property: "color", value: "var(--missing, red)" }],
      atomic: true,
    });
    expect(output.diagnostics.map(({ reason }) => reason)).toEqual(["var-fallback-used"]);
    expect(node().ranges?.[0]).toEqual(range(0, 4, { color: "red" }));
    const set = w.ok<{ diagnostics?: { reason: string; tag: string }[] }>("setText", {
      nodeId: id,
      text: "Send",
      ranges: [{ start: 0, end: 4, styles: { color: "var(--missing, blue)" } }],
    });
    expect(set.output.diagnostics).toMatchObject([{ reason: "var-fallback-used", tag: "p" }]);
    expect(node().ranges).toEqual([range(0, 4, { color: "blue" })]);
  });

  test("setTextStyles: a fallback of a declaration refused as no range style is not said to be stored (#124)", () => {
    const { w, id } = bolded();
    const { output } = w.ok<{ diagnostics: { reason: string }[] }>("setTextStyles", {
      nodeId: id,
      start: 0,
      end: 4,
      declarations: [{ property: "padding", value: "var(--nope, 8px)" }],
    });
    expect(output.diagnostics.map(({ reason }) => reason)).toEqual(["unsupported-property"]);
  });

  test("setText with plain text carries the ranges through the change: fixing a word keeps it bold", () => {
    const { w, id, node } = bolded();
    w.ok("setText", { nodeId: id, text: "Send NOW please" });
    expect(node()).toMatchObject({
      text: "Send NOW please",
      ranges: [range(5, 8, { "font-weight": "700" })],
    });
    w.ok("setText", { nodeId: id, text: "Send NOW!" });
    expect(node().ranges).toEqual([range(5, 8, { "font-weight": "700" })]);
  });

  test("setText with `html` reads inline markup and reports what it drops", () => {
    const { w, id, node } = bolded();
    const { output } = w.ok<{ diagnostics: { reason: string }[] }>("setText", {
      nodeId: id,
      html: `one<br><em class="x">two</em>`,
    });
    expect(node()).toMatchObject({ text: "one\ntwo", ranges: [range(4, 7, ITALIC)] });
    expect(output.diagnostics.map(({ reason }) => reason)).toEqual(["unsupported-attribute"]);
  });

  test("white-space: pre-wrap is refused on a Frame and kept on a Text, whose text it keeps", () => {
    const w = workspace();
    const frame = w.frame(w.page());
    const id = w.text(frame, "a b");
    const { output } = w.ok<{ diagnostics: { property: string }[] }>("setStyles", {
      nodeIds: [frame, id],
      declarations: [{ property: "white-space", value: "pre-wrap" }],
    });
    expect(output.diagnostics.map(({ property }) => property)).toEqual(["white-space"]);
    expect(w.doc.nodes[frame]?.styles["white-space"]).toBeUndefined();
    expect(w.doc.nodes[id]?.styles["white-space"]).toBe("pre-wrap");
    w.rejected(
      "setStyles",
      { nodeIds: [frame], declarations: [{ property: "white-space", value: "pre" }], atomic: true },
      "rejected",
      "Text",
    );
  });

  test("removing a preserving white-space collapses the text and its ranges, in the same command", () => {
    const w = workspace();
    const id = w.text(w.frame(w.page()), "x");
    w.ok("setStyles", { nodeIds: [id], declarations: [{ property: "white-space", value: "pre" }] });
    w.ok("setText", {
      nodeId: id,
      text: "  a   b\n  c ",
      ranges: [{ start: 6, end: 7, styles: { color: "red" } }],
    });
    const before = structuredClone(w.doc.nodes[id]);
    const { patches } = w.ok("setStyles", {
      nodeIds: [id],
      declarations: [{ property: "white-space", value: "nowrap" }],
    });
    expect(w.doc.nodes[id]).toMatchObject({
      text: "a b\nc",
      ranges: [range(2, 3, { color: "red" })],
    });
    expect(patches.map(({ path }) => path.at(-1))).toEqual(["white-space", "text", "ranges"]);
    // `setTag` leaves a preserved text alone.
    const preserved = w.text(w.frame(w.page()), "x");
    w.ok("setStyles", {
      nodeIds: [preserved],
      declarations: [{ property: "white-space", value: "pre" }],
    });
    w.ok("setText", { nodeId: preserved, text: " a  b " });
    w.ok("setTag", { nodeId: preserved, tag: "div" });
    expect((w.doc.nodes[preserved] as TextNode).text).toBe(" a  b ");
    expect(before).toMatchObject({ text: "  a   b\n  c " });
  });

  test("tokens in ranges: a rename rewrites them, a delete is refused while one uses the token", () => {
    const w = workspace();
    w.ok("setToken", { name: "--brand", type: "color", value: "#36f" });
    const id = w.text(w.frame(w.page()), "brand");
    w.ok("setTextStyles", {
      nodeId: id,
      start: 0,
      end: 2,
      declarations: [{ property: "color", value: "var(--brand)" }],
    });
    w.rejected("deleteToken", { name: "--brand" }, "rejected", "of range 0");
    w.ok("renameToken", { name: "--brand", newName: "--accent" });
    expect((w.doc.nodes[id] as TextNode).ranges).toEqual([range(0, 2, { color: "var(--accent)" })]);
    expect(validateDocument(w.doc).ok).toBe(true);
  });
});

function withText(fields: Record<string, unknown>, styles: Record<string, string> = {}) {
  const w = workspace();
  const id = w.text(w.frame(w.page()), "abc");
  Object.assign(w.doc.nodes[id] as object, fields);
  (w.doc.nodes[id] as TextNode).styles = styles;
  const result = validateDocument(w.doc);
  return result.ok ? [] : result.errors.map(({ reason }) => reason);
}

describe("validateDocument: rich text", () => {
  test("accepts canonical ranges, line breaks, and preserved text with its own white-space", () => {
    expect(withText({ text: "a\nb", ranges: [range(0, 1, { color: "red" })] })).toEqual([]);
    expect(withText({ text: "  a  " }, { "white-space": "pre-wrap" })).toEqual([]);
  });

  test.each([
    ["empty ranges", { ranges: [] }],
    ["overlapping ranges", { ranges: [range(0, 2, BOLD), range(1, 3, ITALIC)] }],
    ["a range past the text", { ranges: [range(0, 4, BOLD)] }],
    ["a range style that makes a box", { ranges: [range(0, 1, { "padding-top": "1px" })] }],
  ])("refuses %s", (_, fields) => {
    expect(withText(fields)).toContain("invalid-ranges");
  });

  test("refuses collapsible spaces kept without a preserving white-space, and one on a Frame", () => {
    expect(withText({ text: "  a  " })).toEqual(["text-not-normalized"]);
    const w = workspace();
    const frame = w.frame(w.page());
    (w.doc.nodes[frame] as { styles: Record<string, string> }).styles = { "white-space": "pre" };
    const result = validateDocument(w.doc);
    expect(result.ok ? [] : result.errors.map(({ reason }) => reason)).toEqual([
      "preserved-whitespace-not-on-text",
    ]);
  });
});

describe("a file written before rich text", () => {
  const FILE = new URL("./fixtures/before-rich-text.opendesign", import.meta.url);
  const HTML = new URL("./fixtures/before-rich-text.export.txt", import.meta.url);

  test("opens unchanged but for its schema, and exports the HTML it exported before", async () => {
    // Written by the build before #72: a paragraph made of several Text nodes, a dropped `<br>`.
    // Its export is kept as `.txt`: the formatter rewrites `.html` files.
    const text = await Bun.file(FILE).text();
    const opened = openDocument(text);
    expect(opened).toMatchObject({ ok: true, migratedFrom: 6 });
    if (!opened.ok) return;
    // But for the names no one gave, "Text" and "Frame", which schema 12 no longer stores (#170).
    const expected = { ...(JSON.parse(text) as Document), schema: SCHEMA_VERSION };
    for (const node of Object.values(expected.nodes)) if (node.name === node.type) delete node.name;
    expect(serializeDocument(opened.document)).toBe(
      canonicalJson(expected as unknown as JsonValue),
    );
    const doc = opened.document;
    const [artboard] = getChildren(doc, getPages(doc)[0] as string);
    expect(exportHtml(doc, artboard as string)).toEqual({
      ok: true,
      html: (await Bun.file(HTML).text())
        .trimEnd()
        .replaceAll(/ data-od-name="(?:Text|Frame)"/g, "")
        // And shorthands, which the export writes since #197.
        .replace(
          "padding-bottom: 16px; padding-left: 16px; padding-right: 16px; padding-top: 16px",
          "padding: 16px",
        ),
    });
  });
});

describe("review of #131", () => {
  test("a preserving white-space on an svg or an img is dropped on import: the file reopens", () => {
    for (const html of [
      `<svg style="white-space: pre" viewBox="0 0 1 1"></svg>`,
      `<img src="asset://${"a".repeat(64)}" alt="" style="white-space: pre-wrap">`,
    ]) {
      const imported = importHtml(html, NO_TOKENS);
      expect(imported.nodes[0]?.styles).toEqual({});
      expect(imported.diagnostics.map(({ reason }) => reason)).toContain("unsupported-value");
    }
    const w = workspace();
    const board = w.frame(w.page());
    w.ok("insertHtml", { parent: board, html: `<svg style="white-space: pre"></svg>` });
    const reopened = openDocument(serializeDocument(w.doc));
    expect(reopened.ok).toBe(true);
  });

  test("a plain setText whose text normalizes to the same keeps every range", () => {
    const { w, id, node } = bolded();
    const before = node().ranges;
    w.ok("setText", { nodeId: id, text: " Send  now please " });
    expect(node().text).toBe("Send now please");
    expect(node().ranges).toEqual(before);
    // An edit with spaces typed around it moves the range by the stored text, not the typed one.
    w.ok("setText", { nodeId: id, text: "  Send now   please!" });
    expect(node().text).toBe("Send now please!");
    expect(node().ranges).toEqual(before);
  });

  test("a Text that lays out its content (flex, grid) keeps its rich text through the round trip", () => {
    for (const display of ["flex", "grid"]) {
      const w = workspace();
      const id = w.text(w.frame(w.page()), "x", "div");
      w.ok("setStyles", { nodeIds: [id], declarations: [{ property: "display", value: display }] });
      w.ok("setText", { nodeId: id, html: "Send <b>now</b><br>please" });
      const exported = exportHtml(w.doc, id);
      if (!exported.ok) throw new Error(exported.message);
      const imported = importHtml(exported.html, w.doc.tokens);
      expect(imported.diagnostics).toEqual([]);
      const stored = w.doc.nodes[id] as TextNode;
      expect(imported.nodes[0]).toMatchObject({
        type: "Text",
        text: stored.text,
        ranges: stored.ranges,
      });
    }
  });

  test("a lone <br> between two named inline nodes is a line break, not dropped", () => {
    const html = `<p><span data-od-name="A">A</span><br><span data-od-name="B">B</span></p>`;
    const imported = importHtml(html, NO_TOKENS);
    expect(imported.diagnostics).toEqual([]);
    const [p] = imported.nodes;
    expect(p?.children.map((child) => [child.name, child.text])).toEqual([
      ["A", "A"],
      [undefined, "\n"],
      ["B", "B"],
    ]);
  });

  test("a size inside a color written with % or a token is one text: only font-relative lengths compound", () => {
    const tokens: Tokens = {
      modes: ["default"],
      items: { "--brand": { type: "color", values: { default: "#3366ff" } } },
    };
    for (const color of ["hsl(0 100% 50%)", "var(--brand)"]) {
      const html = `<p>a <span style="color: ${color}"><span style="font-size: 12px">note</span></span></p>`;
      const imported = importHtml(html, tokens);
      expect(imported.nodes[0]).toMatchObject({ type: "Text", text: "a note" });
    }
    // A length relative to the font above a new size still compounds: kept as nodes.
    const relative = `<p>a <span style="letter-spacing: 0.1em"><span style="font-size: 30px">x</span></span></p>`;
    expect(importHtml(relative, NO_TOKENS).nodes[0]?.type).toBe("Frame");
  });

  test("a shorthand a part of a text cannot take is refused alike, set or removed", () => {
    const w = workspace();
    const id = w.text(w.frame(w.page()), "Hello");
    w.ok("setTextStyles", {
      nodeId: id,
      start: 0,
      end: 5,
      declarations: [{ property: "background-color", value: "red" }],
    });
    const { output } = w.ok<{ diagnostics: { property: string; reason: string }[] }>(
      "setTextStyles",
      { nodeId: id, start: 0, end: 5, declarations: [{ property: "background", value: null }] },
    );
    expect(output.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["background", "unsupported-property"],
    ]);
    expect((w.doc.nodes[id] as TextNode).ranges).toEqual([
      range(0, 5, { "background-color": "red" }),
    ]);
  });

  test("an attribute on a <br> is reported, as on any element", () => {
    const imported = importHtml(`<p>a<br class="x">b</p>`, NO_TOKENS);
    expect(imported.nodes[0]?.text).toBe("a\nb");
    expect(imported.diagnostics.map(({ reason }) => reason)).toEqual(["unsupported-attribute"]);
  });

  test("a preserving white-space dropped from an empty element says what it is read as", () => {
    const imported = importHtml(`<p style="white-space: pre-wrap"></p>`, NO_TOKENS);
    expect(imported.diagnostics).toEqual([
      expect.objectContaining({ reason: "unsupported-value", property: "white-space" }),
    ]);
    expect(imported.diagnostics[0]?.message).not.toContain("holds other elements");
  });
});
