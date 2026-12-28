import { describe, expect, test } from "bun:test";
import { type DeclarationReason, MVP_PROPERTIES, validateDeclaration } from "../src/index.ts";
import { CSS_EXAMPLES, cssValueVariants } from "../src/testing.ts";
import { seededRandom } from "./helpers.ts";

function expectAccepted(property: string, value: string, canonical: string): void {
  expect(validateDeclaration(property, value)).toEqual({ ok: true, value: canonical });
}

function expectRejected(property: string, value: string, reason: DeclarationReason): void {
  expect(validateDeclaration(property, value)).toEqual({
    ok: false,
    diagnostic: { property, value, reason, message: expect.any(String) },
  });
}

const TABLE = CSS_EXAMPLES;

describe("MVP_PROPERTIES", () => {
  test("lists exactly the 117 longhands: the base list, the Image's, the second and third waves", () => {
    expect(MVP_PROPERTIES).toHaveLength(117);
    expect(new Set(MVP_PROPERTIES).size).toBe(117);
    expect<string[]>([...MVP_PROPERTIES].toSorted()).toEqual(Object.keys(TABLE).toSorted());
  });
});

describe("validateDeclaration: every MVP property", () => {
  for (const property of MVP_PROPERTIES) {
    const { accepted, rejected } = TABLE[property] ?? { accepted: [], rejected: [] };

    test(`${property} accepts at least one value, in canonical form`, () => {
      expect(accepted.length).toBeGreaterThan(0);
      for (const [value, canonical] of accepted) expectAccepted(property, value, canonical);
    });

    test(`${property} rejects at least one value, with its reason`, () => {
      expect(rejected.length).toBeGreaterThan(0);
      for (const [value, reason] of rejected) expectRejected(property, value, reason);
    });

    test(`${property}: the canonical form is canonical`, () => {
      for (const [, canonical] of accepted) expectAccepted(property, canonical, canonical);
    });
  }
});

describe("validateDeclaration: required cases", () => {
  test.each([
    ["width", "10pt", "unsupported-unit"],
    ["width", "calc(100% -4px)", "invalid-value"],
    ["color", "lab(50% 0 0)", "unsupported-function"],
    ["display", "contents", "unsupported-value"],
    ["position", "fixed", "unsupported-value"],
    ["width", "inherit", "unsupported-value"],
    ["padding-top", "-4px", "invalid-value"],
    ["float", "left", "unsupported-property"],
  ] as const)("%s: %s → %s", (property, value, reason) => {
    expectRejected(property, value, reason);
  });

  test.each([
    ["color", "RED", "red"],
    ["color", "#FFF", "#fff"],
    ["width", "10PX", "10px"],
    ["font-family", "Inter,  'Helvetica Neue', sans-serif", 'Inter,"Helvetica Neue",sans-serif'],
  ] as const)("%s: %s is stored as %s", (property, value, canonical) => {
    expectAccepted(property, value, canonical);
  });

  test.each([
    ["max-width", "none"],
    ["line-height", "normal"],
    ["line-height", "1.5"],
    ["width", "fit-content"],
    ["width", "50%"],
    ["margin-left", "auto"],
    ["margin-top", "-4px"],
    ["box-shadow", "0 1px 2px 0 rgba(0,0,0,.5), inset 0 0 0 1px #000"],
  ] as const)("accepts %s: %s", (property, value) => {
    expect(validateDeclaration(property, value).ok).toBe(true);
  });
});

describe("validateDeclaration: rules", () => {
  test("enforces the ≥ 0 ranges css-tree's grammar misses", () => {
    for (const [property, value] of [
      ["flex-grow", "-1"],
      ["flex-shrink", "-0.5"],
      ["row-gap", "-1%"],
      ["column-gap", "-4px"],
      ["border-top-width", "-1px"],
      ["line-height", "-1"],
      ["box-shadow", "0 0 -1px red"],
      ["box-shadow", "1px 1px 1px red, 0 0 -2px blue"],
    ]) {
      expectRejected(property as string, value as string, "invalid-value");
    }
    // Negative values stay accepted where CSS allows them, and `-0` is zero.
    expectAccepted("margin-top", "-1%", "-1%");
    expectAccepted("letter-spacing", "-1px", "-1px");
    expectAccepted("box-shadow", "-1px -1px 2px -3px red", "-1px -1px 2px -3px red");
    expectAccepted("flex-grow", "-0", "-0");
  });

  test("checks the rules in order", () => {
    // Grammar before keywords, keywords before units, units before functions.
    expectRejected("display", "10em", "invalid-value");
    expectRejected("width", "calc(1pt + 1px)", "unsupported-unit");
    expectRejected("width", "calc(1px + 1)", "invalid-value");
    expectRejected("transform", "rotate3d(1, 1, 1, 10grad)", "unsupported-function");
    expectRejected("transform", "translate3d(1pt, 0, 0)", "unsupported-unit");
  });

  test("rejects every CSS-wide keyword, whatever its case", () => {
    for (const keyword of ["inherit", "initial", "unset", "revert", "revert-layer", "Initial"]) {
      expectRejected("color", keyword, "unsupported-value");
    }
  });

  test("keeps the case of font-family names, not of other identifiers", () => {
    expectAccepted("font-family", 'SF Pro, "Inter"', 'SF Pro,"Inter"');
    expectAccepted("color", "AliceBlue", "aliceblue");
  });

  test("does no semantic conversion", () => {
    expectAccepted("width", "0px", "0px");
    expectAccepted("color", "#fff", "#fff");
    expectAccepted("font-weight", "normal", "normal");
  });

  test("property names are exact: only lowercase longhands", () => {
    expectRejected("Color", "red", "unsupported-property");
    expectRejected("padding", "8px", "unsupported-property");
    expectRejected("--x", "1", "unsupported-property");
  });

  test("rejects a lone `+` or `-`, which css-tree 3.2.1 reads as a number", () => {
    for (const [property, value] of [
      ["opacity", "+"],
      ["flex-grow", " - "],
      ["line-height", "+"],
      ["z-index", "-"],
      ["width", "1px +"],
    ]) {
      expectRejected(property as string, value as string, "invalid-value");
    }
  });

  test("rejects var(): it is not a literal", () => {
    expectRejected("color", "var(--c)", "unsupported-function");
  });

  test("rejects unreadable or empty values", () => {
    for (const value of ["", "   ", "red !important", "1px )", "{}", "10px;"]) {
      expectRejected("color", value, "invalid-value");
    }
  });

  test("rejects a value left open, which would swallow the next declaration once serialized", () => {
    expectRejected("color", "rgb(0,0,0", "invalid-value");
    expectRejected("color", "red /* x", "invalid-value");
    expectRejected("color", "red /*", "invalid-value");
    expectRejected("font-family", '"abc', "invalid-value");
    expectRejected("font-family", "'Inter", "invalid-value");
    expectRejected("box-shadow", "0 0 1px rgba(0,0,0,.5", "invalid-value");
    // Closed comments and strings stay accepted.
    expectAccepted("color", "red /* ok */", "red");
    expectAccepted("font-family", '"a)b"', '"a)b"');
  });

  test("keeps the received property and value in the diagnostic", () => {
    const result = validateDeclaration("width", "  10PT ");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostic.property).toBe("width");
      expect(result.diagnostic.value).toBe("  10PT ");
      expect(result.diagnostic.message).toContain("10PT");
    }
  });
});

describe("validateDeclaration: variants of the examples", () => {
  test("never throw, and an accepted variant is canonical (fixed seed)", () => {
    for (const [property, value] of cssValueVariants(seededRandom(56), 20)) {
      const result = validateDeclaration(property, value);
      if (result.ok) expect(validateDeclaration(property, result.value)).toEqual(result);
      else expect(result.diagnostic.value).toBe(value);
    }
  });
});

describe("validateDeclaration: random input", () => {
  const PIECES = [
    "1px",
    "-2PX",
    "0",
    "50%",
    "1.5",
    "em",
    "auto",
    "none",
    "red",
    "#FfF",
    "rgb(",
    "rgba(0,0,0,.5)",
    "hsl(",
    "calc(",
    "var(--x",
    ")",
    "(",
    "[",
    "]",
    "{",
    "}",
    ",",
    "/",
    ";",
    "!",
    "important",
    "'",
    '"',
    "\\",
    "/*",
    "*/",
    " ",
    "\t",
    "\n",
    "url(",
    "inherit",
    "solid",
    "inset",
    "Inter",
    "-",
    "+",
    "e",
    ".",
    "\u0000",
    "é",
    "😀",
  ];

  test("never throws, and an accepted value is canonical (fixed seed)", () => {
    const random = seededRandom(35);
    for (let i = 0; i < 3000; i++) {
      const property = MVP_PROPERTIES[Math.floor(random() * MVP_PROPERTIES.length)] as string;
      let value = "";
      const length = 1 + Math.floor(random() * 6);
      for (let j = 0; j < length; j++) value += PIECES[Math.floor(random() * PIECES.length)];
      const result = validateDeclaration(property, value);
      if (result.ok) {
        expect(validateDeclaration(property, result.value)).toEqual(result);
      } else {
        expect(result.diagnostic.property).toBe(property);
        expect(result.diagnostic.value).toBe(value);
      }
    }
  });
});
