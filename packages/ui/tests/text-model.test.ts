import { describe, expect, test } from "bun:test";
import {
  createDocument,
  createSession,
  exportHtml,
  getChildren,
  normalizeText,
  type RichText,
  type Styles,
  type Tag,
  validateDocument,
} from "@opendesign/core";
import { int, pick, type Rng, seededRandom } from "@opendesign/core/testing";
import { EditorState, type Transaction } from "prosemirror-state";
import {
  baseText,
  collapsedSpaces,
  docMarks,
  documentSpan,
  docToText,
  layerCss,
  layerMarks,
  pastedText,
  replacedSpan,
  TEXT_SCHEMA,
  textChange,
  textToDoc,
  toggleSteps,
} from "../src/text-model.ts";
import { HUMAN } from "./helpers.ts";

/** What a person, an input method or a paste can put in a text: every kind of space included. */
const PIECES = [
  "a",
  "B",
  "é",
  "word",
  " ",
  "  ",
  "\t",
  "\n",
  "\r\n",
  "\f",
  " ",
  "\u0000",
  "😀",
  "\ud83d",
  "\ude00",
  "<b>",
  "&amp;",
  "漢字",
];
const TAGS: Tag[] = ["div", "p", "span", "a", "label", "h1", "li", "button"];

function randomText(rng: Rng, most = 12): string {
  let text = "";
  for (let i = int(rng, most); i > 0; i--) text += pick(rng, PIECES);
  return text;
}

describe("a Text node and its ProseMirror document", () => {
  test("a text gives a document of that text alone, and an empty text an empty document", () => {
    expect(textToDoc("Hello").textContent).toBe("Hello");
    expect(textToDoc("Hello").childCount).toBe(1);
    expect(textToDoc("").childCount).toBe(0);
    expect(textToDoc("").content.size).toBe(0);
    // No paragraph around it: a position is an offset in the text.
    expect(textToDoc("Hello").content.size).toBe(5);
    expect(textToDoc("Hello").type).toBe(TEXT_SCHEMA.topNodeType);
  });

  test("what is typed is collapsed as an import would; a line break stays one", () => {
    expect(docToText(textToDoc("  two   spaces \n"), "p")).toBe("two spaces\n");
    expect(docToText(textToDoc("one \n  two"), "p")).toBe("one\ntwo");
    // A preserved text is stored as typed.
    expect(docToText(textToDoc("  two   spaces \n"), "p", true)).toBe("  two   spaces \n");
    expect(docToText(textToDoc(" kept "), "span")).toBe(" kept ");
    expect(docToText(textToDoc("no break"), "p")).toBe("no break");
  });

  test("marks show a range's glyphs; the document's text is the same with them", () => {
    const marks = [{ from: 1, to: 3, css: "font-weight: 700" }];
    const doc = textToDoc("Hello", marks);
    expect(doc.textContent).toBe("Hello");
    expect(docMarks(doc)).toEqual(marks);
    expect(docMarks(textToDoc("Hello"))).toEqual([]);
  });

  test("property: both ways, over 5000 random texts", () => {
    const rng = seededRandom(59);
    for (let i = 0; i < 5000; i++) {
      const tag = pick(rng, TAGS) as Tag;
      const typed = randomText(rng);
      const stored = docToText(textToDoc(typed), tag);
      // The document's text is the typed text, collapsed: nothing else is lost or added.
      expect(stored).toBe(normalizeText(typed, tag));
      // A stored text shows as itself, and reads back as itself: the mapping is a fixed point.
      expect(textToDoc(stored).textContent).toBe(stored);
      expect(docToText(textToDoc(stored), tag)).toBe(stored);
      // The ProseMirror document is valid for its schema.
      textToDoc(typed).check();
    }
  });

  test("property: any text typed leaves a valid document whose HTML re-imports to the same nodes", () => {
    const rng = seededRandom(5959);
    for (let i = 0; i < 300; i++) {
      const session = createSession({ document: createDocument(), sessionSuffix: "t" });
      let time = 0;
      const run = (name: string, input: unknown) => {
        const result = session.execute(name, input, { author: HUMAN, time: (time += 1000) });
        if (!result.ok) throw new Error(`${name}: ${result.message}`);
        return result.output as Record<string, string>;
      };
      const pageId = run("createPage", { name: "Home" }).pageId as string;
      const board = run("createArtboard", { pageId, name: "A", width: 100, height: 100 })
        .nodeId as string;
      const tag = pick(rng, TAGS) as Tag;
      const nodeId = run("createNode", { parent: board, type: "Text", tag, name: "T", text: "" })
        .nodeId as string;
      // What the editor does on each change: the layer's text goes to `setText` as typed.
      const typed = textToDoc(randomText(rng)).textContent;
      run("setText", { nodeId, text: typed });
      const doc = session.document;
      expect(validateDocument(doc).ok).toBe(true);
      expect(doc.nodes[nodeId]).toMatchObject({ text: docToText(textToDoc(typed), tag) });

      const exported = exportHtml(doc, board);
      if (!exported.ok) throw new Error(exported.message);
      const again = run("insertHtml", { parent: pageId, html: exported.html });
      const copy = getChildren(doc, pageId).at(-1) as string;
      expect(again).toMatchObject({ diagnostics: [] });
      const [original] = getChildren(doc, board);
      const [imported] = getChildren(doc, copy);
      expect(doc.nodes[imported as string]).toEqual(doc.nodes[original as string] as never);
    }
  });
});

/** `text` once `change` replaced its range. */
function apply(text: string, change: ReturnType<typeof textChange>): string {
  return change === null
    ? text
    : text.slice(0, change.from) + change.insert + text.slice(change.to);
}

/**
 * `typed` as the layer lays it out: without the collapsed characters, a space for each space
 * (outside a preserved text), a line break for each line break.
 */
function laidOut(typed: string, tag: Tag, leadingDropped = false, preserve = false): string {
  const hidden = new Set<number>();
  for (const { from, to } of collapsedSpaces(typed, tag, leadingDropped, preserve)) {
    for (let i = from; i < to; i++) hidden.add(i);
  }
  const shown = Array.from({ length: typed.length }, (_, i) =>
    hidden.has(i) ? "" : typed.charAt(i),
  )
    .join("")
    .replaceAll("\r", "\n");
  return preserve ? shown : shown.replaceAll(/[\t\f]/g, " ");
}

describe("the spaces the layer gives no room to", () => {
  test("are every space after the first of a run, and those a block starts with", () => {
    expect(collapsedSpaces("a     bc", "p", false)).toEqual([{ from: 2, to: 6 }]);
    expect(collapsedSpaces("a bc", "p", false)).toEqual([]);
    expect(collapsedSpaces("  a", "p", false)).toEqual([{ from: 0, to: 2 }]);
    // The first space at the end waits for a word, laid out.
    expect(collapsedSpaces("a   ", "p", false)).toEqual([{ from: 2, to: 4 }]);
    expect(collapsedSpaces("   ", "p", false)).toEqual([{ from: 0, to: 3 }]);
    // A word typed before a space, or over the first word, keeps its space.
    expect(laidOut("Hello  world", "p")).toBe("Hello world");
    expect(laidOut(" world", "p")).toBe("world");
    // Spaces next to a line break take no room; after one at the end, none waits.
    expect(collapsedSpaces("a \n b", "p", false)).toEqual([
      { from: 1, to: 2 },
      { from: 3, to: 4 },
    ]);
    expect(collapsedSpaces("a\n ", "p", false)).toEqual([{ from: 2, to: 3 }]);
  });

  test("a preserved text lays out every character but U+0000 and a CRLF's CR", () => {
    expect(collapsedSpaces("  a   b \n", "p", false, true)).toEqual([]);
    expect(collapsedSpaces("a\u0000\r\nb", "p", false, true)).toEqual([{ from: 1, to: 3 }]);
    expect(laidOut(" a\t b ", "p", false, true)).toBe(" a\t b ");
  });

  test("an inline tag keeps the space it starts with, unless the scene drops it", () => {
    expect(collapsedSpaces("  a  ", "span", false)).toEqual([
      { from: 1, to: 2 },
      { from: 4, to: 5 },
    ]);
    expect(collapsedSpaces("  a  ", "span", true)).toEqual([
      { from: 0, to: 2 },
      { from: 4, to: 5 },
    ]);
  });

  test("property: what is laid out is the document's text, over 5000 texts", () => {
    const rng = seededRandom(90);
    for (let i = 0; i < 5000; i++) {
      const typed = randomText(rng);
      const tag = pick(rng, TAGS) as Tag;
      const text = normalizeText(typed, tag);
      const inline = normalizeText(" ", tag) === " ";
      const shown = laidOut(typed, tag);
      if (inline) {
        expect(shown).toBe(text);
        expect(laidOut(typed, tag, true)).toBe(text.startsWith(" ") ? text.slice(1) : text);
      } else {
        // One space at the end of a block's text waits for a word: the document has none yet.
        // Not after a line break: no word could keep it there.
        const trailing = /[ \t\f]+$/.exec(typed);
        const before = trailing === null ? undefined : typed[trailing.index - 1];
        const waits =
          text !== "" &&
          before !== undefined &&
          before !== "\n" &&
          before !== "\r" &&
          before !== "\u0000";
        expect(shown).toBe(waits ? `${text} ` : text);
      }
      // Preserved, the layer lays out the document's text exactly.
      expect(laidOut(typed, tag, false, true)).toBe(normalizeText(typed, tag, true));
      // The ranges are in order, apart, and within the text.
      let end = -1;
      for (const { from, to } of collapsedSpaces(typed, tag, false)) {
        expect(from).toBeGreaterThan(end);
        expect(to).toBeGreaterThan(from);
        expect(to).toBeLessThanOrEqual(typed.length);
        end = to;
      }
    }
  });
});

describe("the change that brings a text in", () => {
  test("equal texts need no change; what they share at both ends stays", () => {
    expect(textChange("same", "same")).toBe(null);
    expect(textChange("Hello world", "Hello there world")).toEqual({
      from: 6,
      to: 6,
      insert: "there ",
    });
    expect(textChange("Hello world", "Hello")).toEqual({ from: 5, to: 11, insert: "" });
    expect(textChange("", "new")).toEqual({ from: 0, to: 0, insert: "new" });
    expect(textChange("aa", "a")).toEqual({ from: 1, to: 2, insert: "" });
  });

  test("a surrogate pair is replaced whole", () => {
    // 😀 and 😁 share their first half; 😀 and 🤀 their second.
    expect(textChange("a😀b", "a😁b")).toEqual({ from: 1, to: 3, insert: "😁" });
    expect(textChange("a😀b", "a🨀b")).toEqual({
      from: 1,
      to: 3,
      insert: "🨀",
    });
  });

  test("property: applying the change gives the new text, over 5000 random pairs", () => {
    const rng = seededRandom(72);
    for (let i = 0; i < 5000; i++) {
      const before = randomText(rng, 8);
      // Often an edit of the same text, as an agent's `set_text` or an undo is.
      const after =
        rng() < 0.7
          ? before.slice(0, int(rng, before.length)) +
            randomText(rng, 3) +
            before.slice(int(rng, before.length))
          : randomText(rng, 8);
      const change = textChange(before, after);
      expect(apply(before, change)).toBe(after);
      if (change === null) continue;
      expect(change.from).toBeLessThanOrEqual(change.to);
      // The replaced range is minimal at both ends, up to a surrogate pair kept whole.
      const kept = before.slice(change.to);
      expect(after.endsWith(kept)).toBe(true);
      expect(after.startsWith(before.slice(0, change.from))).toBe(true);
    }
  });
});

/** The span `change` replaced in `text`, as the editor reads it from its transaction. */
function edit(text: string, change: (tr: Transaction) => Transaction) {
  const transaction = change(EditorState.create({ doc: textToDoc(text) }).tr);
  const after = transaction.doc.textContent;
  return replacedSpan(transaction.mapping.maps, text.length, after.length);
}

describe("where a transaction changed the text (#241)", () => {
  test("deleting either of two identical characters is a span of its own", () => {
    expect(edit("AA", (tr) => tr.delete(0, 1))).toEqual({ from: 0, to: 1 });
    expect(edit("AA", (tr) => tr.delete(1, 2))).toEqual({ from: 1, to: 2 });
    expect(edit("😀😀", (tr) => tr.delete(0, 2))).toEqual({ from: 0, to: 2 });
  });

  test("an insert is where it was made; a replacement covers what it replaced", () => {
    expect(edit("AA", (tr) => tr.insertText("A", 1))).toEqual({ from: 1, to: 1 });
    expect(edit("AAA", (tr) => tr.insertText("A", 0, 2))).toEqual({ from: 0, to: 2 });
  });

  test("several steps give the part of the text before them that they all changed", () => {
    // `abcd`: `b` deleted, then `X` put in after `d` (at 3 once `b` is gone).
    expect(edit("abcd", (tr) => tr.delete(1, 2).insertText("X", 3))).toEqual({ from: 1, to: 4 });
    // A step inside what an earlier one inserted.
    expect(edit("ab", (tr) => tr.insertText("XYZ", 1).delete(2, 3))).toEqual({ from: 1, to: 1 });
  });

  test("no step that replaces anything: no span", () => {
    expect(edit("ab", (tr) => tr)).toBeNull();
  });
});

describe("pasted text", () => {
  test("is plain text: line breaks kept, tabs as spaces unless preserved, U+0000 gone", () => {
    expect(pastedText("one\r\ntwo\nthree\rfour\tfive\u0000")).toBe("one\ntwo\nthree\nfour five");
    expect(pastedText("kept  as\u00a0typed")).toBe("kept  as\u00a0typed");
    expect(pastedText("a\tb\fc", true)).toBe("a\tb\fc");
  });
});

const css = (styles: Styles) => layerCss(styles);

describe("the ranges the layer shows", () => {
  const rich: RichText = {
    text: "a bold word",
    ranges: [{ start: 2, end: 6, styles: { "font-weight": "700", color: "#ff0000" } }],
  };

  test("only what places glyphs: paint stays in the scene", () => {
    expect(layerCss({ "font-weight": "700", color: "#ff0000", "font-size": "20px" })).toBe(
      "font-size: 20px; font-weight: 700",
    );
    expect(layerCss({ color: "#ff0000" })).toBe("");
    expect(layerCss({ "word-spacing": "4px", "-webkit-text-stroke-width": "2px" })).toBe(
      "word-spacing: 4px",
    );
  });

  test("marks follow the document's offsets through the spaces typed", () => {
    expect(layerMarks("a bold word", "p", false, rich, css)).toEqual([
      { from: 2, to: 6, css: "font-weight: 700" },
    ]);
    // Two spaces typed before the word: the document holds one, the range follows its text.
    expect(layerMarks("a  bold word", "p", false, rich, css)).toEqual([
      { from: 3, to: 7, css: "font-weight: 700" },
    ]);
    expect(layerMarks("a bold word", "p", false, { text: rich.text, ranges: [] }, css)).toEqual([]);
    // Paint only: nothing to show in the layer.
    const painted: RichText = {
      text: "ab",
      ranges: [{ start: 0, end: 1, styles: { color: "red" } }],
    };
    expect(layerMarks("ab", "p", false, painted, css)).toEqual([]);
  });

  test("a selection maps to the document's offsets", () => {
    expect(documentSpan("a  bold word", "p", false, 3, 7)).toEqual({ start: 2, end: 6 });
    expect(documentSpan("  ab", "p", false, 0, 4)).toEqual({ start: 0, end: 2 });
    expect(documentSpan("  ab", "p", true, 0, 4)).toEqual({ start: 0, end: 4 });
  });
});

/** A computed style that has `values`, and nothing else. */
const computed = (values: Record<string, string>) => ({
  getPropertyValue: (property: string) => values[property] ?? "",
});

/** A toggle step, as `toggleSteps` gives it. */
const step = (start: number, end: number, property: string, value: string | null) => ({
  start,
  end,
  property,
  value,
});

describe("bold, italic and underline toggles", () => {
  const plain = { bold: false, italic: false, underline: false };
  const rich: RichText = {
    text: "a bold word",
    ranges: [{ start: 2, end: 6, styles: { "font-weight": "700" } }],
  };

  test("on unless every character has it; off removes it, or writes the opposite over a base with it", () => {
    expect(toggleSteps("bold", rich, 0, 6, plain)).toEqual([step(0, 6, "font-weight", "700")]);
    expect(toggleSteps("bold", rich, 2, 6, plain)).toEqual([step(2, 6, "font-weight", null)]);
    expect(toggleSteps("bold", rich, 0, 2, { ...plain, bold: true })).toEqual([
      step(0, 2, "font-weight", "400"),
    ]);
    expect(toggleSteps("italic", rich, 0, 11, plain)).toEqual([
      step(0, 11, "font-style", "italic"),
    ]);
    expect(toggleSteps("underline", rich, 0, 11, { ...plain, underline: true })).toEqual([
      step(0, 11, "text-decoration-line", "none"),
    ]);
    expect(toggleSteps("bold", rich, 3, 3, plain)).toEqual([]);
  });

  test("underline adds or removes its keyword part by part: other decorations stay", () => {
    const struck: RichText = {
      text: "abcd",
      ranges: [{ start: 1, end: 3, styles: { "text-decoration-line": "line-through" } }],
    };
    const line = "text-decoration-line";
    expect(toggleSteps("underline", struck, 0, 4, plain)).toEqual([
      { start: 0, end: 1, property: line, value: "underline" },
      { start: 1, end: 3, property: line, value: "underline line-through" },
      { start: 3, end: 4, property: line, value: "underline" },
    ]);
    const both: RichText = {
      text: "ab",
      ranges: [{ start: 0, end: 2, styles: { [line]: "underline line-through" } }],
    };
    expect(toggleSteps("underline", both, 0, 2, plain)).toEqual([
      { start: 0, end: 2, property: line, value: "line-through" },
    ]);
  });

  test("the base reads the node's computed style", () => {
    expect(baseText(computed({ "font-weight": "700" }))).toEqual({ ...plain, bold: true });
    expect(baseText(computed({ "font-weight": "400", "font-style": "italic" }))).toEqual({
      ...plain,
      italic: true,
    });
    expect(baseText(computed({ "text-decoration-line": "underline line-through" }))).toEqual({
      ...plain,
      underline: true,
    });
  });
});
