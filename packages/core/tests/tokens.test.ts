import { describe, expect, test } from "bun:test";
import { resolveToken, TOKEN_TYPES, type Tokens, validateTokenValue } from "../src/index.ts";
import { growthRatio } from "./helpers.ts";

describe("validateTokenValue", () => {
  test.each([
    ["color", ["#3366FF", "red", "rgba(0,0,0,.5)", "transparent"], ["10px", "lab(50% 0 0)"]],
    [
      "dimension",
      ["8px", "-4PX", "50%", "0", "1.5rem", "2EM"],
      ["1pt", "1vw", "1", "auto", "1px 2px"],
    ],
    ["number", ["1.5", "0", "-2"], ["1px", "50%", "one"]],
    ["fontFamily", ["Inter, 'Helvetica Neue', sans-serif"], ["10px", "inherit"]],
    ["fontWeight", ["600", "bold"], ["heavy", "1001"]],
    ["shadow", ["0 1px 2px rgba(0,0,0,.2)", "none"], ["red", "0 0 1pt red"]],
    [
      "gradient",
      [
        "linear-gradient(to right, #fff, #000)",
        "radial-gradient(red, blue)",
        "conic-gradient(red, blue)",
      ],
      [
        "none",
        "red",
        `url(asset://${"0".repeat(64)})`,
        "linear-gradient(red, blue), linear-gradient(red, blue)",
        "repeating-linear-gradient(red, blue 4px)",
      ],
    ],
  ] as const)("%s", (type, accepted, rejected) => {
    for (const value of accepted) {
      expect(validateTokenValue(type, value)).toEqual({ ok: true, value: expect.any(String) });
    }
    for (const value of rejected) {
      expect(validateTokenValue(type, value)).toEqual({
        ok: false,
        reason: "invalid-token-value",
        message: expect.any(String),
      });
    }
  });

  test.each([
    ["color", "#3366FF", "#3366ff"],
    ["color", "RED", "red"],
    ["dimension", "-4PX", "-4px"],
    ["dimension", " 50% ", "50%"],
    ["number", "1.5", "1.5"],
    ["fontFamily", "Inter,  'Helvetica Neue', sans-serif", 'Inter,"Helvetica Neue",sans-serif'],
    ["fontWeight", "BOLD", "bold"],
    ["shadow", "0 1PX 2px RGBA(0,0,0,.2)", "0 1px 2px rgba(0,0,0,.2)"],
  ] as const)("returns a %s value in canonical form: %p", (type, value, canonical) => {
    expect(validateTokenValue(type, value)).toEqual({ ok: true, value: canonical });
  });

  test("a value ending in `!important` says to remove it (#129)", () => {
    expect(validateTokenValue("color", "red !important")).toEqual({
      ok: false,
      reason: "invalid-token-value",
      message: "`red !important`: remove `!important`, a token's value takes no flag.",
    });
  });

  test("an escaped `!` is part of a font family, not the flag (#129)", () => {
    expect(validateTokenValue("fontFamily", "A\\!important").ok).toBe(true);
  });

  test("covers every token type", () => {
    expect([...TOKEN_TYPES]).toEqual([
      "color",
      "dimension",
      "number",
      "fontFamily",
      "fontWeight",
      "shadow",
      "gradient",
    ]);
  });

  test("rejects a value left open", () => {
    for (const [type, value] of [
      ["color", "rgb(0,0,0"],
      ["color", "red /*"],
      ["dimension", "8px /* x"],
      ["number", "1 /*"],
      ["fontFamily", "'Inter"],
      ["shadow", "0 0 1px rgba(0,0,0,.5"],
    ] as const) {
      expect(validateTokenValue(type, value)).toMatchObject({
        ok: false,
        reason: "invalid-token-value",
      });
    }
  });

  test("accepts an alias, the whole value, for every type, and refuses any other `var()`", () => {
    for (const type of TOKEN_TYPES) {
      expect(validateTokenValue(type, "VAR( --other )")).toEqual({
        ok: true,
        value: "var(--other)",
        alias: "--other",
      });
      for (const value of ["var(--other, red)", "var(other)", "calc(var(--other) * 2)"]) {
        expect(validateTokenValue(type, value)).toMatchObject({
          ok: false,
          reason: "invalid-token-value",
        });
      }
    }
  });
});

describe("resolveToken", () => {
  const tokens: Tokens = {
    modes: ["default"],
    items: { "--c": { type: "color", values: { default: "#fff" } } },
  };

  test("gives the literal value of the default mode", () => {
    expect(resolveToken(tokens, "--c")).toEqual({ ok: true, value: "#fff" });
  });

  test("reports an unknown token", () => {
    for (const name of ["--d", "--C", "constructor", "__proto__", "toString"]) {
      expect(resolveToken(tokens, name)).toEqual({
        ok: false,
        reason: "unknown-token",
        message: expect.any(String),
      });
    }
  });
});

/** Resolves the first of `size` tokens that point to one another. */
const resolveChain = (size: number) => {
  const items: Tokens["items"] = {};
  for (let i = 0; i < size; i++) {
    const value = i === size - 1 ? "1px" : `var(--t${i + 1})`;
    items[`--t${i}`] = { type: "dimension", values: { default: value } };
  }
  expect(resolveToken({ modes: ["default"], items }, "--t0")).toEqual({ ok: true, value: "1px" });
};

test("a long chain of aliases is followed in linear time", () => {
  expect(growthRatio(resolveChain, 2000, 16_000)).toBeLessThan(24);
}, 60_000);
