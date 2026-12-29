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
    expect(told({ ok: true })).toBe(true);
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
