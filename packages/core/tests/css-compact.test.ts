import { describe, expect, test } from "bun:test";
import {
  childrenIndex,
  compactStyles,
  describeNodes,
  exportHtml,
  importHtml,
  MVP_PROPERTIES,
  OTHER_NAMES,
  parseInlineStyle,
  serializeInlineStyle,
  SHORTHAND_LONGHANDS,
  type Styles,
  type Tokens,
} from "../src/index.ts";
import {
  CSS_EXAMPLES,
  EXAMPLE_TOKENS,
  SHORTHAND_EXAMPLES,
  TOKEN_EXAMPLES,
} from "../src/testing.ts";
import { seededRandom, workspace } from "./helpers.ts";

const TOKENS = EXAMPLE_TOKENS as Tokens;
const ASSET = `asset://${"a".repeat(64)}`;

const read = (text: string): Styles => parseInlineStyle(text, TOKENS).styles;
const compact = (text: string) => serializeInlineStyle(compactStyles(read(text), TOKENS));

/** Compact styles read back exactly as they were stored, with nothing to say. */
function expectSame(styles: Styles, where: string): void {
  const text = serializeInlineStyle(compactStyles(styles, TOKENS));
  expect(parseInlineStyle(text, TOKENS), `${where} → ${text}`).toEqual({ styles, diagnostics: [] });
}

describe("compactStyles", () => {
  test.each([
    ["margin: 0 auto", "margin: 0 auto"],
    ["padding: 1px 2px 3px 4px", "padding: 1px 2px 3px 4px"],
    ["padding: 1px 2px 3px 2px", "padding: 1px 2px 3px"],
    ["inset: 0", "inset: 0"],
    ["gap: 8px", "gap: 8px"],
    ["gap: 8px 4px", "gap: 8px 4px"],
    ["overflow: hidden", "overflow: hidden"],
    ["border: 1px solid #ccc", "border: 1px solid #ccc"],
    ["border-radius: 8px 8px 0 0", "border-radius: 8px 8px 0 0"],
    ["border-radius: 4px 8px / 2px", "border-radius: 4px 8px / 2px"],
    ["flex: 1", "flex: 1"],
    ["flex: none", "flex: 0 0 auto"],
    ["grid-column: 1 / span 2; grid-row: 2", "grid-column: 1 / span 2; grid-row: 2"],
    ["place-items: center", "place-items: center"],
    ["background: #fff", "background: #fff"],
    [
      `background: url(${ASSET}) center / cover no-repeat, #f5f5f5`,
      `background: url(${ASSET}) center / cover no-repeat, #f5f5f5`,
    ],
    ["text-decoration: underline", "text-decoration: underline"],
    ["font: 500 14px/20px Inter, serif", "font: 500 14px/20px Inter,serif"],
    // Two facing sides alone, and one side of a border alone.
    ["padding-left: 18px; padding-right: 18px", "padding-inline: 18px"],
    ["left: 0; right: 0", "inset-inline: 0"],
    // Different, they stay physical: `padding-inline: 1px 2px` is turned over in a right-to-left page.
    ["padding-left: 1px; padding-right: 2px", "padding-left: 1px; padding-right: 2px"],
    ["margin-top: 4px; margin-bottom: 0", "margin-bottom: 0; margin-top: 4px"],
    ["border-bottom: 1px solid #eee", "border-bottom: 1px solid #eee"],
    // All of a border, its sides different.
    [
      "border: 0; border-bottom: 1px solid #eee",
      "border-color: currentcolor currentcolor #eee; border-style: none none solid; " +
        "border-width: 0 0 1px",
    ],
  ])("%s", (text, expected) => {
    expect(compact(text)).toBe(expected);
    expectSame(read(text), text);
  });

  test("an initial value the author wrote is kept, in its shorthand or alone", () => {
    expect(compact("border: none")).toBe("border: none");
    expect(compact("background: none")).toBe("background: none");
    expect(compact("outline: none; text-decoration: none")).toBe(
      "outline: none; text-decoration: none",
    );
    expect(compact("border-top-style: none; background-image: none")).toBe(
      "background-image: none; border-top-style: none",
    );
    for (const text of ["border: 0", "background: none", "flex: 0 1 auto", "font: 12px serif"]) {
      expectSame(read(text), text);
    }
  });

  test("a longhand missing, or one no shorthand says, stays a longhand", () => {
    expect(compact("padding-top: 1px")).toBe("padding-top: 1px");
    expect(compact("padding: 1px; padding-inline: 2px")).toBe("padding: 1px 2px");
    expect(compact("padding-left: 1px; padding-right: 2px; padding-top: 3px")).toBe(
      "padding-left: 1px; padding-right: 2px; padding-top: 3px",
    );
    // `font` sets `font-variant-numeric: normal`.
    const font = "font: 14px Inter; font-variant-numeric: tabular-nums";
    expect(compact(font)).toContain("font-variant-numeric: tabular-nums");
    expect(compact(font)).not.toContain("font: ");
    // A list of layers that `background` could not give back.
    const layers = `background: none; background-image: url(${ASSET}), url(${ASSET})`;
    expect(compact(layers)).toContain("background-image: ");
    expectSame(read(layers), layers);
    // `text-wrap` also says whether the text wraps, so it never stands for `text-wrap-style`.
    expect(compact("text-wrap-style: balance; white-space: nowrap")).toBe(
      "text-wrap-style: balance; white-space: nowrap",
    );
  });

  test("a `var()` goes in a shorthand only when every longhand holds the same text", () => {
    expect(compact("padding: var(--space)")).toBe("padding: var(--space)");
    const sides = "padding-bottom: 8px; padding-left: 8px; padding-right: 8px";
    expect(compact("padding: 8px; padding-top: var(--space)")).toBe(
      `${sides}; padding-top: var(--space)`,
    );
    // The same value written otherwise is another text.
    expect(compact("gap: var(--space) calc(var(--space) * 1)")).toBe(
      "column-gap: calc(var(--space)*1); row-gap: var(--space)",
    );
    expect(compact("gap: var(--space) var(--gutter)")).toBe(
      "column-gap: var(--gutter); row-gap: var(--space)",
    );
    expect(compact("border: 1px solid var(--line)")).toBe("border: 1px solid var(--line)");
    expect(compact("border-bottom: 1px solid var(--line)")).toBe(
      "border-bottom: 1px solid var(--line)",
    );
    expect(compact("background: var(--brand)")).toBe("background: var(--brand)");
    // No `var()` is accepted in these, so none is written.
    for (const text of [
      "outline-width: 1px; outline-style: solid; outline-color: var(--line)",
      "flex-grow: var(--grow); flex-shrink: 1; flex-basis: 0%",
    ]) {
      expect(read(text)).toEqual(compactStyles(read(text), TOKENS));
    }
  });

  test("is read back as stored: every example, alone and mixed with others", () => {
    const declarations = [
      ...Object.entries(CSS_EXAMPLES).flatMap(([property, { accepted }]) =>
        accepted.map(([value]) => `${property}: ${value}`),
      ),
      ...Object.entries(SHORTHAND_EXAMPLES).flatMap(([property, { accepted }]) =>
        accepted.map(([value]) => `${property}: ${value}`),
      ),
      ...TOKEN_EXAMPLES.accepted.map(({ declaration }) => declaration),
    ];
    for (const text of declarations) expectSame(read(text), text);
    const random = seededRandom(197);
    for (let i = 0; i < 3_000; i++) {
      const text = Array.from(
        { length: 2 + Math.floor(random() * 10) },
        () => declarations[Math.floor(random() * declarations.length)],
      ).join("; ");
      expectSame(read(text), text);
    }
  });

  test("every shorthand but those another one says is written for its own example", () => {
    const notWritten = Object.entries(SHORTHAND_EXAMPLES)
      .filter(([shorthand]) => !Object.hasOwn(OTHER_NAMES, shorthand))
      .filter(([shorthand, { accepted }]) =>
        accepted.some(([value]) => !compact(`${shorthand}: ${value}`).startsWith(`${shorthand}: `)),
      )
      .map(([shorthand]) => shorthand);
    expect(notWritten).toEqual([
      // Their examples hold two different sides, which stay physical.
      "padding-inline",
      "padding-block",
      "margin-inline",
      "margin-block",
      "inset-inline",
      "border-inline",
      "border-block",
      "border-inline-start",
      "border-inline-end",
      "border-block-start",
      "border-block-end",
      "grid-area",
      "text-wrap",
    ]);
    for (const box of ["margin", "padding", "inset"]) {
      for (const text of [`${box}-inline: 8px`, `${box}-block: 8px`]) {
        expect(compact(text)).toBe(text);
      }
    }
  });

  test("changes no styles it is given", () => {
    const styles = Object.freeze(read("padding: 8px"));
    compactStyles(styles, TOKENS);
    expect(Object.keys(styles)).toEqual([...SHORTHAND_LONGHANDS.padding]);
    for (const property of Object.keys(styles)) expect(MVP_PROPERTIES).toContain(property as never);
  });
});

describe("what agents read (#197)", () => {
  const BUTTON =
    `<button data-od-name="Send" style="border: 0; border-radius: 10px; gap: 8px; ` +
    `padding: 0 18px">Send</button>`;

  /** Its export's length before #197. */
  const BEFORE = 629;

  test("a button exports at most a third as long as its longhands, and reads back the same", () => {
    const w = workspace();
    const { nodeIds } = w.ok<{ nodeIds: string[] }>("insertHtml", {
      parent: w.page(),
      html: BUTTON,
    }).output;
    const id = nodeIds[0] as string;
    const { styles } = w.doc.nodes[id] as { styles: Styles };
    const exported = exportHtml(w.doc, id);
    if (!exported.ok) throw new Error(exported.message);
    expect(exported.html).toBe(
      `<button data-od-type="Text" data-od-name="Send" style="border: 0; border-radius: 10px; ` +
        `gap: 8px; padding: 0 18px">Send</button>`,
    );
    // What the export wrote before: the same tag, every longhand.
    const before = exported.html.replace(
      /style="[^"]*"/,
      () => `style="${serializeInlineStyle(styles)}"`,
    );
    expect(before).toHaveLength(BEFORE);
    expect(exported.html.length).toBeLessThanOrEqual(BEFORE / 3);
    const imported = importHtml(exported.html, w.doc.tokens);
    expect(imported).toMatchObject({ diagnostics: [], nodes: [{ styles }] });
    expect(imported.nodes[0]?.styles).toEqual(styles);
  });
  test("`tokens: resolved` is compact on the values written, which may differ by mode", () => {
    const w = workspace();
    const node = w.frame(w.page());
    w.ok("setToken", { name: "--x", type: "dimension", value: "8px" });
    w.ok("setStyles", { nodeIds: [node], style: "padding: 8px; padding-top: var(--x)" });
    const style = (options: object) => {
      const exported = exportHtml(w.doc, node, options);
      return exported.ok ? /style="([^"]*)"/.exec(exported.html)?.[1] : undefined;
    };
    expect(style({ tokens: "resolved" })).toBe("padding: 8px");
    expect(style({})).toBe(
      "padding-bottom: 8px; padding-left: 8px; padding-right: 8px; padding-top: var(--x)",
    );
  });

  test("values with a token are worked out once per export, not once per node", () => {
    const w = workspace();
    w.ok("setToken", { name: "--x", type: "dimension", value: "8px" });
    const node = `<div style="padding: var(--x); border: var(--x) solid red; gap: var(--x)"></div>`;
    const reads = (nodes: number) => {
      const { nodeIds } = w.ok<{ nodeIds: string[] }>("insertHtml", {
        parent: w.page(),
        html: `<div>${node.repeat(nodes)}</div>`,
      }).output;
      const { items } = w.doc.tokens;
      let count = 0;
      const tokens = {
        ...w.doc.tokens,
        get items() {
          count++;
          return items;
        },
      };
      const doc = { ...w.doc, tokens };
      expect(exportHtml(doc, nodeIds[0] as string).ok).toBe(true);
      const exported = count;
      expect(
        describeNodes(doc, childrenIndex(w.doc).get(nodeIds[0] as string) ?? [], true).ok,
      ).toBe(true);
      return [exported, count - exported];
    };
    const once = reads(1);
    expect(once.every((times) => times > 0)).toBe(true);
    expect(reads(50)).toEqual(once);
  });

  test("describeNodes: longhands, or with `compact` the export's, in a text's ranges too", () => {
    const w = workspace();
    const page = w.page();
    const { nodeIds } = w.ok<{ nodeIds: string[] }>("insertHtml", {
      parent: page,
      html: `<p style="padding: 8px">a <span style="text-decoration: underline">b</span></p>`,
    }).output;
    const described = (compactly?: boolean) => {
      const result = describeNodes(w.doc, [...nodeIds, page], compactly);
      if (!result.ok) throw new Error(result.message);
      return result.nodes;
    };
    const [long] = described();
    const [short, shownPage] = described(true);
    expect(long).toMatchObject({ styles: read("padding: 8px") });
    expect(short).toEqual({
      ...long,
      styles: { padding: "8px" },
      ranges: [{ start: 2, end: 3, styles: { "text-decoration": "underline" } }],
    } as never);
    expect(shownPage).toEqual(described()[1]);
  });
});
