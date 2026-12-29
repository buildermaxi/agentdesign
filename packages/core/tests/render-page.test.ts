import { describe, expect, test } from "bun:test";
import { parseFragment } from "parse5";
import {
  ARTBOARD_SLOT_STYLE,
  artboardOf,
  createDocument,
  exportHtml,
  exportArtboardsPage,
  exportRenderPage,
  FONT_STYLESHEET_PATH,
  SCENE_ROOT_STYLE,
  slotId,
  svgIdPrefix,
} from "../src/index.ts";
import { ASSETS, SVG_ICONS } from "../src/testing.ts";
import { cpuMs, workspace } from "./helpers.ts";

type Created = { nodeId: string };

/** The tag names of the elements of `html`, parsed as a fragment, in document order. */
function tags(html: string): string[] {
  const found: string[] = [];
  const stack = [...parseFragment(html).childNodes];
  for (let node = stack.shift(); node !== undefined; node = stack.shift()) {
    if ("tagName" in node) found.push(node.tagName);
    if ("childNodes" in node) stack.unshift(...node.childNodes);
  }
  return found;
}

/** A page with two artboards; the first holds a card with a token, a hidden node, an image, an icon. */
function fixture() {
  const w = workspace();
  w.ok("setToken", { name: "--brand", type: "color", value: "#3366ff" });
  w.ok("setToken", { name: "--space", type: "dimension", value: "8px" });
  const pageId = w.page("Home");
  const board = w.ok<Created>("createArtboard", { pageId, name: "Phone", width: 390, height: 844 })
    .output.nodeId;
  const other = w.ok<Created>("createArtboard", { pageId, name: "Other", width: 100, height: 100 })
    .output.nodeId;
  w.ok("insertHtml", {
    parent: board,
    html:
      `<div data-od-name="Card" style="color: var(--brand); padding-top: var(--space)">` +
      `<h1 data-od-name="Title">Fish &amp; chips &lt;3</h1>` +
      `<p data-od-name="Gone" data-od-hidden="true" style="display: flex">Hidden</p>` +
      `<span data-od-name="Bare" data-od-hidden="true">Bare</span>` +
      `<img data-od-name="Photo" src="${ASSETS[0]}" style="width: 40px; height: 40px">` +
      SVG_ICONS.gradient.replace("<svg", `<svg data-od-name="Icon" style="width: 20px"`) +
      `</div>`,
  });
  const byName = (name: string) =>
    Object.keys(w.doc.nodes).find((id) => w.doc.nodes[id]?.name === name) as string;
  return {
    doc: w.doc,
    pageId,
    board,
    other,
    card: byName("Card"),
    title: byName("Title"),
    gone: byName("Gone"),
    bare: byName("Bare"),
    photo: byName("Photo"),
    icon: byName("Icon"),
  };
}

function render(f: ReturnType<typeof fixture>, nodeId: string, tokens?: "var" | "resolved") {
  const result = exportRenderPage(f.doc, nodeId, tokens === undefined ? {} : { tokens });
  if (!result.ok) throw new Error(result.message);
  return result;
}

/** The slots of a render page. */
const slot = (page = "") => /<div style="flex: none[^]*(?=<\/div><\/body>)/.exec(page)?.[0] ?? "";

/** `html` without what names its slots, as `exportRenderPage` has them. */
const unnamed = (html: string) => html.replaceAll(/ data-od-id="slot:[^"]*"/g, "");

test("exportArtboardsPage: the page of one artboard is its render page; several are in one, each in its slot", () => {
  const w = workspace();
  const pageId = w.page();
  const [first, second] = [w.frame(pageId), w.frame(pageId)];
  const alone = [first, second].map((id) => {
    const page = exportRenderPage(w.doc, id);
    if (!page.ok) throw new Error(page.message);
    const { html, assets } = exportArtboardsPage(w.doc, [id]);
    expect({ html: unnamed(html), assets }).toEqual({ html: page.html, assets: page.assets });
    return page.html;
  });
  const { html } = exportArtboardsPage(w.doc, [first, second]);
  expect(slot(alone[0])).not.toBe("");
  expect(slot(unnamed(html))).toBe(slot(alone[0]) + slot(alone[1]));
  for (const id of [first, second]) expect(html).toContain(`<div data-od-id="${slotId(id)}" style`);
});

describe("exportRenderPage", () => {
  test("a complete document: the scene's root and slot around the artboard, no script, the font stylesheet only", () => {
    const f = fixture();
    const { html, artboardId } = render(f, f.board);
    expect(artboardId).toBe(f.board);
    const root = `${SCENE_ROOT_STYLE}; --brand: #3366ff; --space: 8px`;
    expect(
      html.startsWith(
        `<!doctype html><html><head><meta charset="utf-8">` +
          `<link rel="stylesheet" href="${FONT_STYLESHEET_PATH}"></head><body style="margin: 0">` +
          `<div style="${root}"><div style="${ARTBOARD_SLOT_STYLE}"><div data-od-id="${f.board}" `,
      ),
    ).toBe(true);
    expect(html.endsWith(`</div></div></div></body></html>`)).toBe(true);
    for (const forbidden of ["<script", "<style", "data-od-name", "data-od-type"]) {
      expect(html).not.toContain(forbidden);
    }
    expect(html.split("<link").length).toBe(2);
    // Only the artboard asked for: the other one is not there.
    expect(html).not.toContain(f.other);
  });

  test("each element carries its node ID, its style, and display: none when hidden", () => {
    const f = fixture();
    const { html } = render(f, f.board);
    expect(html).toContain(
      `<div data-od-id="${f.card}" style="color: var(--brand); padding-top: var(--space)">`,
    );
    expect(html).toContain(`<h1 data-od-id="${f.title}">Fish &amp; chips &lt;3</h1>`);
    expect(html).toContain(
      `<p data-od-id="${f.gone}" style="display: flex; display: none !important">Hidden</p>`,
    );
    expect(html).toContain(`<span data-od-id="${f.bare}" style="display: none !important">`);
    expect(html).toContain(
      `<img data-od-id="${f.photo}" src="${ASSETS[0]}" alt="" style="height: 40px; width: 40px">`,
    );
  });

  test("an Svg's IDs and the references to them are scoped to the node, as in the scene", () => {
    const f = fixture();
    const { html } = render(f, f.board);
    const prefix = svgIdPrefix(f.icon);
    expect(html).toContain(
      `<svg data-od-id="${f.icon}" height="20" viewBox="0 0 20 20" width="20" `,
    );
    expect(html).toContain(`id="${prefix}g"`);
    expect(html).toContain(`fill="url(#${prefix}g)"`);
    expect(html).not.toContain(`id="g"`);
  });

  test("tokens resolved: each var() replaced with its value, and no token on the root", () => {
    const f = fixture();
    const { html } = render(f, f.board, "resolved");
    expect(html).toContain(`<div style="${SCENE_ROOT_STYLE}"><div`);
    expect(html).toContain(`style="color: #3366ff; padding-top: 8px"`);
    expect(html).not.toContain("var(--");
  });

  test("a node inside an artboard renders its whole artboard", () => {
    const f = fixture();
    for (const id of [f.card, f.title, f.icon, f.gone]) {
      const result = render(f, id);
      expect(result.artboardId).toBe(f.board);
      expect(result.html).toBe(render(f, f.board).html);
    }
    expect(artboardOf(f.doc, f.other)).toBe(f.other);
  });

  test("the images of the library the artboard shows, and no other artboard's", () => {
    const w = workspace();
    const pageId = w.page("Home");
    const board = (name: string, html: string) => {
      const { nodeId } = w.ok<Created>("createArtboard", {
        pageId,
        name,
        width: 9,
        height: 9,
      }).output;
      w.ok("insertHtml", { parent: nodeId, html });
      return nodeId;
    };
    const hashes = ASSETS.map((src) => src.slice("asset://".length));
    const image = `<img src="${ASSETS[1]}">`;
    // One shown twice, one behind a node; one only named in a text, which loads nothing.
    const first = board(
      "First",
      `<div style="background-image: url(${ASSETS[0]})">${image}${image}<p>${ASSETS[2]}</p></div>`,
    );
    const second = board("Second", `<img src="${ASSETS[2]}">`);
    const third = board("Third", "<p>No image</p>");
    const assetsOf = (id: string) => {
      const page = exportRenderPage(w.doc, id);
      if (!page.ok) throw new Error(page.message);
      return page.assets;
    };
    expect(assetsOf(first)).toEqual([hashes[0], hashes[1]].toSorted() as string[]);
    expect(assetsOf(second)).toEqual([hashes[2] as string]);
    expect(assetsOf(third)).toEqual([]);
  });

  test("an unknown node or a page is an `unknown-node` failure", () => {
    const f = fixture();
    expect(exportRenderPage(f.doc, "nope")).toEqual({
      ok: false,
      reason: "unknown-node",
      message: "`nope` is not a node.",
      unknownIds: ["nope"],
    });
    expect(exportRenderPage(f.doc, f.pageId)).toEqual({
      ok: false,
      reason: "unknown-node",
      message: `\`${f.pageId}\` is a page, not a node.`,
    });
  });

  test("parsed back, the slot holds the round-trip export's elements, in the same order", () => {
    const f = fixture();
    const page = render(f, f.board, "resolved").html;
    const body = page
      .slice(page.indexOf("<body"), page.lastIndexOf("</body>"))
      .replace(/^<body[^>]*>/, "");
    const exported = exportHtml(f.doc, f.board, { tokens: "resolved" });
    if (!exported.ok) throw new Error(exported.message);
    // The body holds the root, the slot, then exactly the export's elements in the same order.
    expect(tags(body)).toEqual(["div", "div", ...tags(exported.html)]);
  });
});

describe("artboardOf", () => {
  test("walks a 10 000-level chain in linear time", () => {
    // Built by hand: only `relations` and `nodes` are read.
    const doc = createDocument();
    doc.pages.p = { name: "P", sortKey: "a0" };
    const depth = 10_000;
    for (let i = 0; i < depth; i++) {
      const id = `n${i}`;
      doc.nodes[id] = {
        type: "Frame",
        tag: "div",
        name: id,
        styles: {},
        hidden: false,
        locked: false,
      };
      doc.relations[id] = { parent: i === 0 ? "p" : `n${i - 1}`, sortKey: "a0" };
    }
    const started = cpuMs();
    expect(artboardOf(doc, `n${depth - 1}`)).toBe("n0");
    // Quadratic, it takes seconds; linear, under a hundredth of one. Two sizes would not tell: a level
    // costs six times more once the document leaves the caches of the CPU.
    expect(cpuMs() - started).toBeLessThan(500);
  });
});
