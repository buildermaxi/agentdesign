// The exported code (#6) in the real Chromium: what `exportJsx` renders and what Tailwind compiles from
// `exportTailwind` against the canvas's own page. Part of `bun run smoke:serve`.

import {
  createDocument,
  createIdGenerator,
  type Document,
  executeCommand,
  type ExportCodeResult,
  exportJsx,
  exportRenderPage,
  exportTailwind,
  MVP_PROPERTIES,
  type NodeId,
} from "@opendesign/core";
import {
  CSS_EXAMPLES,
  EXAMPLE_TOKENS,
  generate,
  pickCommand,
  seededRandom,
  SVG_ICONS,
  TOKEN_EXAMPLES,
} from "@opendesign/core/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import {
  acceptedValues,
  ANY_TOKENS,
  classesOf,
  compileTailwind,
  renderComponent,
  rewriteHtml,
} from "@opendesign/core/tests/code";

const SCREENS = join(import.meta.dir, "../../../core/tests/fixtures/screens");

/** Where the images of both pages are: the code names them by file, and the canvas is made to. */
const IMAGES = "http://images.test/";
/** 1 by 1, red. */
const RED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch({ chromiumSandbox: true });
  page = await browser.newPage({ viewport: { width: 1600, height: 1200 } });
  await page.route(`${IMAGES}**`, (route) =>
    route.fulfill({ contentType: "image/png", body: RED }),
  );
});
afterAll(() => browser.close());

type Measured = { tag: string; box: number[]; styles: string[] };

/** Each element of the slot in document order, its box and its supported properties. */
const MEASURE = `(properties) =>
  [...document.querySelectorAll("[data-slot] *")].map((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    return {
      tag: element.tagName.toLowerCase(),
      box: [x, y, width, height].map((each) => Math.round(each * 100) / 100),
      styles: properties.map((property) => computed.getPropertyValue(property)),
    };
  })`;

async function measure(html: string): Promise<Measured[]> {
  await page.setContent(`<!doctype html><head><base href="${IMAGES}"></head>${html}`);
  return page.evaluate<Measured[]>(`(${MEASURE})(${JSON.stringify(MVP_PROPERTIES)})`);
}

const SLOT = 'style="flex: none; position: relative"';

/** The canvas's page of an artboard, the hidden nodes taken out as they are out of the code. */
async function canvas(doc: Document, board: NodeId, mode?: string): Promise<Measured[]> {
  const exported = exportRenderPage(doc, board, mode === undefined ? {} : { mode });
  if (!exported.ok) throw new Error(exported.message);
  const body = /<body style="margin: 0">(.*)<\/body>/s.exec(exported.html)?.[1] as string;
  const shown = rewriteHtml(body, ({ attrs }) => {
    const style = attrs.find(({ name }) => name === "style")?.value ?? "";
    if (style.endsWith("display: none !important")) return false;
    return undefined;
  });
  const files = exportJsx(doc, board);
  if (!files.ok) throw new Error(files.message);
  const named = files.assets.reduce((all, { src, file }) => all.replaceAll(src, file), shown);
  return measure(`<body style="margin: 0">${named.replace(SLOT, `data-slot ${SLOT}`)}`);
}

/** The code on a page of its own: `head` has its stylesheets, and nothing else styles it. */
async function rendered(code: ExportCodeResult, head = ""): Promise<Measured[]> {
  if (!code.ok) throw new Error(code.message);
  const { html } = renderComponent(code.code);
  const root = 'style="display: flex; align-items: flex-start; padding: 80px; width: max-content"';
  return measure(
    `<style>${code.css ?? ""}</style>${head}` +
      `<body style="margin: 0"><div ${root}><div data-slot ${SLOT}>${html}</div></div>`,
  );
}

async function tailwind(
  code: ExportCodeResult,
  preflight: boolean,
  head = "",
): Promise<Measured[]> {
  if (!code.ok) throw new Error(code.message);
  const css = await compileTailwind(classesOf(renderComponent(code.code).html), { preflight });
  return rendered(code, `<style>${css}</style>${head}`);
}

const boxes = (elements: readonly Measured[]) => elements.map(({ tag, box }) => ({ tag, box }));

/** A document of one artboard that holds `html`. */
function boardOf(html: string, tokens?: Document["tokens"]): { doc: Document; board: NodeId } {
  const doc = createDocument();
  if (tokens !== undefined) doc.tokens = structuredClone(tokens);
  const context = { ids: createIdGenerator("c") };
  const run = (name: string, input: unknown) => {
    const outcome = executeCommand(doc, name, input, context);
    if (!outcome.ok) throw new Error(`${outcome.message} ${html}`);
    return outcome.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "Page" });
  const size = { width: 1240, height: 1100 };
  const { nodeId: board } = run("createArtboard", { pageId, name: "Board", ...size });
  run("insertHtml", { parent: board, html });
  return { doc, board: board as NodeId };
}

describe("the reference screens", () => {
  const screens = readdirSync(SCREENS).filter((file) => file.endsWith(".html"));

  test("there are five", () => expect(screens).toHaveLength(5));

  test.each(screens)("%s: the JSX and the Tailwind code give the canvas's boxes", async (file) => {
    const { doc, board } = boardOf(readFileSync(join(SCREENS, file), "utf8"));
    const expected = boxes(await canvas(doc, board));
    expect(expected.length).toBeGreaterThan(20);
    expect(boxes(await rendered(exportJsx(doc, board)))).toEqual(expected);
    const code = exportTailwind(doc, board);
    expect(code).not.toHaveProperty("unsupported");
    expect(boxes(await tailwind(code, true))).toEqual(expected);
    expect(boxes(await tailwind(code, false))).toEqual(expected);
  });
});

/**
 * Where a class computes otherwise and shows the same: no shadow beside Tailwind's empty ones, `1.1`
 * as `110%` on both axes, and the end of a grid area, which `flex-end` is too.
 */
const SHOWN_ALIKE: Readonly<Record<string, (computed: string) => string>> = {
  "box-shadow": (computed) =>
    computed.replaceAll(/(?:, )?rgba\(0, 0, 0, 0\) 0px 0px 0px 0px/g, "").replace(/^, /, "") ||
    "none",
  scale: (computed) => computed.replace(/^(\S+) \1$/, "$1"),
  // Past half of a side, a corner is as round as it gets.
  ...Object.fromEntries(
    MVP_PROPERTIES.filter((property) => property.endsWith("-radius")).map((property) => [
      property,
      (computed: string) => computed.replaceAll(/\b(?:9999px|[\d.]+e\+\d+px)/g, "full"),
    ]),
  ),
  "justify-self": (computed) => computed.replace(/^(?:flow|flex)-/, ""),
};

/**
 * What says nothing by itself: how a size is counted, and the size as counted. The box says both.
 */
const SEEN_IN_BOX: ReadonlySet<string> = new Set(["box-sizing", "width", "height"]);

/** How `actual` differs from `expected`, element by element: boxes and computed styles. */
function differences(expected: readonly Measured[], actual: readonly Measured[]): string[] {
  const read = ({ styles }: Measured) => {
    const all = new Map(styles.map((value, i) => [MVP_PROPERTIES[i] as string, value]));
    for (const side of ["top", "right", "bottom", "left"]) {
      // A line of no width is not drawn, whatever its style.
      if (all.get(`border-${side}-width`) === "0px") all.set(`border-${side}-style`, "none");
    }
    for (const line of ["grid-column", "grid-row"]) {
      // Of two spans, the second counts for nothing.
      if (all.get(`${line}-start`) === all.get(`${line}-end`)) all.set(`${line}-end`, "auto");
    }
    // It places what is in a line of text only.
    if (!(all.get("display") as string).startsWith("inline")) all.delete("vertical-align");
    return [...all].filter(([property]) => !SEEN_IN_BOX.has(property));
  };
  const found: string[] = [];
  if (expected.length !== actual.length) found.push(`${expected.length} → ${actual.length}`);
  for (const [i, wanted] of expected.entries()) {
    const got = actual[i];
    if (got === undefined) break;
    const where = `${i} <${wanted.tag}>`;
    if (got.tag !== wanted.tag) found.push(`${where} → <${got.tag}>`);
    if (!Bun.deepEquals(got.box, wanted.box)) found.push(`${where} [${wanted.box}] → [${got.box}]`);
    const styles = new Map(read(got));
    for (const [property, value] of read(wanted)) {
      const [before, after] = [value, styles.get(property) as string].map(
        // The canvas scopes the IDs of each icon, the code only those two icons share.
        (each) => (SHOWN_ALIKE[property]?.(each) ?? each).replace(/#od-\w+-\w+-/, "#"),
      );
      if (before !== after) found.push(`${where} ${property}: ${before} → ${after}`);
    }
  }
  return found;
}

/** Checks the three forms of the code of `board` against the canvas, styles included. */
async function expectSame(doc: Document, board: NodeId, mode?: string): Promise<void> {
  const expected = await canvas(doc, board, mode);
  const options = mode === undefined ? {} : { mode };
  for (const tokens of ["var", "resolved"] as const) {
    const jsx = exportJsx(doc, board, { ...options, tokens });
    // oxlint-disable-next-line no-await-in-loop -- one page
    expect(differences(expected, await rendered(jsx)), `jsx ${tokens}`).toEqual([]);
    const code = exportTailwind(doc, board, { ...options, tokens });
    for (const preflight of [true, false]) {
      const where = `tailwind ${tokens} preflight ${preflight} ${code.ok ? code.code : ""}`;
      // oxlint-disable-next-line no-await-in-loop -- one page
      expect(differences(expected, await tailwind(code, preflight)), where).toEqual([]);
    }
  }
}

const inline = (value: string) => value.replaceAll('"', "&quot;");

describe("each supported property computes in Tailwind as on the canvas", () => {
  test.each(Object.keys(CSS_EXAMPLES))("%s", async (property) => {
    const accepted = CSS_EXAMPLES[property]?.accepted ?? [];
    // In a box of its own, and beside the properties it depends on.
    const around = "width: 200px; height: 100px; font-size: 20px";
    const html = accepted.flatMap(([value]) => [
      `<div style="${around}"><div style="${property}: ${inline(value)}">Some text</div></div>`,
      `<div style="${around}; display: grid"><p style="border: 2px dashed red; outline: 1px solid red; text-decoration: underline; position: relative; ${property}: ${inline(value)}">Some text</p></div>`,
    ]);
    const { doc, board } = boardOf(html.join(""));
    await expectSame(doc, board);
  });
});

describe("each value a property accepts, in Tailwind as on the canvas", () => {
  test.each(Object.keys(CSS_EXAMPLES))("%s", async (property) => {
    const html = acceptedValues(property).map(
      (value) =>
        `<div style="width: 200px; height: 100px; font-size: 20px; color: red; font-weight: 600">` +
        `<div style="${property}: ${inline(value)}">Some text</div></div>`,
    );
    const { doc, board } = boardOf(html.join(""), ANY_TOKENS);
    await expectSame(doc, board);
  });
});

test("tokens named as Tailwind's own variables", async () => {
  const names = {
    dimension: ["leading", "tracking", "translate-x", "translate-y", "blur"],
    number: ["scale-x"],
    fontWeight: ["font-weight"],
    shadow: ["shadow", "ring-shadow"],
  };
  const values = { dimension: "32px", number: "2", fontWeight: "600", shadow: "0px 4px 8px red" };
  const { doc, board } = boardOf(
    `<div style="line-height: var(--tw-leading); letter-spacing: var(--tw-tracking); box-shadow: var(--tw-shadow); ` +
      `translate: var(--tw-translate-x) var(--tw-translate-y); font-weight: var(--tw-font-weight); ` +
      `scale: var(--tw-scale-x); filter: blur(var(--tw-blur)); border-width: 2px; border-style: dashed">x</div>`,
    {
      modes: ["default"],
      items: Object.fromEntries(
        Object.entries(names).flatMap(([type, all]) =>
          all.map((name) => [
            `--tw-${name}`,
            { type, values: { default: values[type as keyof typeof values] } },
          ]),
        ),
      ) as Document["tokens"]["items"],
    },
  );
  await expectSame(doc, board);
});

test("tokens, in each form and each mode", async () => {
  const html = TOKEN_EXAMPLES.accepted
    .map(({ declaration }) => `<div style="${inline(declaration)}">Some text</div>`)
    .join("");
  const { doc, board } = boardOf(html, EXAMPLE_TOKENS);
  for (const mode of EXAMPLE_TOKENS.modes) {
    // oxlint-disable-next-line no-await-in-loop -- one page
    await expectSame(doc, board, mode);
  }
});

const ASSET = `asset://${"0c".repeat(32)}`;
const svg = SVG_ICONS.stroke;

test("what Chrome gives each tag, where the design leaves it and Tailwind's reset does not", async () => {
  const { doc, board } = boardOf(
    `<h1>One</h1><h2>Two</h2><h3>Three</h3><h4>Four</h4><h5>Five</h5><h6>Six</h6><p>Text</p>` +
      `<section><h1>Inner</h1><h2 style="margin-top: 0">No top</h2></section>` +
      `<ul><li>One<ul><li>Two<ul><li>Three<ol><li>Four</li></ol></li></ul></li></ul></li></ul>` +
      `<ol style="width: 300px"><li>One</li><li style="display: flex">Two</li></ol>` +
      `<button>Plain</button><button style="border: 0">Flat</button>` +
      `<button style="background-color: red; border-radius: 4px">Red</button>` +
      `<button style="border-top-width: 5px">Top</button>` +
      `<button style="border-left-style: dashed; padding-left: 20px">Left</button>` +
      `<h2 style="letter-spacing: 3px; color: red; font-style: italic; font-variant-numeric: tabular-nums">` +
      `<button>Inside</button></h2>` +
      `<p style="text-decoration: underline wavy red 2px"><a>Link</a> and <a style="text-decoration-line: overline">two</a></p>` +
      `<div style="font-family: Arial; letter-spacing: 2px">${SVG_ICONS.text}</div>${SVG_ICONS.text}` +
      `<div>Icon ${svg} and <img src="${ASSET}" style="width: 40px; height: 20px; padding: 3px"></div>` +
      `<div style="display: flex; width: 300px">${svg}<img src="${ASSET}" style="width: 400px; height: 20px"></div>` +
      `<div style="width: 100px; padding: 10px; border: 3px solid red">Content box</div>` +
      `<div style="border-top-width: 3px">No style</div><div style="border-top-style: solid">No width</div>` +
      `<div style="border-style: dashed; border-left-width: 1px">All dashed</div>` +
      `<div style="border-width: 1px; border-top-style: solid; border-left-style: dotted">Two styles</div>` +
      `<div style="outline-style: dashed">Outline</div><div style="outline-width: 2px">None</div>` +
      `<div style="white-space: pre">a\tb</div><label>Label</label><span>Span</span>` +
      `<div style="font-size: 14px; line-height: 20px">Small <span style="font-size: 12px; font-weight: 700">x</span></div>` +
      `<div style="font-family: &quot;My_Font X&quot;, Arial">Name</div>`,
  );
  await expectSame(doc, board);
});

test("a token named as a variable of Tailwind's theme keeps the design's value", async () => {
  const { doc, board } = boardOf(
    `<div style="padding: 16px; color: white; border-radius: 8px; font-weight: 600; font-size: 14px; ` +
      `line-height: 1.5; letter-spacing: 0.05em; width: var(--spacing); background: var(--color-white); min-height: var(--text-sm)">x</div>`,
    {
      modes: ["default"],
      items: Object.fromEntries(
        [
          ["--spacing", "dimension", "100px"],
          ["--color-white", "color", "red"],
          ["--text-sm", "dimension", "30px"],
          ["--radius-lg", "dimension", "30px"],
          ["--leading-normal", "number", "4"],
          ["--tracking-wider", "dimension", "9px"],
          ["--font-weight-semibold", "fontWeight", "100"],
        ].map(([name, type, value]) => [name, { type, values: { default: value } }]),
      ) as Document["tokens"]["items"],
    },
  );
  await expectSame(doc, board);
});

/** What the text of an element takes from around it, and what its size comes to. */
const TEXT_PROPERTIES = MVP_PROPERTIES.filter((property) =>
  /^(?:color|font-|line-height|letter-|word-|text-(?!decoration|overflow)|white-|overflow-wrap|visibility|-webkit-text)/.test(
    property,
  ),
);
const TEXT_OF = `(properties) =>
  Object.fromEntries([...document.querySelectorAll("[data-od-id], [data-of] > *")].map((element) => {
    const computed = getComputedStyle(element);
    const id = element.dataset.odId ?? element.parentElement.dataset.of;
    return [id, properties.map((property) => property + ": " + computed.getPropertyValue(property)
      // As far as four decimals of a size, times two, say.
      .replace(/\\d+\\.\\d+(?=px)/g, (px) => Number(px).toFixed(2))
      // And a mix of colors as a color of 8 bits.
      .replace(/color\\(srgb ([\\d. ]+)\\)/, (_, parts) =>
        "rgb(" + parts.split(" ").map((part) => Math.round(part * 255)).join(", ") + ")"))];
  }))`;
type Texts = Record<string, string[]>;
async function texts(html: string): Promise<Texts> {
  await page.setContent(html);
  return page.evaluate<Texts>(`(${TEXT_OF})(${JSON.stringify(TEXT_PROPERTIES)})`);
}

/** Each shown node inside the artboard, exported alone in a box that has its `inherited`. */
async function expectSameInside(doc: Document, board: NodeId): Promise<number> {
  const exported = exportRenderPage(doc, board);
  if (!exported.ok) throw new Error(exported.message);
  const onCanvas = await texts(exported.html);
  const inner = Object.keys(onCanvas).filter((id) => {
    const type = doc.nodes[id]?.type;
    const { hidden } = exportJsx(doc, id) as { hidden?: NodeId[] };
    return id !== board && (type === "Frame" || type === "Text") && hidden?.includes(id) !== true;
  });
  const expected = Object.fromEntries(inner.map((id) => [id, onCanvas[id]]));
  for (const write of [exportJsx, exportTailwind]) {
    const classes: string[] = [];
    let css = "";
    const boxed = inner.map((id) => {
      const code = write(doc, id);
      if (!code.ok) throw new Error(code.message);
      const { html } = renderComponent(code.code);
      classes.push(...classesOf(html));
      css += code.css ?? "";
      const style = Object.entries(code.inherited ?? {}).map((each) => each.join(": "));
      return `<div data-of="${id}" style="${inline(style.join("; "))}">${html}</div>`;
    });
    if (write === exportTailwind) {
      // oxlint-disable-next-line no-await-in-loop -- one page
      css += await compileTailwind(classes, { preflight: true });
      // The page of a codebase without the reset's font and line, as the canvas.
      css += "html { font-family: initial; line-height: normal }";
    }
    // oxlint-disable-next-line no-await-in-loop -- one page
    expect(await texts(`<style>${css}</style>${boxed.join("")}`)).toEqual(expected as Texts);
  }
  return inner.length;
}

describe("a node exported from inside an artboard, in a box with its `inherited`", () => {
  test("has the text styles of the canvas: the reference screens", async () => {
    let nodes = 0;
    for (const file of readdirSync(SCREENS).filter((name) => name.endsWith(".html"))) {
      const { doc, board } = boardOf(readFileSync(join(SCREENS, file), "utf8"));
      // oxlint-disable-next-line no-await-in-loop -- one page
      nodes += await expectSameInside(doc, board);
    }
    expect(nodes).toBeGreaterThan(200);
  });

  test("has them: in headings, buttons and sizes in `em`", async () => {
    const text = `${svg}<span>Text</span><p style="font-size: 2em">Twice</p>`;
    const { doc, board } = boardOf(
      ["h1", "h2", "h3", "h4", "h5", "h6"]
        .map((tag) => `<${tag} style="display: flex">${text}</${tag}>`)
        .join("") +
        `<div style="font-size: 20px; color: red; font-weight: 700; letter-spacing: 0.1em; line-height: 150%; ` +
        `text-indent: 1em; text-transform: uppercase; text-shadow: 0 0 1px red; white-space: nowrap; word-spacing: 1em; ` +
        `text-underline-offset: 3px; font-style: italic; font-variant-numeric: tabular-nums; text-align: right; ` +
        `overflow-wrap: anywhere; word-break: break-all; text-wrap-style: balance; -webkit-text-stroke: 1px red">` +
        `<button style="display: flex">${text}</button><button style="display: flex; font-size: 1.5em; color: blue">${text}</button>` +
        `<h2 style="display: flex">${text}</h2><div style="font-size: 80%">${text}<div style="font-size: smaller">${text}</div></div>` +
        `<div style="font-size: calc(2px + 1em)">${text}</div>` +
        `<div style="font-size: clamp(0.9em, (1rem + 20%) * 2 / 3, max(1.1em, 10px))">${text}</div>` +
        `<div style="color: color-mix(in srgb, currentcolor, blue)">${text}` +
        `<div style="color: color-mix(in srgb, currentcolor 20%, currentcolor)">${text}</div></div>` +
        `<div style="font-weight: bolder; color: currentColor">${text}</div><div style="font-weight: lighter">${text}</div>` +
        `<p style="font-size: 0.5em; color: currentColor; font-weight: lighter">Own</p>` +
        `<button style="font-size: 0.5em; color: currentColor; font-weight: bolder">Own</button></div>`,
    );
    expect(await expectSameInside(doc, board)).toBeGreaterThan(20);
  });

  test("has the line drawn by what is around it, where it reaches it", async () => {
    const outer = ["display: block", "display: flex", "display: grid"];
    const own = [
      "",
      "display: flex",
      "display: inline-block",
      "display: inline-flex",
      "position: absolute",
    ];
    for (const styles of outer.flatMap((a) => own.map((b) => [a, b] as const))) {
      for (const tag of ["div", "button"]) {
        const { doc, board } = boardOf(
          `<div style="font-family: Arial; color: red; text-decoration: underline; width: 200px; height: 60px; ${styles[0]}">` +
            `<${tag} style="${styles[1]}"><p style="margin: 0; color: blue; font-size: 30px">Text</p></${tag}></div>`,
        );
        const id = Object.keys(doc.nodes).find(
          (each) => doc.nodes[each]?.type === "Text",
        ) as NodeId;
        const shot = async (html: string, selector: string) => {
          await page.setContent(html);
          return (await page.locator(selector).screenshot()).toString("base64");
        };
        const exported = exportRenderPage(doc, board);
        const code = exportJsx(doc, id);
        if (!exported.ok || !code.ok) throw new Error("Not exported");
        const style = Object.entries(code.inherited ?? {}).map((each) => each.join(": "));
        // On white, in a box of one size: only the letters and the line are compared.
        const plain = `<style>p { width: 100px; height: 40px; background: white }</style>`;
        const box = `<div style="${inline(style.join("; "))}">${renderComponent(code.code).html}</div>`;
        // oxlint-disable-next-line no-await-in-loop -- one page
        const wanted = await shot(plain + exported.html, `[data-od-id="${id}"]`);
        // oxlint-disable-next-line no-await-in-loop -- one page
        expect((await shot(plain + box, "p")) === wanted, `${tag} ${styles.join(" > ")}`).toBe(
          true,
        );
      }
    }
  });
});

const DOCUMENTS = 40;
test(`${DOCUMENTS} random documents: every artboard's code gives the canvas's boxes`, async () => {
  let elements = 0;
  // An artboard may be a `span`: the line it is in is the page's, not the code's.
  const line = "<style>[data-slot] { font-family: initial; line-height: normal }</style>";
  for (let seed = 1; seed <= DOCUMENTS; seed++) {
    const rng = seededRandom(seed);
    const doc = createDocument();
    const context = { ids: createIdGenerator("s") };
    for (let step = 0; step < 80; step++) {
      const name = pickCommand(rng);
      executeCommand(doc, name, generate(name, doc, rng), context);
    }
    for (const [id, { parent }] of Object.entries(doc.relations)) {
      if (!Object.hasOwn(doc.pages, parent)) continue;
      // oxlint-disable-next-line no-await-in-loop -- one page
      const expected = await canvas(doc, id);
      elements += expected.length;
      const [jsx, code] = [exportJsx(doc, id), exportTailwind(doc, id)];
      // oxlint-disable-next-line no-await-in-loop -- one page
      await expectSameInside(doc, id);
      // oxlint-disable-next-line no-await-in-loop -- one page
      expect(differences(expected, await rendered(jsx)), `seed ${seed}`).toEqual([]);
      const where = `seed ${seed} ${code.ok ? code.code : ""}`;
      // oxlint-disable-next-line no-await-in-loop -- one page
      expect(differences(expected, await tailwind(code, true, line)), where).toEqual([]);
    }
  }
  expect(elements).toBeGreaterThan(DOCUMENTS * 5);
}, 300_000);
