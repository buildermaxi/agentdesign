import { describe, expect, test } from "bun:test";
import { createDocument, normalizeText, SCHEMA_VERSION, TAGS } from "../src/index.ts";

describe("createDocument", () => {
  test("returns an empty document at the current schema", () => {
    expect(createDocument()).toEqual({
      schema: SCHEMA_VERSION,
      pages: {},
      nodes: {},
      relations: {},
      tokens: { modes: ["default"], items: {} },
      comments: {},
      meta: {},
    });
  });

  test("returns a new document each time", () => {
    expect(createDocument()).not.toBe(createDocument());
    expect(createDocument().tokens.modes).not.toBe(createDocument().tokens.modes);
  });
});

describe("normalizeText", () => {
  test.each(["p", "button", "div", "h1", "li"] as const)(
    "collapses spaces, keeps line breaks and trims the edges in %s",
    (tag) => {
      expect(normalizeText("  a   b  ", tag)).toBe("a b");
      expect(normalizeText("  a \n b  ", tag)).toBe("a\nb");
    },
  );

  test.each(["span", "a", "label"] as const)(
    "keeps one leading and trailing space in %s",
    (tag) => {
      expect(normalizeText("  a   b  ", tag)).toBe(" a b ");
      expect(normalizeText("  a \n b  ", tag)).toBe(" a\nb ");
    },
  );

  test("treats tab and FF as spaces, CR and CRLF as a line break", () => {
    expect(normalizeText("a\t\f b", "p")).toBe("a b");
    expect(normalizeText("a\r\nb\rc", "p")).toBe("a\nb\nc");
  });

  test("drops the spaces next to a line break, Chrome lays none out at a line's end or start", () => {
    expect(normalizeText("a  \n\n  b", "p")).toBe("a\n\nb");
    expect(normalizeText(" \n ", "span")).toBe("\n");
  });

  test("removes U+0000, including inside a run of whitespace", () => {
    expect(normalizeText("a\u0000b", "p")).toBe("ab");
    expect(normalizeText("a \u0000 b", "p")).toBe("a b");
    expect(normalizeText("\u0000 a", "p")).toBe("a");
  });

  test("keeps U+00A0 and other non-HTML whitespace, even at the edges", () => {
    expect(normalizeText("\u00a0a\u00a0\u00a0b\u00a0", "p")).toBe("\u00a0a\u00a0\u00a0b\u00a0");
    expect(normalizeText(" \u00a0 a \u2003 ", "p")).toBe("\u00a0 a \u2003");
    expect(normalizeText("a\vb", "p")).toBe("a\vb");
  });

  test("returns an empty string for spaces only, except one space in an inline tag", () => {
    expect(normalizeText(" \t\f ", "p")).toBe("");
    expect(normalizeText(" \t\f ", "span")).toBe(" ");
  });

  test("preserved text keeps its spaces, tabs and edges: only U+0000 and CR change", () => {
    expect(normalizeText("  a \t\n  b  ", "p", true)).toBe("  a \t\n  b  ");
    expect(normalizeText("a\u0000\r\nb\rc", "div", true)).toBe("a\nb\nc");
  });

  test("text without a line break reads as before line breaks existed", () => {
    for (const sample of ["  a  b  ", "\u00a0x", " ", "a\tb"]) {
      for (const tag of TAGS) {
        const old = sample.replaceAll(/[ \t\n\r\f]{2,}|[\t\n\r\f]/g, " ");
        const trimmed = ["span", "a", "label"].includes(tag)
          ? old
          : old.replace(/^ /, "").replace(/ $/, "");
        expect(normalizeText(sample, tag)).toBe(trimmed);
      }
    }
  });

  test("is idempotent", () => {
    const samples = [
      "  a \n b  ",
      "a\u0000b",
      " \u0000 ",
      "\u00a0 x \u00a0",
      "",
      " ",
      "a  \r\n",
      "\n \n",
    ];
    for (const tag of TAGS) {
      for (const sample of samples) {
        for (const preserve of [false, true]) {
          const once = normalizeText(sample, tag, preserve);
          expect(normalizeText(once, tag, preserve)).toBe(once);
        }
      }
    }
  });
});
