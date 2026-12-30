import { describe, expect, test } from "bun:test";
import { importHtml, parseInlineStyle, type Tokens } from "../src/index.ts";
import { EXAMPLE_TOKENS } from "../src/testing.ts";

// What the guide no longer tells agents (#120): the refusal says it, where the mistake is made.

const messageOf = (html: string) => {
  const { diagnostics } = importHtml(html, EXAMPLE_TOKENS);
  expect(diagnostics).toHaveLength(1);
  return diagnostics[0]?.message ?? "";
};
const refusal = (declaration: string) => {
  const { styles, diagnostics } = parseInlineStyle(declaration, EXAMPLE_TOKENS);
  expect(styles).toEqual({});
  expect(diagnostics).toHaveLength(1);
  return diagnostics[0]?.message ?? "";
};

describe("a number where a length goes, as JSX writes it", () => {
  test.each([
    ["width: 16", "16"],
    ["padding: 16", "16"],
    ["padding: 0 16", "16"],
    ["padding: 16 var(--space)", "16"],
    ["border: 1 solid red", "1"],
    ["border-top: 1.5 solid var(--line)", "1.5"],
    ["flex: 1 1 8", "8"],
    ["margin-left: -8", "-8"],
  ])("%s says to give it a unit", (declaration, number) => {
    expect(refusal(declaration)).toEndWith(`A length needs a unit: \`${number}px\`.`);
  });

  test.each([
    "width: red",
    "padding: 1px 2px 3px 4px 5",
    "z-index: 1.5",
    "padding: -16",
    "gap: -8",
    "border: -1 solid red",
    "gap: a",
  ])("%s, which a unit would not put right, says nothing of one", (declaration) => {
    expect(refusal(declaration)).not.toContain("unit");
  });
});

describe("a token of `0` added to a length", () => {
  const hint =
    "`--none` is `0`, which `calc()` does not add to a length: set the token to `0px`, or use another that is.";
  test.each(["width: calc(var(--none) + 8px)", "padding: calc(8px - var(--none)) 0"])(
    "%s says to write the token `0px`",
    (declaration) => {
      expect(refusal(declaration)).toEndWith(hint);
    },
  );

  test("only where that puts it right", () => {
    expect(refusal("width: calc(var(--none) + var(--brand))")).not.toContain("0px");
    expect(refusal("width: calc(var(--space) + 1)")).not.toContain("0px");
  });

  const tokens: Tokens = {
    modes: ["default"],
    items: {
      "--n": { type: "number", values: { default: "0" } },
      "--s": { type: "dimension", values: { default: "0" } },
      "--d": { type: "dimension", values: { default: "0" } },
      "--alias": { type: "dimension", values: { default: "var(--d)" } },
    },
  };
  const said = (declaration: string) =>
    parseInlineStyle(declaration, tokens)
      .diagnostics.map(({ message }) => message)
      .join(" ");

  test("never of a number token, which takes no unit", () => {
    expect(said("width: calc(8px + var(--n))")).toContain("read as");
    expect(said("width: calc(8px + var(--n))")).not.toContain("0px");
  });

  test("of the token at fault, not of another that is `0` too", () => {
    const message = said("box-shadow: var(--s) calc(8px + var(--d)) 0 red");
    expect(message).toContain("`--d` is `0`");
    expect(message).not.toContain("`--s` is `0`");
  });

  test("of the token an alias points to: the alias stays one", () => {
    expect(said("width: calc(8px + var(--alias))")).toContain("`--d` is `0`");
  });
});

test("a form control says to draw it", () => {
  for (const html of ["<input>", "<textarea>a</textarea>", "<select></select>"]) {
    expect(messageOf(html)).toEndWith("dropped with its content. Draw the control with a `div`.");
  }
  expect(messageOf("<video></video>")).toEndWith("dropped with its content.");
});

const svg = (attribute: string) =>
  `<svg viewBox="0 0 24 24"><path d="M4 12h16" ${attribute}/></svg>`;

test("an svg attribute written as in JSX is given its own name", () => {
  expect(messageOf(svg('strokeWidth="2"'))).toBe(
    "`strokewidth` is not supported in an svg: dropped. Did you mean `stroke-width`?",
  );
  expect(messageOf(svg('fillRule="evenodd"'))).toContain("`fill-rule`");
  expect(messageOf(svg('role="img"'))).toEndWith("dropped.");
});
