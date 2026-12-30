import { describe, expect, test } from "bun:test";
import {
  type CssDiagnostic,
  type CssDiagnosticReason,
  isShorthand,
  normalizeDeclarations,
  parseDeclarationList,
  parseInlineStyle,
  serializeInlineStyle,
  SHORTHAND_LONGHANDS,
  SHORTHANDS,
  type Styles,
  resolveStyleValue,
  tokenReference,
  tokenReferences,
  type Tokens,
  validateStyle,
} from "../src/index.ts";
import { EXAMPLE_TOKENS, TOKEN_EXAMPLES } from "../src/testing.ts";
import { growthRatio, seededRandom } from "./helpers.ts";

const TOKENS: Tokens = {
  modes: ["default"],
  items: {
    "--c": { type: "color", values: { default: "#3366FF" } },
    "--space": { type: "dimension", values: { default: "8px" } },
    "--half": { type: "dimension", values: { default: "50%" } },
    "--font": { type: "fontFamily", values: { default: "Inter, sans-serif" } },
    "--weight": { type: "fontWeight", values: { default: "600" } },
    "--shadow": { type: "shadow", values: { default: "0 1px 2px rgba(0,0,0,.2)" } },
    "--ratio": { type: "number", values: { default: "1.5" } },
  },
};

/** `parseInlineStyle` with the test tokens. */
function parse(text: string, tokens: Tokens = TOKENS) {
  return parseInlineStyle(text, tokens);
}

function expectStyles(text: string, styles: Styles): void {
  expect(parse(text)).toEqual({ styles, diagnostics: [] });
}

/** Expects one diagnostic for `property: value` with `reason`, and `styles` kept. */
function expectRejected(
  text: string,
  reason: CssDiagnosticReason,
  styles: Styles = {},
): CssDiagnostic {
  const result = parse(text);
  expect(result.styles).toEqual(styles);
  expect(result.diagnostics).toHaveLength(1);
  const diagnostic = result.diagnostics[0] as CssDiagnostic;
  expect(diagnostic.reason).toBe(reason);
  return diagnostic;
}

const sides = (prefix: string, [top, right, bottom, left]: string[], suffix = "") => ({
  [`${prefix}top${suffix}`]: top as string,
  [`${prefix}right${suffix}`]: right as string,
  [`${prefix}bottom${suffix}`]: bottom as string,
  [`${prefix}left${suffix}`]: left as string,
});

const border = (width: string, style: string, color: string) => ({
  ...sides("border-", [width, width, width, width], "-width"),
  ...sides("border-", [style, style, style, style], "-style"),
  ...sides("border-", [color, color, color, color], "-color"),
});

const radius = ([tl, tr, br, bl]: readonly string[]) => ({
  "border-top-left-radius": tl as string,
  "border-top-right-radius": tr as string,
  "border-bottom-right-radius": br as string,
  "border-bottom-left-radius": bl as string,
});

describe("normalizeDeclarations: reading order", () => {
  test("a later longhand overwrites the side a shorthand set", () => {
    expectStyles("padding: 8px; padding-left: 0", sides("padding-", ["8px", "8px", "8px", "0"]));
  });

  test("a later shorthand overwrites an earlier longhand", () => {
    expectStyles("padding-left: 0; padding: 8px", sides("padding-", ["8px", "8px", "8px", "8px"]));
  });

  test("takes the declarations parseDeclarationList reads", () => {
    const { declarations } = parseDeclarationList("color: RED; color: blue; width: 10PX");
    expect(normalizeDeclarations(declarations)).toEqual({
      styles: { color: "blue", width: "10px" },
      diagnostics: [],
    });
  });

  test("accepts declarations without the important flag", () => {
    expect(normalizeDeclarations([{ property: "color", value: "red" }])).toEqual({
      styles: { color: "red" },
      diagnostics: [],
    });
  });
});

describe("normalizeDeclarations: box shorthands", () => {
  test.each([
    ["margin", "margin-", ""],
    ["padding", "padding-", ""],
    ["inset", "", ""],
  ] as const)("%s takes 1 to 4 values", (property, prefix, suffix) => {
    const cases: [string, string[]][] = [
      ["1px", ["1px", "1px", "1px", "1px"]],
      ["1px 2px", ["1px", "2px", "1px", "2px"]],
      ["1px 2px 3px", ["1px", "2px", "3px", "2px"]],
      ["1px 2px 3px 4PX", ["1px", "2px", "3px", "4px"]],
    ];
    for (const [value, expected] of cases) {
      expectStyles(`${property}: ${value}`, sides(prefix, expected, suffix));
    }
    expectRejected(`${property}: 1px 2px 3px 4px 5px`, "invalid-value");
    expectRejected(`${property}: 1px, 2px`, "invalid-value");
  });

  test("margin: 8px auto is accepted", () => {
    expectStyles("margin: 8px auto", sides("margin-", ["8px", "auto", "8px", "auto"]));
  });

  test("padding: 8px auto is rejected in full, with one diagnostic", () => {
    const diagnostic = expectRejected("padding: 8px auto; color: red", "invalid-value", {
      color: "red",
    });
    expect(diagnostic.property).toBe("padding");
    expect(diagnostic.value).toBe("8px auto");
  });

  test("gap takes 1 or 2 values", () => {
    expectStyles("gap: 8px", { "row-gap": "8px", "column-gap": "8px" });
    expectStyles("gap: 8px 4%", { "row-gap": "8px", "column-gap": "4%" });
    expectRejected("gap: 1px 2px 3px", "invalid-value");
    expectRejected("gap: 1pt", "unsupported-unit");
  });

  test("overflow takes 1 or 2 values", () => {
    expectStyles("overflow: hidden", { "overflow-x": "hidden", "overflow-y": "hidden" });
    expectStyles("overflow: Hidden auto", { "overflow-x": "hidden", "overflow-y": "auto" });
    expectRejected("overflow: hidden auto scroll", "invalid-value");
  });
});

describe("normalizeDeclarations: border", () => {
  test("border: 1px solid red sets all 12 longhands", () => {
    expectStyles("border: 1px solid red", border("1px", "solid", "red"));
  });

  test("omitted parts take their initial values", () => {
    expectStyles("border: solid", border("medium", "solid", "currentcolor"));
    expectStyles("border: 2px", border("2px", "none", "currentcolor"));
    expectStyles("border: none", border("medium", "none", "currentcolor"));
  });

  test("parts come in any order", () => {
    expectStyles("border: red 2px dashed", border("2px", "dashed", "red"));
  });

  test("a later longhand overwrites one side", () => {
    expectStyles("border: 1px solid red; border-top-width: 0", {
      ...border("1px", "solid", "red"),
      "border-top-width": "0",
    });
  });

  test("the shorthand overwrites every earlier longhand", () => {
    expectStyles(
      "border-top-color: blue; border: 1px solid",
      border("1px", "solid", "currentcolor"),
    );
  });

  test.each([
    ["border: 1px dotted lab(50% 0 0)", "unsupported-function"],
    ["border: 1px 2px", "invalid-value"],
    ["border: 1pt solid", "unsupported-unit"],
    ["border: solid solid", "invalid-value"],
    ["border: 1px solid red blue", "invalid-value"],
    ["border: 50%", "invalid-value"],
    ["border: inherit", "unsupported-value"],
  ] as const)("%s is rejected in full (%s)", (text, reason) => {
    const diagnostic = expectRejected(text, reason);
    expect(diagnostic.property).toBe("border");
  });
});

describe("normalizeDeclarations: border-radius", () => {
  test.each([
    ["8px", ["8px", "8px", "8px", "8px"]],
    ["8px 4px", ["8px", "4px", "8px", "4px"]],
    ["8px 4px 2px", ["8px", "4px", "2px", "4px"]],
    ["8px 4px 2px 1px", ["8px", "4px", "2px", "1px"]],
    ["8px / 4px", ["8px 4px", "8px 4px", "8px 4px", "8px 4px"]],
    ["1px 2px / 3px", ["1px 3px", "2px 3px", "1px 3px", "2px 3px"]],
    ["50%", ["50%", "50%", "50%", "50%"]],
  ] as const)("border-radius: %s", (value, corners) => {
    expectStyles(`border-radius: ${value}`, radius(corners));
  });

  test.each([
    ["1pt", "unsupported-unit"],
    ["1px 2px 3px 4px 5px", "invalid-value"],
    ["/ 1px", "invalid-value"],
    ["1px /", "invalid-value"],
    ["1px / 2px / 3px", "invalid-value"],
    ["-1px", "invalid-value"],
  ] as const)("border-radius: %s is rejected (%s)", (value, reason) => {
    expectRejected(`border-radius: ${value}`, reason);
  });
});

const flex = (grow: string, shrink: string, basis: string) => ({
  "flex-grow": grow,
  "flex-shrink": shrink,
  "flex-basis": basis,
});

describe("normalizeDeclarations: flex", () => {
  test.each([
    ["none", flex("0", "0", "auto")],
    ["NONE", flex("0", "0", "auto")],
    ["auto", flex("1", "1", "auto")],
    ["1", flex("1", "1", "0%")],
    ["2 3", flex("2", "3", "0%")],
    ["100px", flex("1", "1", "100px")],
    ["2 100px", flex("2", "1", "100px")],
    ["2 3 10%", flex("2", "3", "10%")],
    ["1 0", flex("1", "0", "0%")],
    ["0 0 0", flex("0", "0", "0")],
    ["content", flex("1", "1", "content")],
    ["100px 2", flex("2", "1", "100px")],
    ["100px 2 3", flex("2", "3", "100px")],
  ] as const)("flex: %s", (value, expected) => {
    expectStyles(`flex: ${value}`, expected);
  });

  test.each([
    ["1 1 10pt", "unsupported-unit"],
    ["-1", "invalid-value"],
    ["1 2 3", "invalid-value"],
    ["1 10px 2", "invalid-value"],
    ["10px 20px", "invalid-value"],
    ["none 1", "invalid-value"],
    ["1 2 3 4", "invalid-value"],
  ] as const)("flex: %s is rejected (%s)", (value, reason) => {
    expectRejected(`flex: ${value}`, reason);
  });
});

describe("normalizeDeclarations: shorthand grammar comes first", () => {
  test.each([
    "padding: inherit 8px",
    "margin: 8px inherit",
    "gap: 8px initial",
    "overflow: hidden inherit",
    "border: inherit solid",
    "border-radius: 8px inherit",
    "flex: 1 inherit",
    "padding: 1em auto",
    "padding: auto 1em",
  ])("%s → invalid-value, whatever the order of its parts", (text) => {
    expectRejected(text, "invalid-value");
  });

  test("a lone CSS-wide keyword is still unsupported-value", () => {
    expectRejected("padding: inherit", "unsupported-value");
    expectRejected("border: inherit", "unsupported-value");
  });
});

/** Values with `size` tokens in them: with a fallback, and beside numbers a stand-in may not read as. */
const manyTokens = (size: number) => {
  const { items } = TOKENS;
  expect(Object.hasOwn(items, "--space")).toBe(true);
  parse(`width: ${"var(--none, 1px) ".repeat(size)}`);
  const numbers = Array.from({ length: size }, (_, i) => 919_100 + i).join(" ");
  parse(`margin: ${numbers}${" var(--space)".repeat(size)}`);
};

/** Two values with `size` spaces: one with no flag, one with a `!` that starts none. */
const spaced = (size: number) => {
  normalizeDeclarations([{ property: "color", value: `red${" ".repeat(size)}` }]);
  normalizeDeclarations([{ property: "color", value: `red !${" ".repeat(size)}x` }]);
};

describe("normalizeDeclarations: other rejections", () => {
  test.each([
    ["grid-template-areas: none", "unsupported-property"],
    ["cursor: pointer", "unsupported-property"],
    ["color: red !important", "important-not-supported"],
    ["--x: 1", "unsupported-property"],
    ["font: caption", "unsupported-value"],
    ["padding: 8px !important", "important-not-supported"],
  ] as const)("%s keeps its neighbors", (text, reason) => {
    const diagnostic = expectRejected(`width: 1px; ${text}; height: 2px`, reason, {
      width: "1px",
      height: "2px",
    });
    const [property, value] = text.replace(" !important", "").split(": ");
    expect(diagnostic.property).toBe(property as string);
    expect(diagnostic.value).toBe(value as string);
  });

  test("a rejected declaration does not remove an earlier value of the property", () => {
    expectRejected("color: red; color: lab(50% 0 0)", "unsupported-function", { color: "red" });
  });

  // `set_styles` gives a value on its own: its `!important` is part of the value (#129).
  test.each([
    ["color", "red !important", "red"],
    ["color", "red!IMPORTANT", "red"],
    ["padding", "4px 8px ! important ", "4px 8px"],
    ["width", "var(--space) !important", "var(--space)"],
    ["no-such", "1px !important", "1px"],
  ])("a value %s: %s says to remove `!important`", (property, value, kept) => {
    const result = normalizeDeclarations([{ property, value }], TOKENS);
    expect(result.styles).toEqual({});
    expect(result.diagnostics).toEqual([
      {
        property,
        value,
        reason: property === "no-such" ? "unsupported-property" : "important-not-supported",
        message: expect.any(String),
      },
    ]);
    if (property !== "no-such") {
      expect(result.diagnostics[0]?.message).toBe(
        `\`${property}: ${kept} !important\`: remove \`!important\`.`,
      );
    }
  });

  test("the flag may have a comment after its `!`; an escaped `!` is not the flag", () => {
    expect(
      normalizeDeclarations([{ property: "color", value: "red !/**/important" }]).diagnostics[0]
        ?.reason,
    ).toBe("important-not-supported");
    expect(
      normalizeDeclarations([{ property: "font-family", value: "A\\!important" }]).diagnostics,
    ).toEqual([]);
  });

  test("a value with many tokens is read in linear time", () => {
    expect(growthRatio(manyTokens, 500, 4000)).toBeLessThan(24);
  }, 60_000);

  test("a value with a long run of spaces is read in linear time", () => {
    expect(growthRatio(spaced, 10_000, 80_000)).toBeLessThan(24);
  }, 60_000);

  test("an `!important` inside a string or a function is not the flag", () => {
    const result = normalizeDeclarations([{ property: "font-family", value: `"A !important"` }]);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("normalizeDeclarations: suggestions for an unknown property (#129)", () => {
  test.each([
    ["backgroundColor", "background-color"],
    ["borderTopLeftRadius", "border-top-left-radius"],
    ["BACKGROUND-COLOR", "background-color"],
    ["COLOR", "color"],
    ["PADDING", "padding"],
    ["border-topLeft-radius", "border-top-left-radius"],
    ["Padding", "padding"],
    ["paddingX", undefined],
    ["colr", "color"],
    ["backgound-color", "background-color"],
    ["widht", "width"],
    ["font-wieght", "font-weight"],
    ["zz", undefined],
    ["transition", undefined],
  ])("%s → %s", (property, suggestion) => {
    const [diagnostic] = normalizeDeclarations([{ property, value: "1px" }]).diagnostics;
    expect(diagnostic?.reason).toBe("unsupported-property");
    if (suggestion === undefined) expect(diagnostic?.message).not.toContain("did you mean");
    else expect(diagnostic?.message).toContain(`did you mean \`${suggestion}\`?`);
  });

  test("an invalid shorthand stores none of its longhands", () => {
    expectRejected(
      "padding: 1px; padding: 2px 1pt",
      "unsupported-unit",
      sides("padding-", ["1px", "1px", "1px", "1px"]),
    );
  });
});

describe("normalizeDeclarations: var()", () => {
  test("accepts a whole-value reference and stores it as var(--name)", () => {
    expectStyles("color: var(--c)", { color: "var(--c)" });
    expectStyles("color: var( --c )", { color: "var(--c)" });
    expectStyles("color: VAR(--c)", { color: "var(--c)" });
    expectStyles("font-family: var(--font); font-weight: var(--weight)", {
      "font-family": "var(--font)",
      "font-weight": "var(--weight)",
    });
    expectStyles("box-shadow: var(--shadow); line-height: var(--ratio)", {
      "box-shadow": "var(--shadow)",
      "line-height": "var(--ratio)",
    });
  });

  test("an unknown token is rejected", () => {
    expectRejected("color: var(--nope)", "unknown-token");
    expectRejected("color: var(--C)", "unknown-token");
  });

  test("without tokens, every reference is unknown", () => {
    expect(normalizeDeclarations([{ property: "color", value: "var(--c)" }]).diagnostics).toEqual([
      {
        property: "color",
        value: "var(--c)",
        reason: "unknown-token",
        message: expect.any(String),
      },
    ]);
  });

  test("a token the property does not accept is rejected, citing its value", () => {
    const diagnostic = expectRejected("width: var(--c)", "token-mismatch");
    expect(diagnostic.message).toContain("#3366FF");
  });

  test("a dimension token of 50% fits width, not border-top-width", () => {
    expectStyles("width: var(--half)", { width: "var(--half)" });
    expectRejected("border-top-width: var(--half)", "token-mismatch");
  });

  test.each([
    ["border-top-style: solid var(--c)", "token-mismatch"],
    ["width: calc(var(--c) * 2)", "token-mismatch"],
    ["padding: var(--c)", "invalid-value"],
    ["padding: var(c)", "invalid-value"],
    ["padding: var(--space red)", "invalid-value"],
    ["border: var(--shadow)", "token-mismatch"],
    ["color: var(c)", "invalid-value"],
    ["color: var(--c red)", "invalid-value"],
    ["--x: var(--c)", "unsupported-property"],
    ["font: var(--c)", "var-in-shorthand-not-supported"],
    ["outline: 1px solid var(--c)", "var-in-shorthand-not-supported"],
  ] as const)("%s → %s, storing nothing", (text, reason) => {
    expectRejected(text, reason);
  });
});

const read = (declaration: string) => parseInlineStyle(declaration, EXAMPLE_TOKENS);

describe("normalizeDeclarations: var() in shorthands and fallbacks (#124)", () => {
  test.each(TOKEN_EXAMPLES.accepted.map((example) => [example.declaration, example] as const))(
    "%s is stored as its longhands",
    (declaration, { styles, diagnostics = [] }) => {
      const result = read(declaration);
      expect(result.styles).toEqual(styles);
      expect(result.diagnostics.map(({ reason }) => reason)).toEqual([...diagnostics]);
      for (const diagnostic of result.diagnostics) {
        expect(diagnostic.value).toBe(declaration.slice(declaration.indexOf(":") + 2));
      }
    },
  );

  test.each(TOKEN_EXAMPLES.rejected)("%s → %s, storing nothing", (declaration, reason) => {
    const result = read(declaration);
    expect(result.styles).toEqual({});
    expect(result.diagnostics.map((each) => each.reason)).toEqual([reason]);
    // The diagnostic quotes the declaration as written, whatever a fallback made of it.
    expect(result.diagnostics[0]?.message).toStartWith(`\`${declaration}\``);
  });

  test("every stored longhand passes validateStyle in every mode", () => {
    for (const { styles } of TOKEN_EXAMPLES.accepted) {
      for (const [property, value] of Object.entries(styles)) {
        expect(validateStyle(property, value, EXAMPLE_TOKENS)).toEqual({ ok: true, value });
      }
    }
  });

  test("a mode where the token does not fit refuses the shorthand, naming the mode", () => {
    const diagnostic = expectRejectedWith(EXAMPLE_TOKENS, "border: var(--radius) solid");
    expect(diagnostic.message).toContain("in mode `dark`");
    expect(diagnostic.message).toContain("`25%`");
  });

  test("a border of one side is read as `border` is, with its messages (#119)", () => {
    const values = [
      "",
      "1px",
      "0",
      "-1px",
      "1pt",
      "calc(1px * 2)",
      "var(--hairline)",
      "var(--none)",
    ]
      .concat("calc(var(--hairline) * 2)", "var(--radius)", "var(--grow)", "var(--missing)")
      .flatMap((width) => ["", "solid", "wavy"].map((style) => `${width} ${style}`))
      .flatMap((line) =>
        ["", "red", "var(--line)", "var(--lift)", "rgb(0 0 0 / var(--fade))", "var(--missing, red)"]
          .flatMap((color) => [`${line} ${color}`, `${color} ${line}`])
          .map((value) => value.trim().replaceAll(/\s+/g, " ")),
      )
      .filter((value) => value !== "");
    for (const side of ["top", "right", "bottom", "left"]) {
      // What each says, with the names of its longhands and its own put aside.
      const said = (property: string, value: string) => {
        const { styles, diagnostics } = read(`${property}: ${value}`);
        return {
          styles: Object.entries(styles).filter(([name]) => name.startsWith(`border-${side}-`)),
          reasons: diagnostics.map(({ reason }) => reason),
          messages: diagnostics.map(({ message }) =>
            message
              .replaceAll(/`border-(?:top|right|bottom|left)-/g, "`border-*-")
              .replaceAll(new RegExp(`\`${property}(?=[:\`])`, "g"), "`border*"),
          ),
        };
      };
      for (const value of values) {
        expect(said(`border-${side}`, value), value).toEqual(said("border", value));
      }
    }
  });

  test("a shorthand taking no token names its longhands", () => {
    const diagnostic = expectRejectedWith(EXAMPLE_TOKENS, "flex: var(--grow)");
    expect(diagnostic.message).toContain("`flex-grow`, `flex-shrink`, `flex-basis`");
  });

  test("a literal that looks like a stand-in is read as written", () => {
    expect(read("padding: var(--space) 919100px 919101px").styles).toEqual(
      sides("padding-", ["var(--space)", "919100px", "919101px", "919100px"]),
    );
    expect(read("border: var(--hairline) solid #919100").styles).toEqual(
      border("var(--hairline)", "solid", "#919100"),
    );
  });

  test("a later longhand overrides one a token shorthand set, in reading order", () => {
    expect(read("padding: var(--space); padding-left: 0").styles).toEqual(
      sides("padding-", ["var(--space)", "var(--space)", "var(--space)", "0"]),
    );
  });

  test("a fallback is followed as deep as it nests, and its own known tokens are kept", () => {
    expect(read("gap: var(--a, var(--b, var(--space)))")).toMatchObject({
      styles: { "row-gap": "var(--space)", "column-gap": "var(--space)" },
      diagnostics: [
        { reason: "var-fallback-used", message: expect.stringContaining("`--a`, `--b`") },
      ],
    });
  });

  test("without tokens, a fallback is always used", () => {
    expect(normalizeDeclarations([{ property: "color", value: "var(--c, red)" }])).toMatchObject({
      styles: { color: "red" },
      diagnostics: [{ reason: "var-fallback-used" }],
    });
  });
});

function expectRejectedWith(tokens: Tokens, text: string): CssDiagnostic {
  const result = parseInlineStyle(text, tokens);
  expect(result.styles).toEqual({});
  expect(result.diagnostics).toHaveLength(1);
  return result.diagnostics[0] as CssDiagnostic;
}

describe("SHORTHAND_LONGHANDS", () => {
  test.each([
    ["margin", "1px 2px 3px 4px"],
    ["padding", "1px"],
    ["inset", "auto 0"],
    ["gap", "1px 2px"],
    ["overflow", "hidden"],
    ["border", "1px"],
    ["border", "solid red"],
    ["border-radius", "1px / 2px"],
    ["flex", "none"],
    ["flex", "1 1 10px"],
  ] as const)("lists exactly what `%s: %s` sets", (property, value) => {
    const { styles, diagnostics } = normalizeDeclarations([{ property, value }]);
    expect(diagnostics).toEqual([]);
    expect(Object.keys(styles).toSorted()).toEqual([...SHORTHAND_LONGHANDS[property]].toSorted());
  });

  test("covers every shorthand, and nothing else is one", () => {
    expect(Object.keys(SHORTHAND_LONGHANDS).toSorted()).toEqual([...SHORTHANDS].toSorted());
    expect(SHORTHANDS.every(isShorthand)).toBe(true);
    expect(
      ["padding-top", "Padding", "Font", "grid-template", "border-inline-color"].some(isShorthand),
    ).toBe(false);
  });
});

describe("tokenReference", () => {
  test.each([
    ["var(--c)", "--c"],
    ["VAR( --c )", "--c"],
    ["var(--Brand-1)", "--Brand-1"],
    ["red", undefined],
    ["var(--c, red)", undefined],
    ["1px var(--c)", undefined],
    ["var(c)", undefined],
    ["var(--c", undefined],
    ["", undefined],
  ])("%p → %p", (value, name) => {
    expect(tokenReference(value)).toBe(name);
  });
});

const resolve = (property: string, value: string, mode?: string) =>
  resolveStyleValue(property, value, EXAMPLE_TOKENS, mode);
/** Validates and resolves a `calc()` that adds `size` tokens. */
const sum = (size: number) => {
  const terms = Array.from({ length: size }, (_, i) => `${i}px + var(--space)`);
  const value = `calc(${terms.join(" + ")})`;
  expect(tokenReferences(value)).toEqual(["--space"]);
  const validated = validateStyle("width", value, EXAMPLE_TOKENS);
  expect(validated).toEqual({ ok: true, value });
  expect(resolveStyleValue("width", value, EXAMPLE_TOKENS)).toEndWith(`${size - 1}px + 8px)`);
};

describe("tokens anywhere in a value (#160)", () => {
  test("tokenReferences: every name, once, in reading order", () => {
    expect(tokenReferences("var(--c)")).toEqual(["--c"]);
    expect(tokenReferences("0 var(--s) VAR( --s ) var(--C),var(--c)")).toEqual([
      "--s",
      "--C",
      "--c",
    ]);
    expect(tokenReferences("calc((1px + var(--a)) * max(var(--b), 2))")).toEqual(["--a", "--b"]);
    // Text that only looks like one, and a value that cannot be read.
    for (const value of ["red", `"var(--c)"`, "url(var(--c))", "calc(var(--c)", ""]) {
      expect(tokenReferences(value)).toEqual([]);
    }
  });

  test("resolveStyleValue: the literal a style reads as in a mode, or none", () => {
    expect(resolve("width", "calc(var(--space)*2)")).toBe("calc(8px*2)");
    expect(resolve("width", "calc(var(--space)*2)", "dark")).toBe("calc(10px*2)");
    expect(resolve("box-shadow", "0 0 1px var(--edge)", "light")).toBe("0 0 1px #d0d5dd");
    expect(resolve("width", "var(--space)", "dark")).toBe("10px");
    expect(resolve("width", "10px")).toBe("10px");
    expect(resolve("width", "calc(var(--missing)*2)")).toBeUndefined();
    expect(resolve("width", "var(--missing)")).toBeUndefined();
  });

  test("a value is refused in the mode it does not fit, quoted as it reads there", () => {
    const tokens: Tokens = {
      modes: ["light", "dark"],
      items: { "--s": { type: "dimension", values: { light: "8px", dark: "0" } } },
    };
    expect(validateStyle("width", "calc(var(--s) + 1px)", tokens)).toMatchObject({
      ok: false,
      token: "--s",
      diagnostic: {
        reason: "token-mismatch",
        message: expect.stringContaining("in mode `dark`, read as `width: calc(0 + 1px)`"),
      },
    });
  });

  test("a shorthand reads a part the same whatever the order of the modes, and when it is `0`", () => {
    for (const values of [
      { a: "0", b: "80%" },
      { a: "80%", b: "0" },
      { a: "0", b: "0" },
    ]) {
      const tokens: Tokens = {
        modes: ["a", "b"],
        items: { "--o": { type: "dimension", values } },
      };
      const color = "rgb(255 0 0/var(--o))";
      expect(parseInlineStyle(`background: ${color}`, tokens)).toMatchObject({
        styles: { "background-color": color },
        diagnostics: [],
      });
      const image = "linear-gradient(red var(--o),blue)";
      expect(parseInlineStyle(`background: ${image}`, tokens)).toMatchObject({
        styles: { "background-image": image },
        diagnostics: [],
      });
    }
  });

  test("a name keeps its case in a property whose identifiers are lowercased", () => {
    const tokens: Tokens = {
      modes: ["default"],
      items: { "--Brand": { type: "color", values: { default: "red" } } },
    };
    expect(validateStyle("box-shadow", "INSET 0 0 1PX VAR(--Brand)", tokens)).toEqual({
      ok: true,
      value: "inset 0 0 1px var(--Brand)",
    });
  });

  test("many tokens in one value are read in linear time", () => {
    expect(growthRatio(sum, 500, 4000)).toBeLessThan(24);
  }, 60_000);
});

describe("parseInlineStyle", () => {
  test("combines the diagnostics of both steps in reading order", () => {
    const result = parse("color: lab(50% 0 0); width: ; display: contents; ;; & a; height: 1px");
    expect(result.styles).toEqual({ height: "1px" });
    expect(result.diagnostics.map((d) => [d.property, d.reason])).toEqual([
      ["color", "unsupported-function"],
      ["width", "syntax-error"],
      ["display", "unsupported-value"],
      ["", "syntax-error"],
    ]);
  });

  test("returns empty styles for an empty attribute", () => {
    expect(parse("")).toEqual({ styles: {}, diagnostics: [] });
  });
});

describe("serializeInlineStyle", () => {
  test("sorts properties and joins them with '; '", () => {
    expect(serializeInlineStyle({ width: "1px", color: "red", "align-items": "center" })).toBe(
      "align-items: center; color: red; width: 1px",
    );
  });

  test("gives an empty string for no styles", () => {
    expect(serializeInlineStyle({})).toBe("");
  });

  const ROUND_TRIPS: [string, string][] = [
    ["longhands", "display: flex; width: 50%; margin-top: -4px; color: #fff; opacity: .5"],
    ["font-family", "font-family: Inter, 'Helvetica Neue', \"a;b\", sans-serif"],
    ["box-shadow", "box-shadow: 0 1px 2px 0 rgba(0,0,0,.5), inset 0 0 0 1px #000"],
    ["border", "border: 1px solid red; border-radius: 8px / 4px"],
    ["box shorthands", "margin: 8px auto; padding: 1px 2px 3px; inset: 0; gap: 4px 8px"],
    ["flex and overflow", "flex: 1; overflow: hidden auto"],
    ["tokens", "color: var(--c); width: var(--half); font-family: var(--font)"],
  ];

  test.each(ROUND_TRIPS)("parseInlineStyle reads back what it wrote: %s", (_, text) => {
    const first = parse(text);
    expect(first.diagnostics).toEqual([]);
    expect(Object.keys(first.styles).length).toBeGreaterThan(0);
    expect(parse(serializeInlineStyle(first.styles))).toEqual({
      styles: first.styles,
      diagnostics: [],
    });
  });
});

describe("parseInlineStyle: random input", () => {
  const PROPERTIES = [
    "margin",
    "padding",
    "inset",
    "gap",
    "overflow",
    "border",
    "border-radius",
    "flex",
    "color",
    "width",
    "--x",
    "font-family",
  ];
  const PIECES = [
    "1px",
    "-2PX",
    "0",
    "50%",
    "1",
    "auto",
    "none",
    "solid",
    "red",
    "/",
    ",",
    "var(--c)",
    "var(--c, 1px)",
    "calc(",
    ")",
    "!important",
    "'",
    ";",
    " ",
    "em",
    "inherit",
  ];

  test("never throws and only stores what reads back unchanged (fixed seed)", () => {
    const random = seededRandom(36);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    for (let i = 0; i < 2000; i++) {
      let text = "";
      for (let d = 0; d < 1 + Math.floor(random() * 3); d++) {
        text += `${pick(PROPERTIES)}:`;
        for (let j = 0; j < 1 + Math.floor(random() * 4); j++) text += ` ${pick(PIECES)}`;
        text += ";";
      }
      const { styles } = parse(text);
      expect(parse(serializeInlineStyle(styles))).toEqual({ styles, diagnostics: [] });
    }
  });
});
