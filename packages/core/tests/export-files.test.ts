import { describe, expect, test } from "bun:test";
import {
  createDocument,
  createSession,
  exportFileName,
  type ExportRequest,
  exportPrintPage,
  exportRenderPage,
  getChildren,
  hasExportExtension,
  notInPdf,
  parseMainMessage,
  parseRendererMessage,
} from "../src/index.ts";

const told = (outcome: unknown) => parseMainMessage({ type: "exported", id: 1, outcome }).ok;

describe("exportFileName", () => {
  test.each([
    ["Home", "Home"],
    ["a/b\\c:d*e?f", "a-b-c-d-e-f"],
    ["  .hidden.  ", "hidden"],
    ["Écran 1 · 首页", "Écran 1 · 首页"],
    ["line\nbreak", "line-break"],
    ["...", "Untitled"],
    ["", "Untitled"],
    ["x".repeat(500), "x".repeat(60)],
  ])("%j gives %j", (name, file) => expect(exportFileName(name)).toBe(file));

  test("its length is counted in characters, never cut in one", () => {
    expect(exportFileName("😀".repeat(100))).toBe("😀".repeat(60));
  });
});

test("hasExportExtension: the format's own, whatever its case, after a name", () => {
  expect(hasExportExtension("/a/b.png", "png")).toBe(true);
  expect(hasExportExtension("C:\\a\\b.JPEG", "jpeg")).toBe(true);
  expect(hasExportExtension("/a/b.jpg", "jpeg")).toBe(true);
  expect(hasExportExtension("/a/b.png", "pdf")).toBe(false);
  expect(hasExportExtension("/a.png/b", "png")).toBe(false);
  expect(hasExportExtension("/a/.png", "png")).toBe(false);
});

describe("the messages of an export", () => {
  const request = { nodes: [{ id: "n", name: "Home" }], format: "png", scale: 2, mode: "default" };
  const asked = (change: object) =>
    parseRendererMessage({ type: "export-nodes", id: 1, request: { ...request, ...change } }).ok;

  test("a request is read whole, or refused", () => {
    expect(parseRendererMessage({ type: "export-nodes", id: 1, request })).toEqual({
      ok: true,
      value: { type: "export-nodes", id: 1, request: request as ExportRequest },
    });
    const node = { id: "n", name: "Home" };
    for (const wrong of [
      { nodes: [] },
      { nodes: Array.from({ length: 101 }, () => node) },
      { nodes: [{ id: "n" }] },
      { nodes: [{ ...node, path: "/etc" }] },
      { format: "svg" },
      { scale: 0 },
      { scale: 5 },
      { scale: Number.NaN },
      { mode: 1 },
      { to: "/a.png" },
    ]) {
      expect({ wrong, ok: asked(wrong) }).toEqual({ wrong, ok: false });
    }
    expect(parseRendererMessage({ type: "export-nodes", id: 0, request }).ok).toBe(false);
  });

  test("so is what came of it", () => {
    expect(told({ ok: true, notice: null })).toBe(true);
    expect(told({ ok: true, notice: "Not all of it." })).toBe(true);
    expect(told({ ok: true, notice: 1 })).toBe(false);
    expect(told({ ok: true })).toBe(false);
    expect(told({ ok: false, reason: "canceled", message: "" })).toBe(true);
    expect(told({ ok: false, reason: "failed", message: "Full." })).toBe(true);
    expect(told({ ok: false, reason: "other", message: "Full." })).toBe(false);
    expect(told({ ok: true, message: "" })).toBe(false);
    expect(told({ ok: false, reason: "failed" })).toBe(false);
    expect(parseMainMessage({ type: "export-ask" }).ok).toBe(true);
    expect(parseMainMessage({ type: "export-ask", id: 1 }).ok).toBe(false);
  });
});

const styleOf = (html: string, id: string) =>
  new RegExp(`data-od-id="${id}"[^>]* style="([^"]*)"`).exec(html)?.[1];

const icon = (id: string) =>
  `<svg viewBox="0 0 9 9"><defs><clipPath id="${id}"><rect width="4" height="9"/></clipPath></defs>` +
  `<rect width="9" height="9" clip-path="url(#${id})"/></svg>`;

describe("exportPrintPage", () => {
  const session = createSession({ document: createDocument(), sessionSuffix: "p" });
  const run = (name: string, input: unknown) => {
    const done = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!done.ok) throw new Error(done.message);
    return done.output as { pageId: string; nodeId: string };
  };
  const { pageId } = run("createPage", { name: "P" });
  const board = (name: string) =>
    run("createArtboard", { pageId, name, width: 90, height: 90 }).nodeId;
  const [a, b] = [board("A"), board("B")];
  const print = (ids: string[], mode?: string) =>
    exportPrintPage(session.document, ids, { title: "</title>", ...(mode && { mode }) });

  test("a sheet for each node, in order, the same one twice too", () => {
    const page = print([b, a, b]);
    if (!page.ok) throw new Error(page.message);
    expect(page.sheets.map(({ nodeId }) => nodeId)).toEqual([b, a, b]);
    const ids = page.sheets.flatMap(({ sheet, content }) => [sheet, content]);
    expect(new Set(ids).size).toBe(6);
    const at = ids.map((id) => page.html.indexOf(`data-od-id="${id}"`));
    expect(at).toEqual(at.toSorted((x, y) => x - y));
    expect(at[0]).toBeGreaterThan(0);
    expect(page.html.split(`data-od-id="${b}"`)).toHaveLength(3);
    expect(page.html).toContain("<title>&lt;/title&gt;</title>");
    expect(page.html.match(/<div/g)).toHaveLength(page.html.match(/<\/div>/g)?.length ?? 0);
  });

  test("what an SVG refers to is in its own sheet, not in that of another node", () => {
    const parent = board("Icons");
    run("insertHtml", { parent, html: `<div></div>${icon("c")}${icon("d")}` });
    const page = print([...getChildren(session.document, parent), parent]);
    if (!page.ok) throw new Error(page.message);
    const sheets = page.html.split('data-od-id="sheet:').slice(1);
    expect(sheets).toHaveLength(4);
    for (const html of sheets) {
      const ids = Array.from(html.matchAll(/ id="([^"]*)"/g), ([, id]) => id);
      const used = Array.from(html.matchAll(/url\(#([^)]*)\)/g), ([, id]) => id);
      expect(ids).toHaveLength(2);
      expect(used).toEqual(ids);
    }
    const all = Array.from(page.html.matchAll(/ id="([^"]*)"/g), ([, id]) => id);
    expect(new Set(all).size).toBe(all.length);
  });

  test("a node is painted alone, where it is", () => {
    const parent = board("C");
    const styled = (parentId: string, styles: string) =>
      run("insertHtml", { parent: parentId, html: `<div style="${styles}"></div>` });
    const first = () => getChildren(session.document, parent).at(-1) as string;
    styled(parent, "width: 10px; visibility: visible");
    const neighbor = first();
    styled(parent, "width: 20px");
    const node = first();
    styled(node, "width: 5px; visibility: hidden");
    const page = exportRenderPage(session.document, node, { alone: true });
    const whole = exportRenderPage(session.document, node);
    const sheet = print([node]);
    if (!page.ok || !whole.ok || !sheet.ok) throw new Error("No page.");
    for (const html of [page.html, sheet.html]) {
      expect(styleOf(html, parent)).toContain("visibility: hidden");
      expect(styleOf(html, neighbor)).toBe("width: 10px");
      expect(styleOf(html, node)).toBe("visibility: visible; width: 20px");
      expect(html).toContain('style="visibility: hidden; width: 5px"');
    }
    expect(whole.html).not.toContain("visibility: visible; width: 20px");
    // What hides the node itself still does.
    run("setStyles", {
      nodeIds: [parent],
      declarations: [{ property: "visibility", value: "hidden" }],
    });
    const hidden = exportRenderPage(session.document, node, { alone: true });
    expect(hidden.ok && styleOf(hidden.html, node)).toBe("visibility: hidden; width: 20px");
    const all = exportRenderPage(session.document, parent, { alone: true });
    expect(all).toEqual(exportRenderPage(session.document, parent));
  });

  test("a node or a mode that is not there is said", () => {
    expect(print([a, "nope"])).toMatchObject({ ok: false, reason: "unknown-node" });
    expect(print([a], "nope")).toMatchObject({ ok: false, reason: "unknown-mode" });
  });
});

describe("notInPdf", () => {
  const session = createSession({ document: createDocument(), sessionSuffix: "n" });
  const run = (name: string, input: unknown) => {
    const done = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!done.ok) throw new Error(done.message);
    return done.output as { pageId: string; nodeId: string };
  };
  const { pageId } = run("createPage", { name: "P" });
  const board = run("createArtboard", { pageId, name: "A", width: 90, height: 90 }).nodeId;
  const add = (style: string, parent = board) => {
    run("insertHtml", { parent, html: `<div style="${style}"></div>` });
    return getChildren(session.document, parent).at(-1) as string;
  };
  const glass = add("backdrop-filter: blur(8px)");
  const light = add("mix-blend-mode: plus-lighter");
  add("backdrop-filter: none; mix-blend-mode: multiply; filter: blur(2px)");
  const gray = add("backdrop-filter: grayscale(1)");
  add("backdrop-filter: initial");
  const hidden = add("width: 9px");
  add("backdrop-filter: blur(8px)", hidden);
  run("setNodeProps", { nodeIds: [hidden], hidden: true });

  test("names the nodes a PDF paints otherwise, and what they have, each once", () => {
    const said = [
      { property: "backdrop-filter", nodeIds: [glass, gray] },
      { property: "mix-blend-mode", nodeIds: [light] },
    ];
    expect(notInPdf(session.document, [board])).toEqual(said);
    expect(notInPdf(session.document, [board, glass, board])).toEqual(said);
  });

  test("not the node exported itself: nothing is behind it", () => {
    expect(notInPdf(session.document, [glass, light])).toEqual([]);
  });
});
