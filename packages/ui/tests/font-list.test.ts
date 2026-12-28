import { describe, expect, test } from "bun:test";
import { type FontFamilies, fontFamilyList, validateDeclaration } from "@opendesign/core";
import {
  familyWeights,
  type FontEntry,
  fontEntries,
  fontStack,
  matchFonts,
  quotedFamily,
  shownFamily,
  weightsFor,
} from "../src/font-list.ts";

const regular = { weight: 400, style: "normal" } as const;
const bold = { weight: 700, style: "normal" } as const;
const FAMILIES: FontFamilies = {
  installed: [
    { family: "Verdana", faces: [bold, regular, { weight: 400, style: "italic" }] },
    { family: ".Hidden", faces: [regular] },
    { family: "Inter", faces: [regular] },
  ],
  installedError: null,
  google: ["Roboto 2", "Roboto 10", "Inter", "Lora"].map((family) => ({
    family,
    faces: [regular],
  })),
};

/** The families a search finds, in order. */
const search = (entries: readonly FontEntry[], query: string) =>
  matchFonts(entries, query).map((one) => one.family);

/** The families of a stack, in order. */
const names = (value: string) => fontFamilyList(value)?.map((one) => one.name);

describe("the font list", () => {
  const entries = fontEntries(FAMILIES, [
    { family: "Lora", ...bold, src: "a" },
    { family: "Lora", ...regular, src: "b" },
    { family: "inter", ...bold, src: "c" },
  ]);

  test("each family once, the computer's first, by name", () => {
    expect(entries.map(({ family, source }) => [family, source])).toEqual([
      ["Inter", "installed"],
      ["Lora", "cached"],
      ["Verdana", "installed"],
      ["Roboto 2", "google"],
      ["Roboto 10", "google"],
    ]);
    expect(fontEntries(null, [])).toEqual([]);
  });

  test("a search finds names that start with it first, then those that hold it", () => {
    expect(search(entries, " r")).toEqual(["Roboto 2", "Roboto 10", "Inter", "Lora", "Verdana"]);
    expect(search(entries, "ROBOTO 1")).toEqual(["Roboto 10"]);
    expect(search(entries, "")).toHaveLength(5);
  });

  test("the weights of the first family, or all where the app knows none", () => {
    expect(familyWeights("Verdana, serif", entries)).toEqual([400, 700]);
    expect(familyWeights("serif", entries)).toBeNull();
    expect(familyWeights("Nowhere, Verdana", entries)).toBeNull();
    expect(weightsFor("verdana", entries)).toEqual([
      { value: "400", label: "400 Regular" },
      { value: "700", label: "700 Bold" },
    ]);
    expect(weightsFor(null, entries)).toHaveLength(9);
  });

  test("the stack a pick writes is accepted by `core`, and keeps the fallbacks", () => {
    expect(names(fontStack(null, "Lora"))).toEqual(["Lora", "sans-serif"]);
    expect(names(fontStack("Inter, Georgia, serif", "Lora"))).toEqual(["Lora", "Georgia", "serif"]);
    // Picked again, or already a fallback: once.
    expect(names(fontStack("Inter, Lora, serif", "Lora"))).toEqual(["Lora", "serif"]);
    expect(names(fontStack("system-ui, sans-serif", "Lora"))).toEqual([
      "Lora",
      "system-ui",
      "sans-serif",
    ]);
    for (const family of ["Roboto 10", 'A "quoted" \\ name', "serif", "123"]) {
      const value = fontStack("Inter, serif", family);
      const result = validateDeclaration("font-family", value);
      expect(result.ok).toBe(true);
      expect(fontFamilyList(value)?.[0]).toEqual({ name: family, generic: false });
    }
    expect(quotedFamily("Lora")).toBe('"Lora"');
    expect(shownFamily('"Inter Tight",serif')).toBe("Inter Tight");
  });
});
