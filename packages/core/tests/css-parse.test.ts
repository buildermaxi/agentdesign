import { describe, expect, test } from "bun:test";
import { parseDeclarationList, type CssDiagnostic } from "../src/index.ts";
import { growthRatio } from "./helpers.ts";

/** Deterministic PRNG (mulberry32), so the random-input test is reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function syntaxErrorOf(text: string): CssDiagnostic {
  const { diagnostics } = parseDeclarationList(text);
  expect(diagnostics).toHaveLength(1);
  const diagnostic = diagnostics[0] as CssDiagnostic;
  expect(diagnostic.reason).toBe("syntax-error");
  return diagnostic;
}

/** One with `length` tabs inside. */
const readSpaced = (length: number) => {
  const { declarations } = parseDeclarationList(`color: a${"\t".repeat(length)}b`);
  expect(declarations).toHaveLength(1);
};

const twentyTimes = <T>(list: readonly T[]) => Array.from({ length: 20 }, () => list).flat();
/** What css-tree reads in part, or not at all, `count` times. */
const readUnreadable = (chunk: string) => (count: number) => {
  const { diagnostics } = parseDeclarationList(chunk.repeat(count));
  expect(diagnostics).toHaveLength(count);
};

const propertiesOf = (text: string) =>
  parseDeclarationList(text).declarations.map(({ property }) => property);

describe("parseDeclarationList", () => {
  test("keeps declarations in reading order", () => {
    expect(parseDeclarationList("padding: 8px; padding-left: 0")).toEqual({
      declarations: [
        { property: "padding", value: "8px", important: false },
        { property: "padding-left", value: "0", important: false },
      ],
      diagnostics: [],
    });
  });

  test("keeps a repeated property twice, in order", () => {
    const { declarations } = parseDeclarationList("color: red; color: blue");
    expect(declarations.map((d) => d.value)).toEqual(["red", "blue"]);
  });

  test("lowercases the property but not the value", () => {
    expect(parseDeclarationList("COLOR: Red").declarations).toEqual([
      { property: "color", value: "Red", important: false },
    ]);
  });

  test("keeps the case of custom properties", () => {
    expect(parseDeclarationList("--Ma-Var: 1").declarations).toEqual([
      { property: "--Ma-Var", value: "1", important: false },
    ]);
  });

  test("lowercases ASCII letters only", () => {
    expect(parseDeclarationList("ÉCOLOR: red").declarations[0]?.property).toBe("Écolor");
  });

  test("reads !important into a flag, whatever its case and spacing", () => {
    for (const text of [
      "color: red !important",
      "color: red!important",
      "color: red ! IMPORTANT ",
    ]) {
      expect(parseDeclarationList(text)).toEqual({
        declarations: [{ property: "color", value: "red", important: true }],
        diagnostics: [],
      });
    }
  });

  test("keeps the value as written, minus surrounding whitespace", () => {
    expect(parseDeclarationList("  font-family :  'A B' ,  serif  ;").declarations).toEqual([
      { property: "font-family", value: "'A B' ,  serif", important: false },
    ]);
    expect(parseDeclarationList("width: calc(1px + 2px)").declarations[0]?.value).toBe(
      "calc(1px + 2px)",
    );
  });

  test("returns two empty lists for empty or blank input", () => {
    for (const text of ["", "   ", "\n\t ", ";", " ; ; "]) {
      expect(parseDeclarationList(text)).toEqual({ declarations: [], diagnostics: [] });
    }
  });

  test("reports a chunk without a colon and reads on", () => {
    const result = parseDeclarationList("color red; width: 10px");
    expect(result.declarations).toEqual([{ property: "width", value: "10px", important: false }]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.reason).toBe("syntax-error");
    expect(result.diagnostics[0]?.message).toContain('"color red"');
  });

  test("reports an empty value and reads on", () => {
    const result = parseDeclarationList("color:; width: 1px; --x: ");
    expect(result.declarations).toEqual([{ property: "width", value: "1px", important: false }]);
    expect(result.diagnostics.map((d) => [d.reason, d.property, d.value])).toEqual([
      ["syntax-error", "color", ""],
      ["syntax-error", "--x", ""],
    ]);
  });

  test("reports an unclosed parenthesis, quoting the text", () => {
    const diagnostic = syntaxErrorOf("width: calc(1px + 2px");
    expect(diagnostic.property).toBe("width");
    expect(diagnostic.value).toBe("calc(1px + 2px");
    expect(diagnostic.message).toContain('"width: calc(1px + 2px"');
    expect(diagnostic.message).toContain("unclosed `(`");
  });

  test("an unclosed parenthesis runs to the end, as in CSS", () => {
    const result = parseDeclarationList("width: calc(1px; color: red");
    expect(result.declarations).toEqual([]);
    expect(result.diagnostics[0]?.value).toBe("calc(1px; color: red");
  });

  test("reports other unterminated or unbalanced constructs", () => {
    expect(syntaxErrorOf("width: [a").message).toContain("unclosed `[`");
    expect(syntaxErrorOf("--x: {a").message).toContain("unclosed `{`");
    expect(syntaxErrorOf("width: a)b").message).toContain("unexpected `)`");
    expect(syntaxErrorOf("width: (a]").message).toContain("unexpected `]`");
    expect(syntaxErrorOf('font-family: "Inter').message).toContain("unclosed string");
    expect(syntaxErrorOf("font-family: 'A\\'").message).toContain("unclosed string");
    expect(syntaxErrorOf("background-image: url(a.png").message).toContain("unclosed `url(`");
    expect(syntaxErrorOf("color: red /* note").message).toContain("unclosed comment");
  });

  test("accepts balanced nesting, strings and escapes", () => {
    const text = `--x: {a: [b(c)]}; font-family: "A\\"B", 'C\\\\'; background-image: url(a.png)`;
    const result = parseDeclarationList(text);
    expect(result.diagnostics).toEqual([]);
    expect(result.declarations.map((d) => d.value)).toEqual([
      "{a: [b(c)]}",
      `"A\\"B", 'C\\\\'`,
      "url(a.png)",
    ]);
  });

  test("reports a flag other than !important", () => {
    const diagnostic = syntaxErrorOf("color: red !ie");
    expect(diagnostic.message).toContain('"color: red !ie"');
    expect(diagnostic.message).toContain("`!ie`");
  });

  test("quotes the flag on every error path", () => {
    for (const text of ["m0x:!m1x", "width: calc(1px !important", "*color: red !important"]) {
      expect(syntaxErrorOf(text).message).toContain(JSON.stringify(text));
    }
  });

  test("reports an unclosed comment, quoting what it swallows, and keeps what comes before", () => {
    expect(parseDeclarationList("color: red; /* note; width: 10px")).toEqual({
      declarations: [{ property: "color", value: "red", important: false }],
      diagnostics: [
        {
          property: "",
          value: "/* note; width: 10px",
          reason: "syntax-error",
          message: 'Cannot read "/* note; width: 10px": unclosed comment.',
        },
      ],
    });
    for (const text of [
      "/* note; color: red",
      "color: red !important /* note; width: 1px",
      "color: /* note; width: 1px",
      "--x: /* note; width: 1px",
    ]) {
      const swallowed = text.slice(text.indexOf("/*"));
      expect(parseDeclarationList(text).diagnostics.map((d) => d.value)).toContain(swallowed);
    }
  });

  test("does not read /* inside a string as a comment", () => {
    expect(parseDeclarationList('font-family: "/*"; color: red').diagnostics).toEqual([]);
  });

  test("trims CSS whitespace only, not other Unicode spaces", () => {
    expect(parseDeclarationList("color:  red").declarations[0]?.value).toBe(" red");
    expect(parseDeclarationList("a: b;  ; c: d").diagnostics[0]?.value).toBe(" ");
  });

  test("reports a property name that is not an identifier", () => {
    for (const name of ["*color", "//color", "/color", "#ff0000", "$a", "+a"]) {
      const diagnostic = syntaxErrorOf(`${name}: red`);
      expect(diagnostic.property).toBe(name);
      expect(diagnostic.message).toContain("not a property name");
    }
    expect(parseDeclarationList("col\\6fr: red; -webkit-x: 1").diagnostics).toEqual([]);
  });

  test("reports junk after !important and reads on", () => {
    const result = parseDeclarationList("color: red !important x; width: 1px");
    expect(result.declarations).toEqual([{ property: "width", value: "1px", important: false }]);
    expect(result.diagnostics[0]?.value).toBe("color: red !important x");
  });

  test("reports at-rules and nameless declarations and reads on", () => {
    const result = parseDeclarationList("@media x { }; :red; color: red");
    expect(result.declarations).toEqual([{ property: "color", value: "red", important: false }]);
    expect(result.diagnostics.map((d) => d.value)).toEqual(["@media x { }", ":red"]);
  });

  test("reads on after a chunk that ends css-tree's declaration list early", () => {
    for (const text of [
      "color: red; &nbsp; width: 1px",
      "& a; color: red; width: 1px",
      "color: red; &:hover; width: 1px",
    ]) {
      const result = parseDeclarationList(text);
      expect(result.declarations.map((d) => d.property)).toContain("width");
      expect(result.diagnostics).toHaveLength(1);
    }
    const atRule = parseDeclarationList("@media(calc(*/9{ x: 1");
    expect(JSON.stringify(atRule.diagnostics)).toContain("9{ x: 1");
  });

  test("never throws or drops text on random input", () => {
    const random = seededRandom(11);
    const pieces = [
      ..."abcXYZ09-_ :;,.!#%&()[]{}\"'\\/*@+<>\n\t",
      "--",
      "!important",
      "calc(",
      "url(",
      "/*",
      "*/",
      "color",
      "px",
      "é",
      "\u0000",
    ];
    for (let run = 0; run < 1000; run++) {
      let text = "";
      const length = Math.floor(random() * 30);
      for (let i = 0; i < length; i++) text += pieces[Math.floor(random() * pieces.length)];

      // Whatever comes before, a trailing declaration is read or quoted in a diagnostic: never dropped.
      const result = parseDeclarationList(`${text}; zz-marker: 1`);
      expect(JSON.stringify(result)).toContain("zz-marker");
      for (const declaration of result.declarations) {
        expect(declaration.value).not.toBe("");
        expect(declaration.value).toBe(declaration.value.trim());
      }
      for (const diagnostic of result.diagnostics) expect(diagnostic.reason).toBe("syntax-error");
    }
  });

  test("only the whitespace of CSS is taken off a value", () => {
    expect(
      parseDeclarationList("--a:\f\r\n\t \u00a0b \u00a0\t \n\r\f; --c: d").declarations,
    ).toEqual([
      { property: "--a", value: "\u00a0b \u00a0", important: false },
      { property: "--c", value: "d", important: false },
    ]);
  });

  test("a value with a long run of whitespace inside is read in linear time", () => {
    expect(growthRatio(readSpaced, 1000, 8000)).toBeLessThan(24);
  }, 60_000);

  test("a long list is read as a short one, rules and unreadable chunks among it", () => {
    const parts = "a: b; & c { d: e } @f { g: h } i; /* ; */ j: (;); @k; ";
    const once = parseDeclarationList(parts);
    expect(once.declarations.map(({ property }) => property)).toEqual(["a", "j"]);
    expect(once.diagnostics).toHaveLength(4);
    const many = parseDeclarationList(parts.repeat(20));
    expect(many.declarations).toEqual(twentyTimes(once.declarations));
    expect(many.diagnostics).toEqual(twentyTimes(once.diagnostics));
    // A lone `@` starts no at-rule: what it is in goes to the next `;`, wherever a reading stops.
    const lone = parseDeclarationList(`${"a: b; ".repeat(15)}@ {} c: d; ${"e: f; ".repeat(5)}`);
    expect(lone.declarations.map(({ property }) => property)).not.toContain("c");
    // A `;` before the block of a rule is part of it, however far the block is.
    const far = parseDeclarationList(`& a; ${"b: c; ".repeat(20)} d { e: f } g: h`);
    expect(far.declarations.map(({ property }) => property)).toEqual(["g"]);
  });

  // As few as still tell the reader that began again at each chunk, before #142.
  test.each<[string, number]>([
    ["& a;", 1000],
    ["@k {x} ", 4000],
  ])(
    "many `%s` are read in linear time",
    (chunk, count) => {
      expect(growthRatio(readUnreadable(chunk), count, count * 8)).toBeLessThan(24);
    },
    60_000,
  );

  test("a byte order mark is skipped at the start of a long list, and read further on", () => {
    expect(propertiesOf(`\ufeff& a; ${"b: c; ".repeat(20)} d { e: f } g: h`)).toEqual(["g"]);
    expect(propertiesOf(`${"a; ".repeat(16)}\ufeffb: c; d: e; f: g`)).toEqual(["d", "f"]);
  });

  test.each([
    ["& a {", "x;\n", "}"],
    ["& a {", "x;\n", ""],
    ["\ufeff& a {", "x;\n", "}"],
    ["@media ", "(;),\n", "{}"],
    ["@supports ", "(!) and\n", "(a) {}"],
  ])(
    "a rule of `%s`, then many %j, then `%s`, is read in linear time",
    (open, part, end) => {
      const read = (size: number) => parseDeclarationList(open + part.repeat(size) + end);
      expect(growthRatio(read, 500, 4000)).toBeLessThan(24);
      // It is quoted as written.
      const { declarations, diagnostics } = read(20);
      expect(declarations).toEqual([]);
      expect(diagnostics.map(({ value }) => value)).toEqual([
        `${open}${part.repeat(20)}${end}`.trim(),
      ]);
    },
    60_000,
  );
});
