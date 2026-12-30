import { describe, expect, test } from "bun:test";
import {
  createDocument,
  createIdGenerator,
  type Document,
  executeCommand,
  type ExportCodeResult,
  exportHtml,
  exportJsx,
  exportTailwind,
  getChildren,
  getPages,
  MVP_PROPERTIES,
  type NodeId,
  type Styles,
} from "../src/index.ts";
import { tailwindClasses } from "../src/tailwind.ts";
import {
  ASSETS,
  CSS_EXAMPLES,
  generate,
  pickCommand,
  SVG_ICONS,
  TOKEN_EXAMPLES,
} from "../src/testing.ts";
import {
  acceptedValues,
  classesOf,
  compileTailwind,
  renderComponent,
  rewriteHtml,
} from "./code.ts";
import { cloneDocument, growthRatio, seededRandom, workspace } from "./helpers.ts";

type Exported = Extract<ExportCodeResult, { ok: true }>;

function done(result: ExportCodeResult): Exported {
  if (!result.ok) throw new Error(result.message);
  return result;
}

/** `a: b; c: d` as `setStyles` takes it. */
const declared = (styles: string) =>
  styles.split("; ").map((each) => {
    const [property, value] = each.split(": ");
    return { property, value };
  });

/** A workspace whose artboard holds `html`; `ids` are its nodes at the top. */
function design(html: string, styles = "") {
  const w = workspace();
  const page = w.page();
  const { nodeId: board } = w.ok<{ nodeId: NodeId }>("createArtboard", {
    pageId: page,
    name: "Board",
    width: 400,
    height: 300,
  }).output;
  if (styles !== "") w.ok("setStyles", { nodeIds: [board], declarations: declared(styles) });
  const insert = (text: string) =>
    w.ok<{ nodeIds: NodeId[] }>("insertHtml", { parent: board, html: text }).output.nodeIds;
  return { w, board, ids: insert(html) as [NodeId, ...NodeId[]] };
}

/** What the component of node `id` returns, without the lines around it. */
const body = ({ code }: Exported) =>
  code
    .split("\n")
    .slice(2, -3)
    .map((line) => line.slice(4))
    .join("\n");

const plainClasses = (styles: Styles) => tailwindClasses(styles, () => false);
/** A width, an opacity and a border width with `size` digits, in a unit no scale of Tailwind has. */
const longNumbers = (size: number) => {
  const number = "1".repeat(size);
  plainClasses({ width: `${number}vw`, opacity: `${number}e1`, "border-top-width": `${number}vw` });
};

/** The name the code has for an image. */
const fileOf = (src: string) => `image-${src.slice("asset://".length).slice(0, 12)}`;

/** An icon whose fill is a gradient with an ID. */
const gradient = (color: string, id: string) =>
  `<svg viewBox="0 0 8 8"><linearGradient id="${id}"><stop stop-color="${color}"/></linearGradient>` +
  `<rect width="8" height="8" fill="url(#${id})"/></svg>`;

/** The `inherited` of the element that holds the text "x" alone. */
const inheritedBy = (html: string, styles?: string) => {
  const { w } = design(html, styles);
  const [id] = Object.entries(w.doc.nodes).find(
    ([, node]) => node.type === "Text" && node.text === "x",
  ) as [NodeId, unknown];
  const [jsx, tailwind] = [exportJsx, exportTailwind].map((write) => done(write(w.doc, id)));
  expect(tailwind?.inherited).toEqual(jsx?.inherited as Styles);
  return jsx?.inherited;
};
const ICON = '<svg viewBox="0 0 8 8"></svg>';

/** A text "x" beside an icon, in a heading or a button with these styles. */
const headed = (styles: string) => `<h2 style="display: flex${styles}">${ICON}<span>x</span></h2>`;
const inButton = (styles: string) =>
  `<div style="font-size: 20px; color: red; font-weight: 700; letter-spacing: 2px; white-space: nowrap">` +
  `<button style="display: flex${styles}">${ICON}<span>x</span></button></div>`;

/** A text "x" in `depth` elements styled `each`, in one styled `first`. */
const nested = (depth: number, first: string, each: string) =>
  `<div style="${first}">${`<div style="${each}">`.repeat(depth)}<p>x</p>${"</div>".repeat(depth)}</div>`;

/** `inherited` and `css` of the text "x", with these tokens, in each mode. */
const inModes = (html: string, tokens: Record<string, [string, string, string]>) => {
  const { w, ids } = design("<div></div>");
  w.ok("addMode", { name: "dark" });
  for (const [name, [type, light, dark]] of Object.entries(tokens)) {
    w.ok("setToken", { name, type, value: light });
    w.ok("setToken", { name, type, value: dark, mode: "dark" });
  }
  w.ok("insertHtml", { parent: ids[0], html });
  const id = Object.keys(w.doc.nodes).find((each) => w.doc.nodes[each]?.type === "Text");
  return ["default", "dark"].map((mode) => {
    const { inherited, css } = done(exportJsx(w.doc, id as NodeId, { mode }));
    return { inherited, css };
  });
};

/** Reads an export whose lengths have so many digits. */
const readDigits = (length: number) => {
  const digits = "1".repeat(length);
  inheritedBy(
    `<div style="font-size: 10px"><p>x</p></div>`,
    `font-size: 20px; letter-spacing: 0.${digits}px; word-spacing: 0.${digits}em`,
  );
};

describe("exportJsx", () => {
  test("writes a component: elements, inline styles, text and icons", () => {
    const { w, ids } = design(
      `<section data-od-name="Pay card" style="display: flex; padding: 8px; -webkit-line-clamp: 3">` +
        `<h2 style="color: #fff">Send <b>now</b><br>or later</h2><div></div>` +
        `<svg viewBox="0 0 8 8" style="width: 16px"><path d="M0 0h8" stroke-width="2" clip-path="url(#a)"/></svg>` +
        `</section>`,
    );
    expect(done(exportJsx(w.doc, ids[0]))).toEqual({
      ok: true,
      code: `export function PayCard() {
  return (
    <section style={{ WebkitLineClamp: "3", display: "flex", padding: "8px" }}>
      <h2 style={{ color: "#fff" }}>{"Send "}<span style={{ fontWeight: "bolder" }}>now</span><br />or later</h2>
      <div />
      <svg viewBox="0 0 8 8" style={{ width: "16px" }}>
        <path clipPath="url(#a)" d="M0 0h8" strokeWidth="2" />
      </svg>
    </section>
  );
}
`,
      assets: [],
    });
  });

  test("the text of an icon keeps its parts, its order and its white space", () => {
    const { w, ids } = design(
      `<svg><text font-family="'Open Sans', serif" style="white-space: pre">Pay <tspan dy="4">{now}</tspan>` +
        `later</text><text text-anchor="middle">One</text></svg>`,
    );
    expect(done(exportJsx(w.doc, ids[0])).code).toBe(`export function Icon() {
  return (
    <svg>
      <text fontFamily="'Open Sans', serif" xmlSpace="preserve">
        {"Pay "}
        <tspan dy="4">{"{now}"}</tspan>
        later
      </text>
      <text textAnchor="middle">One</text>
    </svg>
  );
}
`);
  });

  test("the family of an icon's own root is not reset in Tailwind", () => {
    const [plain, named] = ["", ` font-family="monospace"`].map((attributes) => {
      const { w, ids } = design(`<svg${attributes}><text>a</text></svg>`);
      return done(exportTailwind(w.doc, ids[0])).code;
    });
    expect(plain).toContain("[font-family:initial]");
    expect(named).not.toContain("[font-family:");
  });

  test("a text comes back as it is, whatever JSX reads in it", () => {
    const texts = [
      "{braces} <b>&amp;</b> \"quotes\" 'and' \\n",
      "a  b",
      "nbsp\u00a0here",
      "\u200bzero",
      "// no comment",
      "line\nbreak\n\nend",
      "日本 🎨",
      "\u2028",
    ];
    for (const text of texts) {
      const w = workspace();
      const id = w.text(w.page(), text);
      const { html } = renderComponent(done(exportJsx(w.doc, id)).code);
      const plain = exportHtml(w.doc, id);
      if (!plain.ok) throw new Error(plain.message);
      expect(rewriteHtml(html, () => undefined)).toBe(shownHtml(plain.html));
    }
  });

  test.each([
    ["Pay card", "PayCard"],
    ["Été / 2 rows", "Ete2Rows"],
    ["2 rows", "Component2Rows"],
    ["日本", "Component"],
    ["pay-card_v2", "PayCardV2"],
  ])("the component of %p is %s", (name, component) => {
    const w = workspace();
    const id = w.frame(w.page());
    w.ok("setNodeProps", { nodeIds: [id], name });
    expect(renderComponent(done(exportJsx(w.doc, id)).code).name).toBe(component);
  });

  test("hidden nodes are left out and listed, the node asked for included", () => {
    const { w, ids } = design(`<div><p>Shown</p><section><p>Inside</p></section></div>`);
    const [root] = ids;
    const [, section] = getChildren(w.doc, root) as [NodeId, NodeId];
    w.ok("setNodeProps", { nodeIds: [section, ...getChildren(w.doc, section)], hidden: true });
    const exported = done(exportJsx(w.doc, root));
    expect(body(exported)).toBe("<div>\n  <p>Shown</p>\n</div>");
    expect(exported.hidden).toEqual([section]);
    for (const write of [exportJsx, exportTailwind]) {
      const none = done(write(w.doc, section));
      expect(none.code).toBe("export function Section() {\n  return null;\n}\n");
      expect(none.hidden).toEqual([section]);
      expect(renderComponent(none.code).html).toBe("");
    }
  });

  test("lists the images under the names the code has for them", () => {
    const [first, second] = ASSETS;
    const { w, ids } = design(
      `<div style="background-image: url(${second}), linear-gradient(red, blue)">` +
        `<img src="${first}"><img src="${second}"></div>`,
    );
    const { code, assets } = done(exportJsx(w.doc, ids[0]));
    expect(assets).toEqual([
      { file: fileOf(second), src: second },
      { file: fileOf(first), src: first },
    ]);
    expect(code).toContain(`url(${fileOf(second)}),linear-gradient(red,blue)`);
    expect(code).toContain(`<img src="${fileOf(first)}" alt="" />`);
    expect(code).not.toContain("asset://");
    expect(done(exportTailwind(w.doc, ids[0])).code).toContain(
      `bg-[url(${fileOf(second)}),linear-gradient(red,blue)]`,
    );
  });

  test("two images whose hashes start alike have two names", () => {
    const [a, b] = ["1", "2"].map((end) => `asset://${"a".repeat(63)}${end}`) as [string, string];
    const { w, ids } = design(`<div><img src="${a}"><img src="${b}"></div>`);
    const { assets } = done(exportJsx(w.doc, ids[0]));
    expect(assets.map(({ src }) => src)).toEqual([a, b]);
    expect(new Set(assets.map(({ file }) => file)).size).toBe(2);
  });

  test("tokens: the rule of those used and those they point to, in the mode, or their values", () => {
    const { w, ids } = design(`<p>Text</p>`);
    const token = (name: string, value: string, mode?: string) =>
      w.ok("setToken", { name, type: "color", value, ...(mode === undefined ? {} : { mode }) });
    token("--ink", "#111111");
    token("--text", "var(--ink)");
    token("--unused", "red");
    w.ok("addMode", { name: "dark" });
    token("--ink", "#eeeeee", "dark");
    w.ok("setStyles", { nodeIds: [ids[0]], declarations: declared("color: var(--text)") });
    const [light, dark] = [undefined, "dark"].map((mode) =>
      done(exportJsx(w.doc, ids[0], mode === undefined ? {} : { mode })),
    ) as [Exported, Exported];
    expect(light.css).toBe(":root {\n  --ink: #111111;\n  --text: var(--ink);\n}\n");
    expect(dark.css).toBe(":root {\n  --ink: #eeeeee;\n  --text: var(--ink);\n}\n");
    expect(dark.code).toBe(light.code);
    expect(light.code).toContain(`color: "var(--text)"`);
    const resolved = done(exportTailwind(w.doc, ids[0], { tokens: "resolved", mode: "dark" }));
    expect(resolved).not.toHaveProperty("css");
    expect(resolved.code).toContain("text-[#eeeeee]");
  });

  test("says which text styles the node takes from around it, and not those it has", () => {
    const { w, ids } = design(
      `<div style="font-size: 20px; text-align: center"><p style="font-size: 12px">Text</p><button>Go</button></div>`,
      "color: red; font-size: 30px; white-space: nowrap",
    );
    const [text, button] = getChildren(w.doc, ids[0]) as [NodeId, NodeId];
    for (const write of [exportJsx, exportTailwind]) {
      expect(done(write(w.doc, text)).inherited).toEqual({
        color: "red",
        "text-align": "center",
        "white-space": "nowrap",
      });
      // Chrome gives a button its own text styles.
      expect(done(write(w.doc, button)).inherited).toEqual({ "white-space": "nowrap" });
    }
  });

  test("a heading around the node gives it its size and weight", () => {
    expect(inheritedBy(headed("; color: red"))).toEqual({
      color: "red",
      "font-size": "24px",
      "font-weight": "bold",
    });
    expect(inheritedBy(headed("; font-size: 18px; font-weight: 500"))).toEqual({
      "font-size": "18px",
      "font-weight": "500",
    });
  });

  test("a button around the node keeps out what it does not take itself, and gives its own", () => {
    const button = { "font-family": "Arial", "font-size": "13.3333px", "text-align": "center" };
    expect(inheritedBy(inButton(""))).toEqual({ ...button, "white-space": "nowrap" });
    expect(inheritedBy(inButton("; color: blue; font-size: 2em"))).toEqual({
      ...button,
      color: "blue",
      "font-size": "40px",
      "white-space": "nowrap",
    });
  });

  test.each([
    ["1.5em", "20px", "30px"],
    ["150%", "2rem", "48px"],
    ["larger", "20px", "24px"],
    ["1.5em", "large", "27px"],
    ["1.5em", "calc(1px + 1rem)", "25.5px"],
    ["calc(2px + 1em)", "20px", "22px"],
    ["calc((1em - 2px)*2/3 + 1px*pi)", "20px", "15.1416px"],
    ["clamp(0.9em, 30px, max(1.1em, 110%))", "20px", "22px"],
    ["min(1em, 1rem)", "20px", "16px"],
    ["12px", "20px", "12px"],
  ])("a font size of %s in %s is %s", (inner, outer, size) => {
    const html = `<div style="font-size: ${inner}"><p>x</p></div>`;
    expect(inheritedBy(html, `font-size: ${outer}`)).toEqual({ "font-size": size });
  });

  describe("tokens around the node", () => {
    const SIZE: [string, string, string] = ["dimension", "100%", "125%"];
    const LENGTH: [string, string, string] = ["dimension", "20px", "30px"];
    const COLOR: [string, string, string] = ["color", "#ff0000", "#00ff00"];

    test.each<[string, string, Record<string, [string, string, string]>, Styles]>([
      ["font-size: var(--a)", "", { "--a": SIZE }, { "font-size": "var(--a)" }],
      [
        "font-size: var(--a)",
        "font-size: 1.5em",
        { "--a": LENGTH },
        { "font-size": "calc(var(--a) * 1.5)" },
      ],
      [
        "font-size: var(--a)",
        "font-size: 1.5em",
        { "--a": SIZE },
        { "font-size": "calc(var(--a) * 1.5)" },
      ],
      [
        "color: var(--a)",
        "color: color-mix(in srgb, currentcolor, var(--b))",
        { "--a": COLOR, "--b": COLOR },
        { color: "color-mix(in srgb,var(--a),var(--b))" },
      ],
      [
        "font-size: var(--a); letter-spacing: 0.1em",
        "font-size: 10px",
        { "--a": LENGTH },
        { "font-size": "10px", "letter-spacing": "calc(var(--a) * 0.1)" },
      ],
    ])("%s > %s keeps them: only `css` changes with the mode", (outer, inner, tokens, expected) => {
      const [light, dark] = inModes(
        `<div style="${outer}"><div style="${inner}"><p>x</p></div></div>`,
        tokens,
      );
      expect(light?.inherited).toEqual(expected);
      expect(dark?.inherited).toEqual(expected);
      expect(light?.css).toContain("--a: ");
      expect(dark?.css).not.toBe(light?.css as string);
    });

    test("one that counts from a size around it is worked out in the mode", () => {
      const html = `<div style="font-size: 20px"><div style="font-size: var(--a)"><p>x</p></div></div>`;
      expect(inModes(html, { "--a": SIZE }).map(({ inherited }) => inherited)).toEqual([
        { "font-size": "20px" },
        { "font-size": "25px" },
      ]);
    });

    test("an `em` of a size in percent is worked out: elsewhere a percentage is of something else", () => {
      const html = `<div style="font-size: var(--a); letter-spacing: 0.1em"><div style="font-size: 10px"><p>x</p></div></div>`;
      expect(inModes(html, { "--a": SIZE }).map(({ inherited }) => inherited)).toEqual([
        { "font-size": "10px", "letter-spacing": "1.6px" },
        { "font-size": "10px", "letter-spacing": "2px" },
      ]);
    });
  });

  test("sizes and colors that count from one another stay short, however deep", () => {
    const { w, ids } = design("<div></div>");
    w.ok("setToken", { name: "--a", type: "dimension", value: "20px" });
    w.ok("setToken", { name: "--b", type: "color", value: "red" });
    for (const [first, each] of [
      ["font-size: 20px", "font-size: clamp(0.9em, 1em, 1.1em)"],
      ["font-size: var(--a)", "font-size: clamp(0.9em, 1em, 1.1em)"],
      ["font-size: var(--a)", "font-size: 1.01em"],
      ["color: red", "color: color-mix(in srgb, currentcolor, currentcolor)"],
      ["color: var(--b)", "color: color-mix(in srgb, currentcolor, currentcolor)"],
      ["color: var(--b)", "color: color-mix(in srgb, currentcolor, blue 1%)"],
    ] as const) {
      const [id] = w.ok<{ nodeIds: NodeId[] }>("insertHtml", {
        parent: ids[0],
        html: nested(60, first, each),
      }).output.nodeIds as [NodeId];
      let text = id;
      while (w.doc.nodes[text]?.type !== "Text") text = getChildren(w.doc, text)[0] as NodeId;
      const { inherited } = done(exportJsx(w.doc, text));
      expect(JSON.stringify(inherited).length, `${first} > ${each}`).toBeLessThan(500);
    }
  });

  test("a long number is read in a time that follows its length", () => {
    expect(growthRatio(readDigits, 5_000, 40_000)).toBeLessThan(24);
  }, 60_000);

  test("a length in `em` is that of the node that sets it", () => {
    expect(
      inheritedBy(
        `<div style="font-size: 10px"><p>x</p></div>`,
        "font-size: 20px; letter-spacing: 0.1em; line-height: 150%",
      ),
    ).toEqual({ "font-size": "10px", "letter-spacing": "2px", "line-height": "30px" });
    expect(inheritedBy("<p>x</p>", "font-size: 20px; letter-spacing: 0.1em")).toEqual({
      "font-size": "20px",
      "letter-spacing": "0.1em",
    });
  });

  test("a size the node sets from the one around it needs it all the same", () => {
    expect(inheritedBy(`<p style="font-size: 2em">x</p>`, "font-size: 20px")).toEqual({
      "font-size": "20px",
    });
  });

  test("a style the node sets from the one around it needs it all the same", () => {
    const around = "font-size: 24px; color: red; font-weight: 600";
    const taken = { color: "red", "font-size": "24px", "font-weight": "600" };
    const own = "font-size: 0.5em; color: currentColor; font-weight: bolder";
    expect(inheritedBy(`<p style="${own}">x</p>`, around)).toEqual(taken);
    expect(inheritedBy(`<button style="${own}">x</button>`, around)).toEqual(taken);
    // And what is between them, worked out.
    expect(inheritedBy(`<div style="${own}"><p>x</p></div>`, around)).toEqual({
      color: "red",
      "font-size": "12px",
      "font-weight": "900",
    });
    expect(
      inheritedBy(`<div style="font-weight: lighter"><p>x</p></div>`, "font-weight: 600"),
    ).toEqual({ "font-weight": "400" });
  });

  test("a line drawn by what is around the node is told, where it reaches it", () => {
    const line = "text-decoration: underline";
    const underline = { "text-decoration-line": "underline" };
    expect(inheritedBy("<div><p>x</p></div>", line)).toEqual(underline);
    // It is of the color of the node that draws it.
    expect(inheritedBy(`<div style="color: blue"><p>x</p></div>`, `${line}; color: red`)).toEqual({
      ...underline,
      color: "blue",
      "text-decoration-color": "red",
    });
    expect(
      inheritedBy(`<div style="text-decoration: line-through 2px"><p>x</p></div>`, line),
    ).toEqual({
      "text-decoration-line": "underline line-through",
      "text-decoration-thickness": "2px",
    });
    for (const styles of ["position: absolute", "display: inline-block", "display: inline-flex"]) {
      expect(inheritedBy(`<p style="${styles}">x</p>`, `${line}; display: block`)).toBeUndefined();
      expect(
        inheritedBy(`<div style="${styles}"><p>x</p></div>`, `${line}; display: block`),
      ).toBeUndefined();
    }
    // Drawn by the box, it needs the box's color and size, whatever the text's own.
    const own = `<p style="color: blue; font-size: 12px">x</p>`;
    expect(inheritedBy(own, `${line}; color: red; font-size: 40px`)).toEqual({
      ...underline,
      color: "red",
      "font-size": "40px",
    });
    // An item of a flex or grid container is a block.
    const item = `<p style="display: inline-block">x</p>`;
    expect(inheritedBy(item, `${line}; display: flex`)).toEqual(underline);
  });

  test("two icons that share an ID each keep to their own; the others keep their IDs", () => {
    const { w, ids } = design(
      `<div>${gradient("red", "a")}${gradient("blue", "a")}${gradient("green", "b")}` +
        `<svg viewBox="0 0 8 8"><use href="#b"/></svg></div>`,
    );
    const [one, two, , four] = getChildren(w.doc, ids[0]) as [NodeId, NodeId, NodeId, NodeId];
    const { code } = done(exportJsx(w.doc, ids[0]));
    for (const id of [one, two]) {
      expect(code).toContain(`<linearGradient id="od-${id}-a">`);
      expect(code).toContain(`fill="url(#od-${id}-a)"`);
    }
    expect(code).toContain(`<linearGradient id="b">`);
    expect(code).toContain(`fill="url(#b)"`);
    // It draws nothing on the canvas: it must not take another icon's.
    expect(code).toContain(`<use href="#od-${four}-b" />`);
  });

  test("refuses an unknown node, a page and an unknown mode, as the HTML export", () => {
    const { w, board } = design("<p>x</p>");
    const [page] = getPages(w.doc) as [string];
    for (const write of [exportJsx, exportTailwind]) {
      for (const [id, options] of [
        ["zz", {}],
        [page, {}],
        ["__proto__", {}],
        [board, { mode: "dim" }],
      ] as const) {
        const refused = exportHtml(w.doc, id, options);
        expect(refused.ok).toBe(false);
        expect(write(w.doc, id, options)).toEqual(refused as ExportCodeResult);
      }
    }
  });

  test("a background with an image is written as short as `export_html` writes it", () => {
    const w = workspace();
    const src = `asset://${"9f".repeat(32)}`;
    const { nodeIds } = w.ok<{ nodeIds: string[] }>("insertHtml", {
      parent: w.page(),
      html: `<div style="background: url(${src}) center / cover no-repeat, #f5f5f5"></div>`,
    }).output;
    const { code, assets } = done(exportJsx(w.doc, nodeIds[0] as string));
    expect(assets).toEqual([{ file: "image-9f9f9f9f9f9f", src }]);
    expect(code).toContain(
      `background: "url(image-9f9f9f9f9f9f) center / cover no-repeat, #f5f5f5"`,
    );
  });

  test("a deep tree does not overflow the stack", () => {
    const doc = createDocument();
    doc.pages.p = { name: "Page", sortKey: "a0" };
    const frame = { type: "Frame", tag: "div", styles: {}, hidden: false, locked: false } as const;
    const DEPTH = 20_000;
    for (let i = 0; i < DEPTH; i++) {
      doc.nodes[`${i}-n`] = { ...frame, styles: {} };
      doc.relations[`${i}-n`] = { parent: i === 0 ? "p" : `${i - 1}-n`, sortKey: "a0" };
    }
    for (const write of [exportJsx, exportTailwind]) {
      expect(done(write(doc, "0-n")).code.match(/<div/g)).toHaveLength(DEPTH);
    }
  });
});

/** HTML of the export without what is the design's own: hidden nodes, `data-od-*` attributes. */
function shownHtml(html: string): string {
  return rewriteHtml(html, (element) => {
    if (element.attrs.some(({ name }) => name === "data-od-hidden")) return false;
    element.attrs = element.attrs.filter(({ name }) => !name.startsWith("data-od-"));
    return undefined;
  });
}

const DOCUMENTS = 150;

test(`${DOCUMENTS} random documents: the JSX renders the DOM of the HTML, and a copy gives the same text`, () => {
  let artboards = 0;
  let scoped = 0;
  for (let seed = 1; seed <= DOCUMENTS; seed++) {
    const rng = seededRandom(seed);
    const doc = createDocument();
    const context = { ids: createIdGenerator("x") };
    for (let step = 0; step < 80; step++) {
      const name = pickCommand(rng);
      executeCommand(doc, name, generate(name, doc, rng), context);
    }
    // As a file read back: the same document, its keys in another order.
    const copy = cloneDocument(doc);
    for (const id of getPages(doc).flatMap((page) => getChildren(doc, page))) {
      artboards++;
      const where = `seed ${seed}, ${id}`;
      const jsx = done(exportJsx(doc, id));
      expect(exportJsx(copy, id), where).toEqual(jsx);
      expect(exportJsx(doc, id), where).toEqual(jsx);
      const tailwind = exportTailwind(doc, id);
      expect(exportTailwind(copy, id), where).toEqual(tailwind);
      expect(done(tailwind).code.includes("data-od-"), where).toBe(false);

      const html = exportHtml(doc, id);
      if (!html.ok) throw new Error(html.message);
      const expected = jsx.assets.reduce(
        (all, { src, file }) => all.replaceAll(src, file),
        doc.nodes[id]?.hidden === true ? "" : shownHtml(html.html),
      );
      const { html: rendered } = renderComponent(jsx.code);
      // Icons that share an ID are given their own.
      if (rendered.includes("od-")) scoped++;
      expect(
        rewriteHtml(rendered.replaceAll(/od-\w+-\w+-/g, ""), () => undefined),
        where,
      ).toBe(expected);
    }
  }
  expect(artboards).toBeGreaterThan(DOCUMENTS * 2);
  expect(scoped).toBeGreaterThan(0);
}, 60_000);

/** The Tailwind form of each accepted example of `CSS_EXAMPLES`, in order. */
const FORMS: Readonly<Record<string, readonly string[]>> = {
  display: [
    "flex",
    "block",
    "hidden",
    "grid",
    "inline",
    "inline-block",
    "inline-flex",
    "inline-grid",
    "[display:-webkit-box]",
  ],
  "flex-direction": ["flex-col"],
  "flex-wrap": ["flex-wrap-reverse"],
  "flex-grow": ["grow", "grow-[0.5]"],
  "flex-shrink": ["shrink-0"],
  "flex-basis": [
    "basis-auto",
    "basis-30",
    "basis-[0%]",
    "basis-[content]",
    "basis-[calc(10px_+_1px)]",
  ],
  "justify-content": ["justify-between"],
  "align-items": ["items-center"],
  "align-self": ["self-end"],
  "row-gap": ["gap-y-2", "gap-y-[normal]", "gap-y-4"],
  "column-gap": ["gap-x-[10%]"],
  position: ["static", "relative", "absolute"],
  top: ["-top-1", "top-auto"],
  right: ["right-1/2", "right-[min(1px,2px)]"],
  bottom: ["bottom-0"],
  left: ["left-[1.5px]"],
  width: [
    "w-[390px]",
    "w-fit",
    "w-1/2",
    "w-auto",
    "w-[10em]",
    "w-[calc(100%_-_4px)]",
    "w-[calc(100%_-_2*1rem)]",
  ],
  height: ["h-full"],
  "min-width": ["min-w-0"],
  "min-height": ["min-h-11"],
  "max-width": ["max-w-none", "max-w-[1200px]"],
  "max-height": ["max-h-none"],
  "padding-top": ["pt-2"],
  "padding-right": ["pr-[10%]"],
  "padding-bottom": ["pb-0"],
  "padding-left": ["pl-0", "pl-[clamp(1px,2px,3px)]"],
  "margin-top": ["-mt-1", "mt-auto", "mt-[1em]"],
  "margin-right": ["mr-auto"],
  "margin-bottom": ["mb-6"],
  "margin-left": ["ml-auto"],
  "overflow-x": ["overflow-x-hidden"],
  "overflow-y": ["overflow-y-auto"],
  "background-color": [
    "bg-transparent",
    "bg-[#abcdef]",
    "bg-[rgba(0,0,0,.5)]",
    "bg-[hsl(0_0%_0%)]",
  ],
  color: [
    "text-[color:red]",
    "text-white",
    "text-current",
    "text-[rgb(0_0_0/50%)]",
    "text-[hsl(210deg_40%_50%)]",
    "text-[oklch(70%_0.1_200)]",
    "text-[oklab(0.5_0.1_0.1)]",
    "text-[color-mix(in_oklab,red_20%,transparent)]",
    "text-[color-mix(in_srgb,30%_red,blue_30%)]",
    "text-[color-mix(in_oklch_longer_hue,red,blue)]",
    "text-[color-mix(in_hsl,currentcolor,color-mix(in_srgb-linear,#fff,#000))]",
  ],
  opacity: ["opacity-50", "opacity-50"],
  "border-top-width": ["border-t", "border-t-[length:thin]"],
  "border-right-width": ["border-r-[length:medium]", "border-r-[0.1em]"],
  "border-bottom-width": ["border-b-0"],
  "border-left-width": ["border-l-[length:thick]"],
  "border-top-style": ["[border-top-style:solid]"],
  "border-right-style": ["[border-right-style:dashed]"],
  "border-bottom-style": ["[border-bottom-style:none]"],
  "border-left-style": ["[border-left-style:dotted]"],
  "border-top-color": ["border-t-black", "border-t-[hsla(0,0%,0%,.5)]"],
  "border-right-color": ["border-r-[rgb(1,2,3)]"],
  "border-bottom-color": ["border-b-transparent"],
  "border-left-color": ["border-l-[#ffffff80]"],
  "border-top-left-radius": ["rounded-tl-lg", "[border-top-left-radius:8px_4px]", "rounded-tl-lg"],
  "border-top-right-radius": ["rounded-tr-[50%]"],
  "border-bottom-right-radius": ["rounded-br-none"],
  "border-bottom-left-radius": ["rounded-bl-xl"],
  "box-shadow": [
    "shadow-none",
    "shadow-[0_1px_2px_0_rgba(0,0,0,.5),inset_0_0_0_1px_#000]",
    "shadow-[1px_1px_red_inset]",
    "shadow-[0_0_1em_hsl(0_0%_0%)]",
  ],
  "font-family": [
    "font-[family-name:Inter,'Helvetica_Neue',sans-serif]",
    "font-[family-name:Helvetica_Neue]",
  ],
  "font-size": ["text-[16px]", "text-[length:larger]", "text-[1.2rem]"],
  "font-weight": ["font-bold", "font-semibold"],
  "font-style": [
    "italic",
    "[font-style:oblique_10deg]",
    "[font-style:oblique_-90deg]",
    "[font-style:oblique_0.25turn]",
    "[font-style:oblique_2rad]",
  ],
  "line-height": ["leading-[normal]", "leading-normal", "leading-6", "leading-[1.5em]"],
  "letter-spacing": ["tracking-[normal]", "tracking-[-0.5px]", "tracking-widest"],
  "text-align": ["text-center"],
  "object-fit": ["object-cover", "object-scale-down"],
  "object-position": [
    "object-[right_bottom]",
    "object-[left_10px_top_20%]",
    "object-[-10px_0]",
    "object-[calc(50%_-_4px)_0]",
  ],
  "box-sizing": ["box-border", "box-content"],
  "aspect-ratio": ["aspect-[16/9]", "aspect-square", "aspect-[auto_4/3]"],
  "z-index": ["z-10", "-z-1", "z-auto"],
  visibility: ["invisible", "visible"],
  order: ["order-2", "-order-1"],
  "align-content": ["content-between", "content-center"],
  "grid-template-columns": [
    "grid-cols-3",
    "grid-cols-[200px_1fr]",
    "grid-cols-[repeat(auto-fill,minmax(120px,1fr))]",
    "grid-cols-none",
  ],
  "grid-template-rows": ["grid-rows-[auto_1fr_auto]"],
  "grid-auto-flow": ["grid-flow-row-dense", "grid-flow-col"],
  "grid-auto-columns": ["auto-cols-[minmax(100px,auto)]"],
  "grid-auto-rows": ["auto-rows-min", "auto-rows-[48px]"],
  "grid-column-start": ["col-start-2", "col-start-[span_2]", "-col-start-1", "col-start-auto"],
  "grid-column-end": ["col-end-[span_3]"],
  "grid-row-start": ["row-start-1"],
  "grid-row-end": ["-row-end-1"],
  "justify-items": ["justify-items-center", "justify-items-start"],
  "justify-self": ["justify-self-end", "justify-self-stretch"],
  "white-space": [
    "whitespace-nowrap",
    "whitespace-normal",
    "whitespace-pre",
    "whitespace-pre-wrap",
  ],
  "text-decoration-line": [
    "underline",
    "[text-decoration-line:underline_line-through]",
    "no-underline",
  ],
  "text-decoration-color": ["decoration-[#3366ff]"],
  "text-decoration-style": ["decoration-wavy"],
  "text-decoration-thickness": ["decoration-2", "decoration-from-font"],
  "text-transform": ["uppercase", "normal-case"],
  "text-overflow": ["text-ellipsis"],
  "overflow-wrap": ["wrap-anywhere"],
  "word-break": ["break-all"],
  "font-variant-numeric": ["tabular-nums", "tabular-nums slashed-zero"],
  "text-shadow": ["text-shadow-[0_1px_2px_rgba(0,0,0,.4)]", "text-shadow-none"],
  "vertical-align": ["align-middle", "align-[-2px]"],
  "background-image": [
    "bg-[linear-gradient(to_right,#fff,red_50%)]",
    "bg-[radial-gradient(circle_at_center,red,blue)]",
    "bg-[conic-gradient(from_90deg,red,blue)]",
    "bg-[linear-gradient(in_oklch_longer_hue_0.25turn,red_10%_30%,40%,#00f8)]",
    "bg-[radial-gradient(40px_30%_at_right_10px_top_20%_in_oklab,red,blue_calc(50%_+_2px))]",
    "bg-[radial-gradient(farthest-side_circle,red,blue)]",
    "bg-[conic-gradient(from_45deg_at_20%_30%,red_0deg_90deg,blue_0.5turn)]",
    "bg-[url(asset://9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08)]",
    "bg-[url(asset://9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08),linear-gradient(red,blue)]",
    "bg-none",
  ],
  "background-position": [
    "bg-center",
    "bg-[position:right_10px_top_20%]",
    "bg-[position:0_0,center]",
  ],
  "background-size": ["bg-cover", "bg-[size:50%_auto]"],
  "background-repeat": ["bg-no-repeat", "bg-repeat-x"],
  "background-origin": ["bg-origin-content"],
  "background-clip": ["bg-clip-padding", "bg-clip-text"],
  transform: [
    "transform-[rotate(45deg)]",
    "transform-[translatex(-50%)_scale(1.1)]",
    "transform-[translate(10px,20px)_skew(10deg)]",
    "transform-[rotate(0.25turn)]",
    "transform-none",
  ],
  "transform-origin": ["origin-[top_left]", "origin-[50%_50%]", "origin-[left_top_2px]"],
  filter: [
    "filter-[blur(4px)]",
    "filter-[grayscale(100%)_brightness(1.2)]",
    "filter-[drop-shadow(0_2px_4px_rgba(0,0,0,.3))]",
    "filter-[hue-rotate(-90deg)]",
  ],
  "backdrop-filter": ["backdrop-filter-[blur(12px)_saturate(180%)]"],
  "mix-blend-mode": ["mix-blend-multiply", "mix-blend-screen"],
  "outline-width": ["outline-2", "outline-[length:thin]"],
  "outline-style": ["outline-solid", "[outline-style:auto]"],
  "outline-color": ["outline-[#3366ff]"],
  "outline-offset": ["outline-offset-2", "-outline-offset-1"],
  "text-wrap-style": [
    "[text-wrap-style:balance]",
    "[text-wrap-style:pretty]",
    "[text-wrap-style:auto]",
  ],
  "text-underline-offset": [
    "underline-offset-4",
    "underline-offset-[-0.1em]",
    "underline-offset-[10%]",
    "underline-offset-auto",
  ],
  "text-indent": ["indent-[2em]", "indent-[-10%]", "indent-[calc(1px_+_5%)]"],
  "word-spacing": ["[word-spacing:2px]", "[word-spacing:-0.1em]", "[word-spacing:normal]"],
  "-webkit-line-clamp": ["[-webkit-line-clamp:3]", "[-webkit-line-clamp:none]"],
  "-webkit-box-orient": ["[-webkit-box-orient:vertical]"],
  "-webkit-text-stroke-width": [
    "[-webkit-text-stroke-width:2px]",
    "[-webkit-text-stroke-width:thin]",
    "[-webkit-text-stroke-width:0.05em]",
  ],
  "-webkit-text-stroke-color": [
    "[-webkit-text-stroke-color:#3366ff]",
    "[-webkit-text-stroke-color:currentcolor]",
  ],
  "clip-path": [
    "[clip-path:circle(50%)]",
    "[clip-path:circle(40px_at_10px_top)]",
    "[clip-path:circle(closest-side_at_center)_border-box]",
    "[clip-path:ellipse(50%_25%_at_50%_100%)]",
    "[clip-path:inset(10px_20%_round_4px_8px/2px)]",
    "[clip-path:polygon(50%_0%,100%_100%,0%_100%)]",
    "[clip-path:polygon(evenodd,0_0,100%_0,50%_50%)]",
    "[clip-path:none]",
  ],
  translate: [
    "-translate-x-1/2 translate-y-2.5",
    "translate-x-[calc(10px_+_5%)]",
    "translate-none",
  ],
  rotate: ["rotate-45", "rotate-[-0.25turn]", "rotate-none"],
  scale: ["scale-110", "scale-x-110 scale-y-[-1]", "scale-none"],
};

describe("the Tailwind form of each property", () => {
  test("is there for every one", () => {
    expect(Object.keys(FORMS)).toEqual([...MVP_PROPERTIES]);
  });

  test.each([...MVP_PROPERTIES])("%s", async (property) => {
    const examples = CSS_EXAMPLES[property]?.accepted ?? [];
    const written = examples.map(([, value]) => plainClasses({ [property]: value }));
    expect(written.map(({ classes }) => classes.join(" "))).toEqual([...(FORMS[property] ?? [])]);
    expect(written.map(({ rest }) => rest)).toEqual(examples.map(() => ({})));
    await expectCompiled(written.flatMap(({ classes }) => classes));
  });

  test("is one Tailwind knows for any value the document accepts", async () => {
    const all = MVP_PROPERTIES.flatMap((property) =>
      acceptedValues(property).map((value) => [property, value] as const),
    );
    expect(all.length).toBeGreaterThan(1_000);
    const written = all.map(([property, value]) => plainClasses({ [property]: value }));
    expect(written.map(({ rest }) => rest)).toEqual(all.map(() => ({})));
    await expectCompiled(written.flatMap(({ classes }) => classes));
  });

  test("each token form too", async () => {
    await expectCompiled(
      TOKEN_EXAMPLES.accepted.flatMap(({ declaration, styles }) => {
        const { classes, rest } = plainClasses({ ...styles });
        expect(rest, declaration).toEqual({});
        return classes;
      }),
    );
  });
});

/** Checks that Tailwind makes a rule for each class: it says nothing of one it does not know. */
async function expectCompiled(classes: readonly string[]): Promise<void> {
  const css = await compileTailwind(classes, { preflight: false });
  const unknown = classes.filter(
    (name) => !css.includes(`.${name.replaceAll(/[^\w-]/g, String.raw`\$&`)} {`),
  );
  expect(unknown).toEqual([]);
}

/** `property`, its `*` each side in turn, with these values. */
const sides = (property: string, ...values: string[]) =>
  Object.fromEntries(
    ["top", "right", "bottom", "left"].map((side, i) => [
      property.replaceAll("*", side),
      values[i] as string,
    ]),
  );

test("a long number is written in classes in linear time", () => {
  expect(growthRatio(longNumbers, 2000, 16_000)).toBeLessThan(24);
}, 60_000);

describe("tailwindClasses: several properties in one class", () => {
  const border = (width: string, style: string, color: string) => ({
    ...sides("border-*-width", ...Array<string>(4).fill(width)),
    ...sides("border-*-style", ...Array<string>(4).fill(style)),
    ...sides("border-*-color", ...Array<string>(4).fill(color)),
  });

  test.each<[string, Styles]>([
    ["p-4", sides("padding-*", "16px", "16px", "16px", "16px")],
    ["px-4 py-2", sides("padding-*", "8px", "1rem", "8px", "1rem")],
    ["mx-auto mt-1 mb-2", sides("margin-*", "4px", "auto", "8px", "auto")],
    ["-inset-1", sides("*", "-4px", "-4px", "-4px", "-4px")],
    ["size-10", { width: "40px", height: "40px" }],
    ["gap-2", { "row-gap": "8px", "column-gap": "8px" }],
    ["flex-1", { "flex-grow": "1", "flex-shrink": "1", "flex-basis": "0%" }],
    ["flex-none", { "flex-grow": "0", "flex-shrink": "0", "flex-basis": "auto" }],
    ["overflow-hidden", { "overflow-x": "hidden", "overflow-y": "hidden" }],
    ["border border-[#eee]", border("1px", "solid", "#eee")],
    ["border-2 border-dashed border-black", border("2px", "dashed", "#000")],
    ["border-b", { "border-bottom-width": "1px", "border-bottom-style": "solid" }],
    [
      "border-b [border-bottom-style:dotted]",
      { "border-bottom-width": "1px", "border-bottom-style": "dotted" },
    ],
    [
      "outline-2 outline-offset-2",
      {
        "outline-width": "2px",
        "outline-style": "solid",
        "outline-offset": "2px",
      },
    ],
    ["col-span-2", { "grid-column-start": "span 2", "grid-column-end": "auto" }],
    ["col-span-full", { "grid-column-start": "1", "grid-column-end": "-1" }],
    ["text-sm leading-5", { "font-size": "14px", "line-height": "20px" }],
    ["rounded-t-lg", { "border-top-left-radius": "8px", "border-top-right-radius": "8px" }],
    [
      "line-clamp-2",
      {
        display: "-webkit-box",
        "-webkit-box-orient": "vertical",
        "-webkit-line-clamp": "2",
        "overflow-x": "hidden",
        "overflow-y": "hidden",
      },
    ],
  ])("%s", async (classes, styles) => {
    const written = plainClasses(styles);
    expect(written).toEqual({ classes: classes.split(" "), rest: {} });
    await expectCompiled(written.classes);
  });

  test("a utility that reads a theme variable the document has a token for is not used", () => {
    const styles = { "padding-top": "16px", color: "#fff", "font-weight": "600", width: "100%" };
    const taken = new Set(["--spacing", "--color-white", "--font-weight-semibold"]);
    expect(tailwindClasses(styles, (name) => taken.has(name)).classes.toSorted()).toEqual([
      "font-[weight:600]",
      "pt-[16px]",
      "text-[#fff]",
      "w-full",
    ]);
  });
});

test("a token named as Tailwind's own variables has another name in Tailwind's code", () => {
  const { w, ids } = design(`<p>Text</p>`);
  const token = (name: string, value: string) =>
    w.ok("setToken", { name, type: "dimension", value });
  token("--tw-leading", "32px");
  token("--tw-gap", "var(--tw-leading)");
  token("--token-tw-gap", "1px");
  w.ok("setStyles", {
    nodeIds: [ids[0]],
    declarations: declared("line-height: var(--tw-gap); width: var(--token-tw-gap)"),
  });
  const { code, css, renamed } = done(exportTailwind(w.doc, ids[0]));
  expect(renamed).toEqual({
    "--tw-gap": "--token-tw-gap-",
    "--tw-leading": "--token-tw-leading",
  });
  expect(css).toBe(
    ":root {\n  --token-tw-gap: 1px;\n  --token-tw-gap-: var(--token-tw-leading);\n  --token-tw-leading: 32px;\n}\n",
  );
  expect(code).toContain("leading-[var(--token-tw-gap-)]");
  expect(code).not.toContain("--tw-");
  const jsx = done(exportJsx(w.doc, ids[0]));
  expect(jsx).not.toHaveProperty("renamed");
  expect(jsx.css).toContain("--tw-leading: 32px;");
  expect(done(exportTailwind(w.doc, ids[0], { tokens: "resolved" }))).not.toHaveProperty("renamed");
});

test("what no class can hold stays in `style` and is listed", () => {
  const { w, ids } = design(
    `<p style="font-family: &quot;Bob's Font&quot;, serif; color: red">Text</p>`,
  );
  const exported = done(exportTailwind(w.doc, ids[0]));
  const value = `"Bob's Font",serif`;
  expect(exported.unsupported).toEqual([{ nodeId: ids[0], property: "font-family", value }]);
  expect(exported.code).toContain(` style={{ fontFamily: ${JSON.stringify(value)} }}`);
  const { html } = renderComponent(exported.code);
  expect(classesOf(html)).toContain("text-[color:red]");
});

/** The HTML it renders, without styles and classes. */
const bare = (exported: ExportCodeResult) =>
  rewriteHtml(renderComponent(done(exported).code).html, (element) => {
    element.attrs = element.attrs.filter(({ name }) => name !== "style" && name !== "class");
  });

test("Tailwind's code has the elements of the JSX", () => {
  const { w, ids } = design(
    `<div><p>Pay <b>now</b></p>${SVG_ICONS.stroke}<img src="${ASSETS[0]}"></div>`,
  );
  expect(bare(exportTailwind(w.doc, ids[0]))).toBe(bare(exportJsx(w.doc, ids[0])));
});

test("both exports leave the document as it was", () => {
  const { w, board } = design(`<div style="padding: 4px">${SVG_ICONS.gradient}</div>`);
  const before: Document = cloneDocument(w.doc);
  exportJsx(w.doc, board);
  exportTailwind(w.doc, board, { tokens: "resolved" });
  expect(cloneDocument(w.doc)).toEqual(before);
});
