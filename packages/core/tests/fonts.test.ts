import { describe, expect, test } from "bun:test";
import {
  faceOfStyleName,
  firstNamedFamily,
  fontFamilyList,
  fontFamilyValues,
  isGoogleFamilyName,
  validateDeclaration,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

/** The canonical form a `font-family` value is stored in. */
function stored(value: string): string {
  const result = validateDeclaration("font-family", value);
  if (!result.ok) throw new Error(result.diagnostic.message);
  return result.value;
}

describe("fontFamilyList", () => {
  test.each([
    [`"Helvetica Neue", Inter , sans-serif`, ["Helvetica Neue", "Inter", "sans-serif"]],
    ["Open   Sans,serif", ["Open Sans", "serif"]],
    [`'A b'`, ["A b"]],
    [`"a\\"b"`, [`a"b`]],
    // Quoted, a generic name is a family like any other.
    [`"serif", system-ui`, ["serif", "system-ui"]],
    // Escapes read as the browser reads them.
    [`Int\\65 r, Open\\ Sans`, ["Inter", "Open Sans"]],
  ])("reads %s, as written and as stored", (value, names) => {
    for (const each of [value, stored(value)]) {
      expect(fontFamilyList(each)?.map((entry) => entry.name)).toEqual(names);
    }
  });

  test("tells generic families apart, unquoted and in any case only", () => {
    expect(fontFamilyList(`Serif, "sans-serif", SYSTEM-UI, -apple-system, ui-rounded`)).toEqual([
      { name: "Serif", generic: true },
      { name: "sans-serif", generic: false },
      { name: "SYSTEM-UI", generic: true },
      { name: "-apple-system", generic: true },
      { name: "ui-rounded", generic: true },
    ]);
  });

  test.each(["var(--font)", "", "Inter,", ", Inter", `"A" b`, `a "B"`, "Inter, 12px", "a,,b"])(
    "is undefined for %j",
    (value) => {
      expect(fontFamilyList(value)).toBeUndefined();
    },
  );
});

describe("firstNamedFamily", () => {
  test.each([
    [`Inter, "Helvetica Neue", sans-serif`, "Inter"],
    [`sans-serif, Inter`, "Inter"],
    [`system-ui, -apple-system, sans-serif`, undefined],
    [`"Open Sans"`, "Open Sans"],
    ["var(--font)", undefined],
  ])("%s means %s", (value, family) => {
    expect(firstNamedFamily(value)).toBe(family);
  });
});

/** Tokens in two modes, an alias, and styles naming families directly and through a token. */
function fixture() {
  const w = workspace();
  w.ok("addMode", { name: "dark" });
  w.ok("setToken", { name: "--body", type: "fontFamily", value: "Inter, sans-serif" });
  w.ok("setToken", { name: "--alias", type: "fontFamily", value: "var(--body)" });
  w.ok("setToken", { name: "--alias", type: "fontFamily", value: `"Lora"`, mode: "dark" });
  const html =
    `<div style="font-family: 'Open Sans', Arial, serif"><p style="font-family: var(--alias)">` +
    `a</p><p style="font-family: INTER">b</p></div>`;
  w.ok("insertHtml", { parent: w.page(), html });
  return w.doc;
}

describe("fontFamilyValues", () => {
  test("a token stands for its value in each mode, aliases followed", () => {
    const doc = fixture();
    expect(fontFamilyValues(doc, "var(--alias)")).toEqual(["Inter,sans-serif", `"Lora"`]);
    expect(fontFamilyValues(doc, "Arial")).toEqual(["Arial"]);
    // A token with fallback families after it (#160).
    expect(fontFamilyValues(doc, "var(--alias),Arial")).toEqual([
      "Inter,sans-serif,Arial",
      `"Lora",Arial`,
    ]);
    expect(fontFamilyValues(doc, "var(--nope),Arial")).toEqual([]);
    expect(fontFamilyValues(doc, "var(--nope)")).toEqual([]);
  });
});

describe("faceOfStyleName", () => {
  test.each([
    ["Regular", 400, "normal"],
    ["Book", 400, "normal"],
    ["Italic", 400, "italic"],
    ["Bold", 700, "normal"],
    ["Bold Italic", 700, "italic"],
    ["BoldOblique", 700, "italic"],
    ["Thin", 100, "normal"],
    ["ExtraLight", 200, "normal"],
    ["Ultra Light Italic", 200, "italic"],
    ["Light", 300, "normal"],
    ["Medium", 500, "normal"],
    ["SemiBold", 600, "normal"],
    ["Demi Bold Italic", 600, "italic"],
    ["Extra-Bold", 800, "normal"],
    ["Black", 900, "normal"],
    ["Heavy Italic", 900, "italic"],
  ])("%s is %d %s", (name, weight, style) => {
    expect<unknown>(faceOfStyleName(name)).toEqual({ weight, style });
  });
});

describe("isGoogleFamilyName", () => {
  test.each(["Inter", "Open Sans", "M PLUS 1p", "Noto Sans JP"])("accepts %s", (name) => {
    expect(isGoogleFamilyName(name)).toBe(true);
  });
  test.each([
    "",
    " Inter",
    "Inter ",
    "Open  Sans",
    "Inter;",
    `"Inter"`,
    "Ïnter",
    "A".repeat(65),
    1,
  ])("rejects %j", (name) => {
    expect(isGoogleFamilyName(name)).toBe(false);
  });
});
