import { describe, expect, test } from "bun:test";
import {
  colorKey,
  colorsIn,
  holdsColors,
  MVP_PROPERTIES,
  type Tokens,
  validateDeclaration,
} from "../src/index.ts";
import { CSS_EXAMPLES, EXAMPLE_TOKENS } from "../src/testing.ts";
import { cpuMs, growthRatio } from "./helpers.ts";

const TOKENS = EXAMPLE_TOKENS as Tokens;

const mixed = (depth: number) =>
  `${"color-mix(in srgb, ".repeat(depth)}red${", blue)".repeat(depth)}`;
/** More mixes in one another than a style may have. */
const readMixes = (depth: number) => void colorKey(mixed(depth));

/** A channel of `size` digits, with a unit no color takes. */
const readDigits = (size: number) =>
  expect(colorKey(`rgb(${"1".repeat(size)}x 1 1)`)).toBeUndefined();

describe("colorKey", () => {
  test("a long number is read in linear time", () => {
    expect(growthRatio(readDigits, 2000, 16_000)).toBeLessThan(24);
  }, 60_000);

  test("mixes nested in one another are read in linear time", () => {
    expect(validateDeclaration("color", mixed(150)).ok).toBe(true);
    expect(colorKey(mixed(150))).toBe("#0000ff");
    expect(growthRatio(readMixes, 400, 3200)).toBeLessThan(24);
  }, 60_000);

  test("a number is written as CSS writes one", () => {
    for (const text of ["rgb(1.5 1 1)", "rgb(+1.5 1e0 1)", "rgb(1 .5 1)", "rgb(1. 1 1)"]) {
      expect([text, colorKey(text)]).not.toEqual([text, undefined]);
    }
    for (const text of ["rgb(. 1 1)", "rgb(1.2.3 1 1)", "rgb(1e 1 1)"]) {
      expect([text, colorKey(text)]).toEqual([text, undefined]);
    }
  });

  test.each([
    ["#6b655d", ["#6B655D", "rgb(107, 101, 93)", "rgb(107 101 93)", "hsl(34.3, 7%, 39.2%)"]],
    ["#cccccc", ["#ccc", "#CCCF", "rgb(204, 204, 204)", "rgb(80% 80% 80%)"]],
    ["#ff0000", ["red", "Red", "hsl(0 100% 50%)", "hsl(360deg, 100%, 50%)", "rgba(255, 0, 0, 1)"]],
    ["#00000080", ["rgb(0 0 0 / 50%)", "rgba(0, 0, 0, 0.5)", "#00000080"]],
    ["#00000000", ["transparent", "#0000", "rgba(0,0,0,0)"]],
  ])("%s is one key however it is written", (key, written) => {
    for (const text of written) expect([text, colorKey(text)]).toEqual([text, key]);
  });

  test("a channel or an alpha halfway between two steps rounds one way, however it is computed", () => {
    // 10% of 255 is 25.5, which a conversion gives as 25.499999999999908.
    for (const text of ["hsl(6 100% 50%)", "rgb(100% 10% 0%)", "rgb(255 25.5 0)"]) {
      expect([text, colorKey(text)]).toEqual([text, "#ff1a00"]);
    }
    for (const text of ["color-mix(in srgb,red,transparent 90%)", "rgb(255 0 0 / 10%)"]) {
      expect([text, colorKey(text)]).toEqual([text, "#ff00001a"]);
    }
    // Two steps next to each other stay two colors.
    expect(colorKey("rgb(255 25.49 0)")).toBe("#ff1900");
    expect(colorKey("rgb(255 25 0)")).not.toBe(colorKey("rgb(255 26 0)"));
    expect(colorKey("#ff000019")).not.toBe(colorKey("#ff00001a"));
  });

  test("a mix in a mix is read once, not twice at each level", () => {
    let mix = "red";
    for (let i = 0; i < 20; i++) mix = `color-mix(in srgb,${mix},blue)`;
    const started = cpuMs();
    expect(colorKey(mix)).toBe("#0000ff");
    // Under a millisecond alone; 3 seconds read twice at each of the 20 levels.
    expect(cpuMs() - started).toBeLessThan(500);
  });

  test("what is no fixed color has none", () => {
    for (const text of [
      "currentcolor",
      "var(--brand)",
      "#6b655",
      "6b655d",
      "8px",
      "",
      "constructor",
    ]) {
      expect([text, colorKey(text)]).toEqual([text, undefined]);
    }
  });
});

/** Each color of `value`: its key, then the tokens that hold it. */
const held = (value: string, mode = "light") =>
  colorsIn(value, TOKENS, mode).map(({ key, tokens }) => [key].concat(tokens));

describe("colorsIn", () => {
  test("literals: the value, or the parts of one", () => {
    expect(held("red")).toEqual([["#ff0000"]]);
    expect(held("0 1px 2px #000,inset 0 0 1px rgb(0 0 0/50%)")).toEqual([
      ["#000000"],
      ["#00000080"],
    ]);
    expect(held("linear-gradient(to right,red,#00f 50%)")).toEqual([["#ff0000"], ["#0000ff"]]);
    // A mix, and what it mixes.
    expect(held("color-mix(in srgb,white,black)")).toEqual([["#808080"], ["#ffffff"], ["#000000"]]);
    expect(held("none")).toEqual([]);
    expect(held("currentcolor")).toEqual([]);
  });

  test("through tokens, in the mode asked, the token of each color named", () => {
    expect(held("var(--line)")).toEqual([["#d0d5dd", "--line"]]);
    expect(held("var(--line)", "dark")).toEqual([["#344054", "--line"]]);
    // An alias: the token the style names.
    expect(held("var(--edge)")).toEqual([["#d0d5dd", "--edge"]]);
    expect(held("0 0 1px var(--line),0 0 1px red")).toEqual([["#d0d5dd", "--line"], ["#ff0000"]]);
    // Tokens of other types hold colors too.
    expect(held("var(--sunset)")).toEqual([
      ["#ff0000", "--sunset"],
      ["#0000ff", "--sunset"],
    ]);
    expect(held("var(--lift)", "dark")).toEqual([["#00000080", "--lift"]]);
    // A token that is a part of a color.
    expect(held("rgb(0 0 0/var(--fade))")).toEqual([["#00000066", "--fade"]]);
    expect(held("var(--missing)")).toEqual([]);
    expect(held("var(--line)", "no such mode")).toEqual([]);
  });
});

test("holdsColors knows every property whose examples hold a color", () => {
  const colored = MVP_PROPERTIES.filter((property) =>
    CSS_EXAMPLES[property]?.accepted.some(
      // `Linen` in a family is a name.
      ([value]) => property !== "font-family" && colorsIn(value, TOKENS, "light").length > 0,
    ),
  );
  expect(colored.filter((property) => !holdsColors(property))).toEqual([]);
  // The one no example shows.
  expect(
    MVP_PROPERTIES.filter((property) => holdsColors(property) && !colored.includes(property)),
  ).toEqual(["backdrop-filter"]);
  expect(validateDeclaration("backdrop-filter", "drop-shadow(0 0 1px red)").ok).toBe(true);
});
