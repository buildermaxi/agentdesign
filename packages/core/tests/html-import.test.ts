import { describe, expect, test } from "bun:test";
import {
  checkNesting,
  createDocument,
  type ImportedNode,
  importHtml,
  isAssetReference,
  isCanonicalSvg,
  isTag,
  isValidName,
  normalizeText,
  type Tag,
  type Tokens,
  validateStyle,
} from "../src/index.ts";
import { MIXED_CONTENT_FIXTURES } from "../src/testing.ts";
import { growthRatio, seededRandom } from "./helpers.ts";

const NO_TOKENS: Tokens = { modes: ["default"], items: {} };
const TOKENS: Tokens = {
  modes: ["default"],
  items: { "--brand": { type: "color", values: { default: "#36f" } } },
};

type Partial = Pick<ImportedNode, "type" | "tag"> & Record<string, unknown>;

/** A node with the defaults of `importHtml` for the fields not given. */
function frame(tag: string, children: ImportedNode[] = [], extra: object = {}): ImportedNode {
  return node({ type: "Frame", tag, children, ...extra } as Partial);
}
function text(tag: string, value: string, extra: object = {}): ImportedNode {
  return node({ type: "Text", tag, text: value, ...extra } as Partial);
}
/** An anonymous Text node, made from text sitting directly in a Frame. */
const anonymous = (value: string) => text("span", value);
function node(fields: Partial): ImportedNode {
  return { styles: {}, hidden: false, locked: false, children: [], ...fields } as ImportedNode;
}

/** The styles Chromium's `html.css` gives each text-level tag converted to `span`. */
const HTML_STYLES: Readonly<Record<string, Record<string, string>>> = {
  b: { "font-weight": "bolder" },
  strong: { "font-weight": "bolder" },
  i: { "font-style": "italic" },
  em: { "font-style": "italic" },
  cite: { "font-style": "italic" },
  u: { "text-decoration-line": "underline" },
  s: { "text-decoration-line": "line-through" },
  small: { "font-size": "smaller" },
  code: { "font-family": "monospace" },
  kbd: { "font-family": "monospace" },
  mark: { "background-color": "yellow", color: "black" },
  sub: { "vertical-align": "sub", "font-size": "smaller" },
  sup: { "vertical-align": "super", "font-size": "smaller" },
};

const reasons = (html: string, tokens = NO_TOKENS) =>
  importHtml(html, tokens).diagnostics.map(({ reason, tag }) => [reason, tag]);
/** `reasons`, for the end tags the parser closes early or ignores only. */
const endTags = (html: string) => reasons(html).filter(([reason]) => reason?.endsWith("end-tag"));

describe("importHtml: names (#170)", () => {
  test("only a valid `data-od-name` is a name: what is shown otherwise is derived", () => {
    const result = importHtml(
      `<p data-od-name="Lead">Hello</p><p data-od-name="">Hello</p><section><p>x</p></section>`,
      NO_TOKENS,
    );
    expect(result.nodes.map((each) => each.name)).toEqual(["Lead", undefined, undefined]);
    expect(
      result.nodes.some((each) => Object.hasOwn(each, "name") && each.name === undefined),
    ).toBe(false);
    expect(result.diagnostics.map(({ reason }) => reason)).toEqual(["invalid-name"]);
  });
});
describe("importHtml: structure", () => {
  test("reads a Frame with styles, a Text and an empty Frame, with no diagnostic", () => {
    expect(
      importHtml(`<div style="display:flex; padding: 8px"><p>Send</p><div></div></div>`, NO_TOKENS),
    ).toEqual({
      nodes: [
        frame("div", [text("p", "Send"), frame("div")], {
          styles: {
            display: "flex",
            "padding-top": "8px",
            "padding-right": "8px",
            "padding-bottom": "8px",
            "padding-left": "8px",
          },
        }),
      ],
      diagnostics: [],
    });
  });

  test("keeps several root elements in order", () => {
    expect(importHtml(`<h1>A</h1><section></section><p>B</p>`, NO_TOKENS).nodes).toEqual([
      text("h1", "A"),
      frame("section"),
      text("p", "B"),
    ]);
  });

  test("decodes entities and normalizes text", () => {
    expect(importHtml(`<p>  a &lt; b &amp;\n\tc&nbsp;&gt; d  </p>`, NO_TOKENS).nodes).toEqual([
      text("p", "a < b & c > d"),
    ]);
    expect(importHtml(`<label>  x  </label>`, NO_TOKENS).nodes).toEqual([text("label", " x ")]);
  });

  test("reads the data-od-* attributes back", () => {
    const html =
      `<section data-od-type="Frame" data-od-name="Card &amp; &quot;co&quot;" ` +
      `data-od-hidden="true" data-od-locked="true"><p data-od-type="Text" data-od-name="Empty"></p></section>`;
    expect(importHtml(html, NO_TOKENS)).toEqual({
      nodes: [
        frame("section", [text("p", "", { name: "Empty" })], {
          name: 'Card & "co"',
          hidden: true,
          locked: true,
        }),
      ],
      diagnostics: [],
    });
  });

  test("reads `var()` of a known token", () => {
    expect(importHtml(`<div style="color: var(--brand)"></div>`, TOKENS)).toEqual({
      nodes: [frame("div", [], { styles: { color: "var(--brand)" } })],
      diagnostics: [],
    });
  });

  test("reads a token in a shorthand, and a fallback (#124)", () => {
    const html = `<div style="border: 1px solid var(--brand, red); color: var(--nope, blue)"></div>`;
    const { nodes, diagnostics } = importHtml(html, TOKENS);
    expect(nodes[0]?.styles).toMatchObject({
      "border-top-color": "var(--brand)",
      "border-left-color": "var(--brand)",
      "border-top-width": "1px",
      color: "blue",
    });
    expect(diagnostics).toMatchObject([{ reason: "var-fallback-used", property: "color" }]);
  });

  test("`button` and `ul > li` have no diagnostic", () => {
    expect(importHtml(`<button>Go</button><ul><li>One</li><li>Two</li></ul>`, NO_TOKENS)).toEqual({
      nodes: [text("button", "Go"), frame("ul", [text("li", "One"), text("li", "Two")])],
      diagnostics: [],
    });
  });

  test("ignores comments without a diagnostic", () => {
    expect(importHtml(`<!-- a --><p>x<!-- b -->y</p>`, NO_TOKENS)).toEqual({
      nodes: [text("p", "xy")],
      diagnostics: [],
    });
  });

  test("never throws on an empty or unusual input", () => {
    for (const html of ["", "   ", "</div>", "<!doctype html>", "<html><body></body></html>"]) {
      expect(importHtml(html, NO_TOKENS).nodes).toEqual([]);
    }
    expect(importHtml("<", NO_TOKENS).nodes).toEqual([anonymous("<")]);
  });

  test("handles deep nesting without overflowing the stack", () => {
    const depth = 20_000;
    const { nodes } = importHtml("<div>".repeat(depth) + "x" + "</div>".repeat(depth), NO_TOKENS);
    let count = 0;
    for (let current = nodes[0]; current !== undefined; current = current.children[0]) count++;
    expect(count).toBe(depth);
  });
});

describe("importHtml: sanitization", () => {
  const HOSTILE =
    `<div onclick="alert(1)" style="background-image: url(javascript:alert(1)); color: red">` +
    `<script>alert(1)</script><a href="javascript:alert(1)">Click</a>` +
    `<img src="x" onerror="alert(1)"><iframe src="https://example.com"></iframe></div>`;

  test("a hostile fixture gives a clean Frame and an `a` Text, with every diagnostic", () => {
    const result = importHtml(HOSTILE, NO_TOKENS);
    expect(result.nodes).toEqual([
      // The `color` goes with the background it was chosen for (#123).
      frame("div", [text("a", "Click")]),
    ]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        reason: "unsupported-attribute",
        tag: "div",
        attribute: "onclick",
      }),
      expect.objectContaining({
        tag: "div",
        attribute: "style",
        property: "background-image",
        value: "url(javascript:alert(1))",
      }),
      expect.objectContaining({ reason: "depends-on-refused", tag: "div", property: "color" }),
      expect.objectContaining({ reason: "unsupported-element", tag: "script" }),
      expect.objectContaining({ reason: "unsupported-attribute", tag: "a", attribute: "href" }),
      expect.objectContaining({
        reason: "unsupported-image-source",
        tag: "img",
        attribute: "src",
        value: "x",
      }),
      expect.objectContaining({ reason: "unsupported-element", tag: "iframe" }),
    ]);
    const json = JSON.stringify(result.nodes);
    for (const word of ["script", "javascript:", "onclick", "onerror", "alert"]) {
      expect(json).not.toContain(word);
    }
  });

  test("converts unknown tags to `div` or `span`, keeping content and styles", () => {
    // Inside a text, a `strong` is a range with the weight HTML gives it, not a converted node.
    expect(importHtml(`<blockquote><strong>x</strong></blockquote>`, NO_TOKENS)).toEqual({
      nodes: [
        text("div", "x", { ranges: [{ start: 0, end: 1, styles: { "font-weight": "bolder" } }] }),
      ],
      diagnostics: [
        {
          reason: "converted-element",
          tag: "blockquote",
          message: "`<blockquote>` is not an accepted tag: converted to `div`.",
        },
      ],
    });
    expect(
      importHtml(`<blockquote><strong>x</strong><p>y</p></blockquote>`, NO_TOKENS).diagnostics,
    ).toEqual([
      expect.objectContaining({ reason: "converted-element", tag: "blockquote" }),
      {
        reason: "converted-element",
        tag: "strong",
        message:
          "`<strong>` is not an accepted tag: converted to `span`, with `font-weight: bolder`, " +
          "the style HTML gives it.",
      },
    ]);
    expect(importHtml(`<em style="color: red">x</em><my-el>y</my-el>`, NO_TOKENS).nodes).toEqual([
      text("span", "x", { styles: { "font-style": "italic", color: "red" } }),
      text("div", "y"),
    ]);
  });

  test("a `strong` read as a node keeps the weight HTML gives it, and says so (#121)", () => {
    // In a text, it is a range (#72); alone, a node.
    expect(importHtml(`<p>a <strong>b</strong></p>`, NO_TOKENS).nodes).toEqual([
      text("p", "a b", { ranges: [{ start: 2, end: 3, styles: { "font-weight": "bolder" } }] }),
    ]);
    expect(importHtml(`<strong>b</strong>`, NO_TOKENS)).toEqual({
      nodes: [text("span", "b", { styles: { "font-weight": "bolder" } })],
      diagnostics: [
        {
          reason: "converted-element",
          tag: "strong",
          message:
            "`<strong>` is not an accepted tag: converted to `span`, with `font-weight: bolder`, " +
            "the style HTML gives it.",
        },
      ],
    });
  });

  test("a converted element read as a node keeps HTML's styles: named, a box, a Frame (#121)", () => {
    expect(importHtml(`<p>a <code style="padding: 2px 4px">x</code></p>`, NO_TOKENS).nodes).toEqual(
      [
        frame("p", [
          anonymous("a "),
          text("span", "x", {
            styles: {
              "font-family": "monospace",
              "padding-top": "2px",
              "padding-right": "4px",
              "padding-bottom": "2px",
              "padding-left": "4px",
            },
          }),
        ]),
      ],
    );
    expect(importHtml(`<sup data-od-name="Note">2</sup>`, NO_TOKENS).nodes).toEqual([
      text("span", "2", {
        name: "Note",
        styles: { "vertical-align": "super", "font-size": "smaller" },
      }),
    ]);
    expect(
      importHtml(`<em style="display: flex"><span>a</span><span>b</span></em>`, NO_TOKENS).nodes,
    ).toEqual([
      frame("span", [text("span", "a"), text("span", "b")], {
        styles: { "font-style": "italic", display: "flex" },
      }),
    ]);
  });

  test("a converted element's own value wins over HTML's, which is then not added (#121)", () => {
    const result = importHtml(
      `<mark style="background: none; padding: 1px">x</mark>` +
        `<strong style="font-weight: 300; padding: 1px">y</strong>`,
      NO_TOKENS,
    );
    const [mark, strong] = result.nodes;
    // `background` sets `background-color`, so only `color` comes from HTML.
    expect(mark?.styles.color).toBe("black");
    expect(mark?.styles["background-color"]).toBe("transparent");
    expect(strong?.styles["font-weight"]).toBe("300");
    expect(result.diagnostics.map(({ message }) => message)).toEqual([
      "`<mark>` is not an accepted tag: converted to `span`, with `color: black`, the style HTML " +
        "gives it.",
      "`<strong>` is not an accepted tag: converted to `span`.",
    ]);
  });

  test("an `abbr` with a `title` keeps the dotted underline HTML gives it (#121)", () => {
    const dotted = { "text-decoration-line": "underline", "text-decoration-style": "dotted" };
    // As a node: the `title` is dropped, its underline kept.
    expect(importHtml(`<abbr title="HyperText">HTML</abbr>`, NO_TOKENS)).toEqual({
      nodes: [text("span", "HTML", { styles: dotted })],
      diagnostics: [
        {
          reason: "converted-element",
          tag: "abbr",
          message:
            "`<abbr>` is not an accepted tag: converted to `span`, with " +
            "`text-decoration-line: underline; text-decoration-style: dotted`, the styles HTML " +
            "gives it.",
        },
        expect.objectContaining({ reason: "unsupported-attribute", attribute: "title" }),
      ],
    });
    // In a text: a range.
    expect(
      importHtml(`<p>An <abbr title="HyperText">HTML</abbr> page</p>`, NO_TOKENS).nodes,
    ).toEqual([text("p", "An HTML page", { ranges: [{ start: 3, end: 7, styles: dotted }] })]);
    // Without a `title`, nothing; its own decoration wins.
    expect(importHtml(`<abbr>HTML</abbr>`, NO_TOKENS).nodes).toEqual([text("span", "HTML")]);
    expect(
      importHtml(`<abbr title="x" style="text-decoration-line: none">HTML</abbr>`, NO_TOKENS).nodes,
    ).toEqual([
      text("span", "HTML", {
        styles: { "text-decoration-style": "dotted", "text-decoration-line": "none" },
      }),
    ]);
  });

  describe("an `hr` becomes a `div` with a top border (#126)", () => {
    const line = {
      "margin-top": "0.5em",
      "margin-bottom": "0.5em",
      "border-top-width": "1px",
      "border-top-style": "solid",
      "border-top-color": "gray",
    };

    test("with the styles HTML draws it with, said in the diagnostic", () => {
      expect(importHtml("<hr>", NO_TOKENS)).toEqual({
        nodes: [frame("div", [], { styles: line })],
        diagnostics: [
          {
            reason: "converted-element",
            tag: "hr",
            message:
              "`<hr>` is not an accepted tag: converted to `div`, with `margin-top: 0.5em; " +
              "margin-bottom: 0.5em; border-top-width: 1px; border-top-style: solid; " +
              "border-top-color: gray`, the styles HTML gives it.",
          },
        ],
      });
    });

    test.each([
      [
        "border: none; height: 1px; background: #eee; margin: 24px 0",
        { "margin-top": "24px", height: "1px", "background-color": "#eee" },
        "none",
      ],
      ["border: 0; border-top: 2px dashed #ccc", { "border-top-width": "2px" }, "dashed"],
      ["border-color: #eee", { "border-top-width": "1px", "border-top-color": "#eee" }, "solid"],
    ])("what its own style sets wins: %s", (style, styles, drawn) => {
      const [imported] = nodes(`<hr style="${style}">`);
      expect(imported?.styles).toMatchObject({ ...styles, "border-top-style": drawn });
    });

    test("its `color` colors the line, as in HTML", () => {
      const [imported] = nodes(`<hr style="color: red">`);
      expect(imported?.styles.color).toBe("red");
      expect(imported?.styles).not.toHaveProperty("border-top-color");
    });

    test("a side it draws has HTML's width, not `medium`", () => {
      const [imported] = nodes(`<hr style="border-style: solid">`);
      expect(imported?.styles).toMatchObject({
        "border-top-width": "1px",
        "border-right-width": "1px",
        "border-bottom-width": "1px",
        "border-left-width": "1px",
      });
    });

    test("a side it says not to draw gets no width", () => {
      const [imported] = nodes(`<hr style="border-right-style: none; border-left-style: hidden">`);
      expect(imported?.styles).not.toHaveProperty("border-right-width");
      expect(imported?.styles).not.toHaveProperty("border-left-width");
    });

    test("between two texts, it is a node of its own", () => {
      expect(nodes("<div>a<hr>b</div>")).toEqual([
        frame("div", [anonymous("a"), frame("div", [], { styles: line }), anonymous("b")]),
      ]);
    });
  });

  test("a range takes an underline's offset, word spacing and a stroke (#126)", () => {
    const styles =
      "text-decoration: underline; text-underline-offset: 4px; word-spacing: 2px; " +
      "-webkit-text-stroke: 1px red";
    const [imported] = nodes(`<p>a <span style="${styles}">b</span></p>`);
    expect(imported?.ranges).toEqual([
      {
        start: 2,
        end: 3,
        styles: expect.objectContaining({
          "text-underline-offset": "4px",
          "word-spacing": "2px",
          "-webkit-text-stroke-width": "1px",
          "-webkit-text-stroke-color": "red",
        }),
      },
    ]);
    // The line of `u` keeps its own offset inside: no flat range says it.
    const [nested] = nodes(`<p><u>a <span style="text-underline-offset: 4px">b</span></u></p>`);
    expect(nested?.type).toBe("Frame");
  });

  test("a `q` converted to `span` says its quotes are lost (#121)", () => {
    expect(importHtml(`<q>hi</q>`, NO_TOKENS).diagnostics).toEqual([
      {
        reason: "converted-element",
        tag: "q",
        message:
          "`<q>` is not an accepted tag: converted to `span`. Its quotes are generated content " +
          "(`content`), which inline styles cannot set: lost.",
      },
    ]);
  });

  test.each([
    "b",
    "strong",
    "i",
    "em",
    "u",
    "s",
    "small",
    "code",
    "kbd",
    "mark",
    "sub",
    "sup",
    "abbr",
    "cite",
    "q",
    "time",
  ])("converts `%s` to `span`, with the styles HTML gives it (#121)", (tag) => {
    const styles = HTML_STYLES[tag] ?? {};
    expect(importHtml(`<${tag}>x</${tag}>`, NO_TOKENS).nodes).toEqual([
      text("span", "x", { styles }),
    ]);
    // They are valid styles, in canonical form.
    for (const [property, value] of Object.entries(styles)) {
      expect(validateStyle(property, value, NO_TOKENS)).toEqual({ ok: true, value });
    }
  });

  test("drops an element that breaks the nesting rule, with its content", () => {
    expect(importHtml(`<li><blockquote><li>x</li></blockquote></li>`, NO_TOKENS)).toEqual({
      nodes: [frame("li", [frame("div")])],
      diagnostics: [
        expect.objectContaining({ reason: "converted-element", tag: "blockquote" }),
        expect.objectContaining({ reason: "invalid-nesting", tag: "li" }),
      ],
    });
    // The parser keeps a custom element in `p`, but it becomes a `div`.
    expect(reasons(`<p>a<my-el><span>b</span></my-el></p>`)).toEqual([
      ["converted-element", "my-el"],
      ["invalid-nesting", "my-el"],
    ]);
  });

  test.each([
    "<br>",
    "<wbr>",
    "<input>",
    "<textarea>x</textarea>",
    "<select><option>x</option></select>",
    "<math><mi>x</mi></math>",
    "<iframe></iframe>",
    "<object></object>",
    "<embed>",
    "<video></video>",
    "<audio></audio>",
    "<canvas></canvas>",
    "<picture></picture>",
    "<script>x</script>",
    "<style>p{}</style>",
    "<template><p>x</p></template>",
    "<noscript><p>x</p></noscript>",
    "<link>",
    "<meta>",
  ])("drops %s with an `unsupported-element` diagnostic", (html) => {
    const result = importHtml(html, NO_TOKENS);
    expect(result.nodes).toEqual([]);
    expect(result.diagnostics.map(({ reason }) => reason)).toEqual(["unsupported-element"]);
  });
});

describe("importHtml: what the parser changes", () => {
  test("a styled `body` wrapper is reported, its content kept", () => {
    expect(
      importHtml(`<body style="padding: 8px" onload="x()"><p>a</p></body>`, NO_TOKENS),
    ).toEqual({
      nodes: [text("p", "a")],
      diagnostics: [
        {
          reason: "ignored-tag",
          tag: "body",
          message:
            "`<body>` is ignored by the HTML parser here, with its attributes (style, onload): its content is kept.",
        },
      ],
    });
  });

  test.each(["html", "head", "body", "frameset", "frame"])(
    "`<%s>` never becomes a node, and is reported",
    (tag) => {
      const result = importHtml(`<${tag}><p>x</p></${tag}>`, NO_TOKENS);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ reason: "ignored-tag", tag }),
      );
      expect(JSON.stringify(result.nodes)).not.toContain(`"tag":"${tag}"`);
    },
  );

  test("reports every wrapper of a whole document", () => {
    const html = `<!doctype html><html lang="en"><head><title>T</title></head><body><p>a</p></body></html>`;
    expect(reasons(html)).toEqual([
      ["ignored-tag", "html"],
      ["ignored-tag", "head"],
      ["ignored-tag", "body"],
      ["converted-element", "title"],
    ]);
  });

  test("a `</p>` with no open `p` is reported: the parser makes it an empty `p`", () => {
    expect(importHtml(`<p>one<div>two</div></p>`, NO_TOKENS)).toEqual({
      nodes: [text("p", "one"), text("div", "two"), frame("p")],
      diagnostics: [
        {
          reason: "implied-element",
          tag: "p",
          message:
            "`</p>` closes no open `p`: the HTML parser reads it as an empty `<p></p>`. Check the nesting: a `p` only holds span, a, label, button, img and svg.",
        },
      ],
    });
    expect(importHtml(`<p>a</p><p><span>b</span></p>`, NO_TOKENS).diagnostics).toEqual([]);
  });

  // #120: the parser splits what cannot nest, as a browser does; the agent is told where and why.
  test.each([
    [
      "<button>a<button>b</button></button>",
      "button",
      "`<button>` cannot contain `<button>`: the HTML parser closed the first `button` before the second. Check the nesting.",
    ],
    [
      "<a>a<a>b</a></a>",
      "a",
      "`<a>` cannot contain `<a>`: the HTML parser closed the first `a` before the second. Check the nesting.",
    ],
    [
      "<h1>a<h2>b</h2></h1>",
      "h2",
      "`<h1>` cannot contain `<h2>`: the HTML parser closed the `h1` before the `h2`. Check the nesting.",
    ],
  ])("`%s` is split by the parser, with one diagnostic", (html, tag, message) => {
    const result = importHtml(`<div>${html}</div>`, NO_TOKENS);
    expect(result.diagnostics).toEqual([{ reason: "implied-end-tag", tag, message }]);
    // Split as a browser splits it: two siblings.
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.children).toHaveLength(2);
  });

  test("an element closed with what it holds open is reported once, by its outermost", () => {
    expect(importHtml(`<button><span>a<button>b</button></span></button>`, NO_TOKENS)).toEqual({
      nodes: [text("button", "a"), text("button", "b")],
      diagnostics: [
        {
          reason: "implied-end-tag",
          tag: "button",
          message:
            "`<button>` cannot contain `<button>`: the HTML parser closed the first `button` before the second. Check the nesting.",
        },
      ],
    });
    // Out of an `svg`, an HTML element closes the `svg`: what follows is no longer in it.
    expect(reasons(`<div><svg><g><p>x</p></g></svg></div>`)).toEqual([["implied-end-tag", "p"]]);
  });

  test("an end tag that closes nothing is reported", () => {
    expect(importHtml(`<div>a</div></div>`, NO_TOKENS)).toEqual({
      nodes: [text("div", "a")],
      diagnostics: [
        {
          reason: "ignored-end-tag",
          tag: "div",
          message: "`</div>` closes no open `div`: the HTML parser ignores it. Check the nesting.",
        },
      ],
    });
    // The `div` keeps the `span` from closing: what follows it stays in the `span`.
    expect(reasons(`<span><div>x</span></div>`)).toEqual([["ignored-end-tag", "span"]]);
    // A list item nested in another is split, and its second end tag closes nothing.
    expect(reasons(`<ul><li>a<li>b</li></li></ul>`)).toEqual([["ignored-end-tag", "li"]]);
  });

  test("valid HTML is not reported: end tags it may leave out, end tags of ignored tags", () => {
    for (const html of [
      "<p>a<p>b",
      "<div><p>a<div>b</div></div>",
      "<h1>a</h1><h2>b</h2>",
      "<button>a</button><button>b</button>",
      "<a>a</a><span><a>b</a></span>",
      `<html><head></head><body><p>a</p></body></html>`,
      `<svg><g></g></svg><p>x</p>`,
    ]) {
      expect(
        reasons(html).filter(
          ([reason]) => reason !== "ignored-tag" && reason !== "converted-element",
        ),
      ).toEqual([]);
    }
    // An end tag the split leaves with nothing to close is part of the one report.
    expect(reasons(`<p>a<button>b<button>c</button></button></p>`)).toEqual([
      ["implied-end-tag", "button"],
    ]);
  });

  // Review of #138: the parser hands a table's end tag back to itself once its white space is read.
  test("an indented table's end tags close what they close: no report", () => {
    expect(endTags("<table> </table>")).toEqual([]);
    expect(endTags("<table><tr><td>A</td>\n</tr>\n</table>")).toEqual([]);
    expect(
      endTags("<table>\n  <tbody>\n    <tr>\n      <td>a</td>\n    </tr>\n  </tbody>\n</table>"),
    ).toEqual([]);
    // A stray end tag there is reported once.
    expect(endTags("<table> </div></table>")).toEqual([["ignored-end-tag", "div"]]);
  });

  test("a nested link names the link, not what the parser closed with it", () => {
    expect(importHtml(`<a><div><span>x<a>y</a></span></div></a>`, NO_TOKENS).diagnostics).toEqual([
      {
        reason: "implied-end-tag",
        tag: "a",
        message:
          "`<a>` cannot contain `<a>`: the HTML parser closed the first `a` before the second. Check the nesting.",
      },
    ]);
  });

  test("what a dropped element holds explains no end tag after it", () => {
    for (const [html, tag] of [
      ["<div><template><body></body></template></body></div>", "body"],
      ["<div><select><button>a</button></select></button></div>", "button"],
      ["<div><template><div><span>a</div></template></span></div>", "span"],
      ["<div><svg><g><a></g></svg></a></div>", "a"],
      [`<div><svg><path d="M0 0"></svg></path></div>`, "path"],
    ] as const) {
      expect(reasons(html)).toContainEqual(["ignored-end-tag", tag]);
    }
    // The `svg` itself, closed by an HTML end tag, is still explained.
    expect(reasons("<div><svg></div></svg>")).toEqual([]);
  });

  test("an svg element named in camel case is explained by the split that closed it", () => {
    expect(reasons("<svg><linearGradient><p>x</p></linearGradient></svg>")).toEqual([
      ["implied-end-tag", "p"],
    ]);
    expect(reasons("<svg><clipPath><p>x</p></clipPath></svg>")).toEqual([["implied-end-tag", "p"]]);
  });

  test("a formatting element the parser reopens explains no later end tag", () => {
    expect(endTags("<a>a<b>b<a>c</a></b></a><div>x</b></div>")).toEqual([
      ["implied-end-tag", "a"],
      ["ignored-end-tag", "b"],
    ]);
    expect(endTags(`<button><a>a<button>b</button></a></button><div>x</a></div>`)).toEqual([
      ["implied-end-tag", "button"],
      ["ignored-end-tag", "a"],
    ]);
  });
});

/** Inputs that make a parser report per level, `depth` levels deep, with the reports they give. */
const deepInputs = (depth: number) =>
  [
    ["<div>".repeat(depth) + "</p>".repeat(depth), depth],
    ["<div>".repeat(depth) + "<body>".repeat(depth), depth],
    ["<button>".repeat(depth), depth - 1],
    ["<div></div>" + "</div>".repeat(depth), depth],
  ] as const;

/** Imports every deep input at `depth`, checking its reports. */
function importDeep(depth: number): void {
  for (const [html, reports] of deepInputs(depth)) {
    expect(importHtml(html, NO_TOKENS).diagnostics).toHaveLength(reports);
  }
}

describe("importHtml: no parser report for what makes no node", () => {
  test.each([
    ["a top-level `</p>`, which the parser ignores", "</p>", [["ignored-end-tag", "p"]]],
    ["`</p>` in a `select`", "<select></p></select>", [["unsupported-element", "select"]]],
    [
      "`body` in a dropped `select`",
      "<select><body>x</body></select>",
      [["unsupported-element", "select"]],
    ],
    [
      "`body` and `</p>` in a dropped `template`",
      "<template><body></p></body></template>",
      [["unsupported-element", "template"]],
    ],
    [
      "a split `button` and a stray end tag in a dropped `template`",
      "<template><button><button></button></button></div></template>",
      [["unsupported-element", "template"]],
    ],
    [
      "`body` in an svg's dropped `foreignObject`",
      "<svg><foreignObject><body></body></foreignObject></svg>",
      [["unsupported-element", "foreignObject"]],
    ],
  ] as const)("%s", (_, html, expected) => {
    expect(reasons(html)).toEqual(expected.map((pair) => [...pair]));
  });

  test("a dropped element closed earlier does not silence later reports", () => {
    const html =
      `<html><head><meta charset="utf-8"><style>p{}</style></head>` +
      `<body style="padding: 8px"><p>k</p></body></html>`;
    expect(reasons(html)).toEqual([
      ["ignored-tag", "html"],
      ["ignored-tag", "head"],
      ["ignored-tag", "body"],
      ["unsupported-element", "meta"],
      ["unsupported-element", "style"],
    ]);
    expect(reasons(`<script>1</script><body style="padding: 8px"></body>`)).toEqual([
      ["ignored-tag", "body"],
      ["unsupported-element", "script"],
    ]);
    expect(reasons(`<div><textarea></textarea></p></div>`)).toEqual([
      ["implied-element", "p"],
      ["unsupported-element", "textarea"],
    ]);
  });

  test("what breaks out of an `svg` is reported, and closes it", () => {
    const svg = node({ type: "Svg", tag: "svg", markup: "<svg></svg>" });
    expect(importHtml(`<svg><body style="padding: 8px">kept</svg>`, NO_TOKENS)).toEqual({
      nodes: [svg, anonymous("kept")],
      diagnostics: [
        expect.objectContaining({ reason: "implied-end-tag", tag: "body" }),
        expect.objectContaining({ reason: "ignored-tag", tag: "body" }),
      ],
    });
    expect(importHtml(`<div><svg></p>X</svg></div>`, NO_TOKENS)).toEqual({
      nodes: [frame("div", [svg, frame("p"), anonymous("X")])],
      diagnostics: [expect.objectContaining({ reason: "implied-element", tag: "p" })],
    });
  });

  test("every start tag the parser ignores is reported, with its attributes", () => {
    expect(
      importHtml(`<div><td style="padding: 8px" onclick="x()">cell</td></div>`, NO_TOKENS),
    ).toEqual({
      nodes: [text("div", "cell")],
      diagnostics: [
        {
          reason: "ignored-tag",
          tag: "td",
          message:
            "`<td>` is ignored by the HTML parser here, with its attributes (style, onclick): its content is kept.",
        },
      ],
    });
    expect(reasons(`<form><form style="color: red">x</form></form>`)).toEqual([
      ["ignored-tag", "form"],
      ["converted-element", "form"],
    ]);
  });

  test.each([
    ["", "Frame"],
    ["<div></div>", "Frame"],
    ["<b><b>x</b></b>", "Frame"],
    ["x", "Text"],
  ])(
    "formatting nested around `%s` is read in linear time",
    (inside, type) => {
      const read = (depth: number) => {
        const { nodes } = importHtml(`${"<span>".repeat(depth)}${inside}`, NO_TOKENS);
        expect(nodes[0]?.type).toBe(type as "Frame");
      };
      expect(growthRatio(read, 150, 1200)).toBeLessThan(24);
    },
    60_000,
  );

  test("what an element holds that no text takes is a node, and what is beside it a text", () => {
    const { nodes } = importHtml(
      "<span><i>a</i><span><u><s>b</s></u></span></span><span><b>c</b><i>d</i></span>",
      NO_TOKENS,
    );
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({
      type: "Frame",
      children: [
        { type: "Text", text: "a" },
        { type: "Frame", children: [{ type: "Text", text: "b" }] },
      ],
    });
    expect(nodes[1]).toMatchObject({ type: "Text", text: "cd" });
  });

  test("reports stay linear in the depth of the input", () => {
    // Eight times deeper: about eight times as long when linear, sixty-four when quadratic.
    expect(growthRatio(importDeep, 2_500, 20_000)).toBeLessThan(24);
  }, 60_000);

  test("`</p>` in a table does make a `p`, and is reported", () => {
    const result = importHtml("<table></p></table>", NO_TOKENS);
    expect(result.nodes).toEqual([frame("p"), frame("div")]);
    expect(result.diagnostics.map(({ reason }) => reason)).toEqual([
      "implied-element",
      "converted-element",
    ]);
  });
});

describe("importHtml: every diagnostic reason", () => {
  test.each([
    ["unsupported-element", `<div style="display: flex">a<br>b</div>`, { tag: "br" }],
    ["converted-element", `<table></table>`, { tag: "table" }],
    ["invalid-nesting", `<p><button><div>x</div></button></p>`, { tag: "div" }],
    ["ignored-tag", `<body class="c"></body>`, { tag: "body" }],
    ["implied-element", `<div></p></div>`, { tag: "p" }],
    ["implied-end-tag", `<button><button></button></button>`, { tag: "button" }],
    ["ignored-end-tag", `<div></div></div>`, { tag: "div" }],
    ["unsupported-attribute", `<div class="c" id="i"></div>`, { attribute: "class" }],
    ["invalid-type", `<div data-od-type="Image"></div>`, { value: "Image" }],
    ["invalid-type", `<div data-od-type="Text"><p>x</p></div>`, { value: "Text" }],
    ["invalid-name", `<div data-od-name=""></div>`, { attribute: "data-od-name", value: "" }],
    ["invalid-name", `<div data-od-name="a&#10;b"></div>`, { value: "a\nb" }],
    ["invalid-flag", `<div data-od-hidden></div>`, { attribute: "data-od-hidden", value: "" }],
    ["invalid-flag", `<div data-od-locked="TRUE"></div>`, { attribute: "data-od-locked" }],
    ["syntax-error", `<div style="color red"></div>`, { attribute: "style" }],
    ["unsupported-property", `<div style="float: left"></div>`, { property: "float" }],
    ["invalid-value", `<div style="width: red"></div>`, { value: "red" }],
    ["unsupported-value", `<div style="display: contents"></div>`, {}],
    ["unsupported-unit", `<div style="width: 1pt"></div>`, {}],
    ["unsupported-function", `<div style="color: lab(50% 0 0)"></div>`, {}],
    ["important-not-supported", `<div style="color: red !important"></div>`, {}],
    ["unknown-token", `<div style="color: var(--nope)"></div>`, {}],
    ["token-mismatch", `<div style="width: var(--brand)"></div>`, {}],
    [
      "var-fallback-used",
      `<div style="color: var(--nope, red)"></div>`,
      { value: "var(--nope, red)" },
    ],
    ["token-mismatch", `<div style="border-top-color: var(--brand) red"></div>`, {}],
    ["var-in-shorthand-not-supported", `<div style="flex: var(--brand)"></div>`, {}],
  ] as const)("%s: %s", (reason, html, fields) => {
    const { diagnostics } = importHtml(html, TOKENS);
    expect(diagnostics[0]).toMatchObject({ reason, message: expect.any(String), ...fields });
  });

  test("the type, name and flags fall back to their defaults", () => {
    const html =
      `<p data-od-type="Image" data-od-name="" data-od-hidden="yes" data-od-locked="1">x</p>` +
      `<div data-od-type="Text"><p>y</p></div>`;
    expect(importHtml(html, NO_TOKENS).nodes).toEqual([
      text("p", "x"),
      frame("div", [text("p", "y")]),
    ]);
  });
});

const nodes = (html: string) => importHtml(html, NO_TOKENS).nodes;

describe("importHtml: mixed content and whitespace", () => {
  test("text before an inline element keeps its space", () => {
    // One text: the styled span is a range of it.
    expect(nodes(MIXED_CONTENT_FIXTURES.textBeforeInline)).toEqual([
      text("div", "Send now", { ranges: [{ start: 5, end: 8, styles: { color: "red" } }] }),
    ]);
    expect(nodes(`<div>Send <span data-od-name="Now" style="color: red">now</span></div>`)).toEqual(
      [
        frame("div", [
          anonymous("Send "),
          text("span", "now", { name: "Now", styles: { color: "red" } }),
        ]),
      ],
    );
  });

  test("indentation between blocks makes no node", () => {
    expect(nodes(MIXED_CONTENT_FIXTURES.indentationBetweenBlocks)).toEqual([
      frame("div", [text("div", "A"), text("div", "B")]),
    ]);
  });

  test("a space between two inline elements is kept", () => {
    expect(nodes(MIXED_CONTENT_FIXTURES.spaceBetweenInlines)).toEqual([text("p", "A B")]);
    // Between two nodes, as a node of its own.
    const named = `<p><span data-od-name="A">A</span> <span data-od-name="B">B</span></p>`;
    expect(nodes(named)).toEqual([
      frame("p", [
        text("span", "A", { name: "A" }),
        anonymous(" "),
        text("span", "B", { name: "B" }),
      ]),
    ]);
  });

  test("text around a block loses the space next to it", () => {
    expect(nodes(MIXED_CONTENT_FIXTURES.textAroundBlock)).toEqual([
      frame("div", [anonymous("A"), text("div", "B"), anonymous("C")]),
    ]);
  });

  test("an inline parent keeps the edge spaces", () => {
    expect(nodes(MIXED_CONTENT_FIXTURES.inlineParentEdges)).toEqual([text("span", " x y")]);
    expect(nodes(`<span> x <span data-od-name="Y">y</span></span>`)).toEqual([
      frame("span", [anonymous(" x "), text("span", "y", { name: "Y" })]),
    ]);
  });

  test("`data-od-type=Frame` makes direct text an anonymous Text child", () => {
    expect(nodes(MIXED_CONTENT_FIXTURES.frameWithDirectText)).toEqual([
      frame("div", [anonymous("text")]),
    ]);
  });

  test("a button is an inline neighbor", () => {
    expect(nodes(MIXED_CONTENT_FIXTURES.buttonNeighbor)).toEqual([
      frame("div", [anonymous("Amount: "), text("button", "Max")]),
    ]);
  });

  test("a dropped or converted element is a neighbor with the tag it gets", () => {
    // In a text, `<br>` is a line break and `strong` a range.
    expect(nodes(MIXED_CONTENT_FIXTURES.convertedNeighbors)).toEqual([
      text("div", "a\nb c", {
        ranges: [{ start: 4, end: 5, styles: { "font-weight": "bolder" } }],
      }),
    ]);
    expect(nodes(`<div>a <wbr> b <strong data-od-name="C">c</strong></div>`)).toEqual([
      frame("div", [
        anonymous("a"),
        anonymous("b "),
        text("span", "c", { name: "C", styles: { "font-weight": "bolder" } }),
      ]),
    ]);
  });

  test("an element dropped for its nesting is not an inline neighbor", () => {
    // A table resets the parser's button scope, so the inner `button` reaches the nesting rule.
    const [outer] = nodes(MIXED_CONTENT_FIXTURES.droppedForNesting);
    let cell = outer;
    for (let depth = 0; depth < 4; depth++) cell = cell?.children[0];
    expect(cell?.children).toEqual([anonymous("A"), anonymous("B")]);
  });

  test("in a flex container, a whitespace-only run makes no node, and text loses its edge spaces", () => {
    // Chrome lays out each run of text in a flex container as its own item, and renders none
    // that is only white space: a Text node there would be a flex item, adding a gap.
    expect(nodes(MIXED_CONTENT_FIXTURES.flexContainer)).toEqual([
      frame("div", [text("span", "A"), anonymous("b"), text("span", "C")], {
        styles: { display: "flex", "column-gap": "8px" },
      }),
    ]);
    const images = nodes(
      `<div style="display: flex">\n  <img src="asset://${"ab".repeat(32)}">\n  <img src="asset://${"cd".repeat(32)}">\n</div>`,
    );
    expect(images[0]?.children.map((child) => child.type)).toEqual(["Image", "Image"]);
  });

  test.each(["grid", "inline-grid", "inline-flex"])(
    "a %s container reads its text as a flex container does",
    (display) => {
      // Chrome renders no whitespace-only run in a grid container either: an item of its own there.
      const [container] = nodes(
        `<div style="display: ${display}">\n  <span>A</span>\n  <span>B</span>\n</div>`,
      );
      expect(container?.children).toEqual([text("span", "A"), text("span", "B")]);
    },
  );

  test.each(["inline", "inline-block", "inline-flex", "inline-grid"])(
    "a div with display: %s is an inline neighbor, and an inline parent",
    (display) => {
      // Chrome keeps the spaces around an inline-level box, whatever its tag.
      const [outer] = nodes(`<div>one <div style="display: ${display}">two</div> three</div>`);
      expect(outer?.children.map((child) => child.text)).toEqual(["one ", "two", " three"]);
      // An inline-flex or inline-grid parent lays out its children as items instead.
      const [parent] = nodes(`<div style="display: ${display}"> x <b data-od-name="Y">y</b></div>`);
      const edges = display === "inline" || display === "inline-block" ? " x " : "x";
      expect(parent?.children[0]).toEqual(anonymous(edges));
    },
  );

  test.each([
    '<span style="display: none">hidden</span>',
    '<div style="display: none">hidden</div>',
    '<span data-od-hidden="true">hidden</span>',
    '<div data-od-hidden="true">hidden</div>',
  ])("a hidden element is no neighbor: the text around it keeps its spaces (%s)", (hidden) => {
    // Chrome renders `one three`: the hidden box is not there, the spaces around it are.
    const [outer] = nodes(`<div>one ${hidden}three</div>`);
    expect(outer?.children.map((child) => child.text)).toEqual(["one ", "hidden", "three"]);
    const [next] = nodes(`<div>one ${hidden} <span>three</span></div>`);
    expect(next?.children.map((child) => child.text)).toEqual(["one ", "hidden", " ", "three"]);
  });

  test("a display set by a token is read through the token", () => {
    const tokens: Tokens = {
      modes: ["default"],
      items: { "--mode": { type: "fontFamily", values: { default: "inline" } } },
    };
    const html = `<div>one <span style="display: block; display: var(--mode)">two</span> three</div>`;
    const [outer] = importHtml(html, tokens).nodes;
    expect(outer?.children.map((child) => child.text)).toEqual(["one ", "two", " three"]);
    const parent = `<div style="display: var(--mode)"> x <b data-od-name="Y">y</b></div>`;
    expect(importHtml(parent, tokens).nodes[0]?.children[0]).toEqual(anonymous(" x "));
  });

  test("a span with display: block is not an inline neighbor, nor an inline parent", () => {
    const [outer] = nodes(`<div>one <span style="display: block">two</span> three</div>`);
    expect(outer?.children.map((child) => child.text)).toEqual(["one", "two", "three"]);
    const [parent] = nodes(`<span style="display: block"> x <b data-od-name="Y">y</b></span>`);
    expect(parent?.children[0]).toEqual(anonymous("x "));
  });

  test("text at the top level is read as in a block parent", () => {
    expect(nodes(MIXED_CONTENT_FIXTURES.topLevelText)).toEqual([
      text("span", "Hello x", {
        ranges: [{ start: 6, end: 7, styles: { "font-weight": "bolder" } }],
      }),
      text("div", "y"),
    ]);
  });
});

describe("importHtml: fuzz", () => {
  const PIECES = [
    "<div>",
    "</div>",
    "<p>",
    "</p>",
    "<span>",
    "</span>",
    "<a>",
    "<button>",
    "<li>",
    "<ul>",
    "<h1>",
    "<h2>",
    "<table>",
    "<td>",
    "<strong>",
    "<br>",
    "<svg>",
    "</svg>",
    `<svg viewBox="0 0 8 8" onload="x()" style="width: 8px" data-od-name="I">`,
    `<path d="M0 0" fill="url(#a)" style="fill: red"/>`,
    `<linearGradient id="a"><stop offset="0"/></linearGradient>`,
    `<use href="https://example.com/a.svg#b"/>`,
    "<foreignObject>",
    "<title>",
    "<script>",
    "</script>",
    "<template>",
    "<!--",
    "-->",
    "<my-el>",
    "text",
    " ",
    "\n",
    "&amp;",
    "&#0;",
    "\u0000",
    "é",
    "<",
    ">",
    `"`,
    `<div style="padding: 1px 2px; color: var(--brand)">`,
    `<p style="width: 1pt; display: flex">`,
    `<span data-od-type="Text" data-od-name="n">`,
    `<div data-od-type="Frame" data-od-hidden="true" data-od-locked="x">`,
    `<div style="color: rgb(">`,
    `<a href="javascript:x" onclick="y">`,
    `<img src="asset://${"ab".repeat(32)}" alt="" style="object-fit: cover">`,
    `<img src="https://example.com/x.png">`,
    `<img data-od-type="Text" src="asset://${"0".repeat(64)}">`,
    "<img>",
  ];

  test("never throws and only returns valid nodes", () => {
    const rng = seededRandom(20261211);
    let images = 0;
    let svgs = 0;
    const doc = createDocument();
    doc.pages["1-f"] = { name: "Page", sortKey: "a0" };
    for (let round = 0; round < 1000; round++) {
      let html = "";
      const length = Math.floor(rng() * 30);
      for (let i = 0; i < length; i++) html += PIECES[Math.floor(rng() * PIECES.length)];
      const imported = importHtml(html, TOKENS).nodes;
      expect(checkNesting(doc, "1-f", imported)).toEqual({ ok: true });
      const stack = [...imported];
      for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
        expect(
          current.type === "Image"
            ? current.tag === "img"
            : current.type === "Svg"
              ? current.tag === "svg"
              : isTag(current.tag),
        ).toBe(true);
        expect(current.name === undefined || isValidName(current.name)).toBe(true);
        for (const [property, value] of Object.entries(current.styles)) {
          expect(validateStyle(property, value, TOKENS)).toEqual({ ok: true, value });
        }
        if (current.type === "Text") {
          expect(current.children).toEqual([]);
          expect(current.text).toBe(normalizeText(current.text ?? "", current.tag as Tag));
        } else {
          expect(current.text).toBeUndefined();
        }
        if (current.type === "Image") {
          expect(current.children).toEqual([]);
          expect(isAssetReference(current.src)).toBe(true);
          images++;
        } else {
          expect(current.src).toBeUndefined();
        }
        if (current.type === "Svg") {
          expect(current.children).toEqual([]);
          expect(isCanonicalSvg(current.markup)).toBe(true);
          svgs++;
        } else {
          expect(current.markup).toBeUndefined();
        }
        stack.push(...current.children);
      }
    }
    expect(images).toBeGreaterThan(0);
    expect(svgs).toBeGreaterThan(0);
  });
});
