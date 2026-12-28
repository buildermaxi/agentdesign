import { describe, expect, test } from "bun:test";
import {
  createIdGenerator,
  executeCommand,
  exportHtml,
  getChildren,
  type Patch,
  serializeDocument,
} from "../src/index.ts";
import { ASSETS } from "../src/testing.ts";
import { workspace } from "./helpers.ts";

type Output = {
  nodeIds: string[];
  named: { id: string; name: string }[];
  copies: object[];
  diagnostics: { reason: string; tag: string }[];
};

function setup() {
  const w = workspace();
  const pageId = w.page();
  const list = w.frame(pageId, "div");
  const a = w.text(list, "A");
  const b = w.text(list, "B");
  return { w, pageId, list, a, b };
}

const insert = (w: ReturnType<typeof workspace>, input: object) =>
  w.ok<Output>("insertHtml", input);

/** Only `add` patches, in `nodes` and `relations`. */
function expectOnlyAdds(patches: Patch[]): void {
  for (const patch of patches) {
    expect(patch.op).toBe("add");
    expect(["nodes", "relations"]).toContain(String(patch.path[0]));
    expect(patch.path).toHaveLength(2);
  }
}

describe("insertHtml", () => {
  test("`notAdded` lists sources the caller reports itself: their `img` is dropped silently", () => {
    const { w, list, a } = setup();
    const outside = "https://images.test/gone.png";
    const other = "https://images.test/other.png";
    const { output } = insert(w, {
      parent: list,
      html: `<img src="${outside}"><img src="${other}"><p>X</p>`,
      notAdded: [outside],
    });
    expect(output.diagnostics.map((d) => [d.reason, (d as { value?: string }).value])).toEqual([
      ["unsupported-image-source", other],
    ]);
    expect(output.nodeIds).toHaveLength(1);
    // A replacement with nothing left says only that it yields no node.
    w.rejected(
      "insertHtml",
      { replace: a, html: `<img src="${outside}">`, notAdded: [outside] },
      "rejected",
      "The HTML yields no node to put in place of",
    );
    const refused = executeCommand(
      w.doc,
      "insertHtml",
      { replace: a, html: `<img src="${outside}">`, notAdded: [outside] },
      { ids: createIdGenerator("z") },
    );
    expect(refused.ok ? "" : refused.message).not.toContain("Dropped");
    for (const notAdded of ["x", [1], [outside, null]]) {
      w.rejected("insertHtml", { parent: list, html: "", notAdded }, "invalid-input", "notAdded");
    }
  });

  test.each([
    ["start", 0, ["X", "Y", "A", "B"]],
    ["middle", 1, ["A", "X", "Y", "B"]],
    ["end", 2, ["A", "B", "X", "Y"]],
    ["end (no index)", undefined, ["A", "B", "X", "Y"]],
  ])("inserts at the %s, without touching the siblings", (_, index, order) => {
    const { w, list } = setup();
    const { output, patches } = insert(w, {
      parent: list,
      ...(index === undefined ? {} : { index }),
      html: "<p>X</p><p>Y</p>",
    });
    expect(output.diagnostics).toEqual([]);
    expect(output.nodeIds).toHaveLength(2);
    expectOnlyAdds(patches);
    expect(patches).toHaveLength(4);
    const texts = getChildren(w.doc, list).map((id) => {
      const node = w.doc.nodes[id];
      return node?.type === "Text" ? node.text : "";
    });
    expect(texts).toEqual(order);
    const children = getChildren(w.doc, list);
    expect(children.filter((id) => output.nodeIds.includes(id))).toEqual(output.nodeIds);
  });

  test("inserts a whole tree: one ID per node, children in order, under a page too", () => {
    const { w, pageId } = setup();
    const html =
      `<section data-od-name="Card" style="padding: 8px"><h1>Title</h1>` +
      `<ul><li>One</li><li>Two</li><li>Three</li></ul></section>`;
    const { output, patches } = insert(w, { parent: pageId, index: 0, html });
    expectOnlyAdds(patches);
    expect(patches).toHaveLength(2 * 6);
    expect(getChildren(w.doc, pageId)[0]).toBe(output.nodeIds[0] as string);
    expect(exportHtml(w.doc, output.nodeIds[0] as string)).toEqual({
      ok: true,
      html:
        `<section data-od-type="Frame" data-od-name="Card" style="padding: 8px">` +
        `<h1 data-od-type="Text">Title</h1><ul data-od-type="Frame">` +
        `<li data-od-type="Text">One</li><li data-od-type="Text">Two</li>` +
        `<li data-od-type="Text">Three</li></ul></section>`,
    });
  });

  test("inserts the rest of a fixture with a script and an unsupported property", () => {
    const { w, list } = setup();
    const { output } = insert(w, {
      parent: list,
      html: `<div style="float: left; color: red"><script>alert(1)</script><p>Kept</p></div>`,
    });
    expect(output.diagnostics.map(({ reason }) => reason)).toEqual([
      "unsupported-property",
      "unsupported-element",
    ]);
    const id = output.nodeIds[0] as string;
    expect(w.doc.nodes[id]).toMatchObject({ type: "Frame", styles: { color: "red" } });
    expect(getChildren(w.doc, id).map((child) => w.doc.nodes[child]?.tag)).toEqual(["p"]);
  });

  test("leaves nothing hostile in the document", () => {
    const { w, list } = setup();
    const html =
      `<div onclick="alert(1)" style="background-image: url(javascript:alert(1))">` +
      `<script>alert(1)</script><a href="javascript:alert(1)">Click</a>` +
      `<img src="x" onerror="alert(1)"><iframe src="https://example.com"></iframe></div>`;
    insert(w, { parent: list, html });
    const json = serializeDocument(w.doc);
    for (const word of ["script", "javascript:", "onclick", "onerror", "iframe", "href"]) {
      expect(json).not.toContain(word);
    }
  });

  test("HTML with nothing to keep succeeds with no patch and its diagnostics", () => {
    const { w, list } = setup();
    const { output, patches } = insert(w, { parent: list, html: "<script>x</script><br>" });
    expect(patches).toEqual([]);
    expect(output).toEqual({
      nodeIds: [],
      named: [],
      copies: [],
      diagnostics: [
        expect.objectContaining({ reason: "unsupported-element", tag: "script" }),
        expect.objectContaining({ reason: "unsupported-element", tag: "br" }),
      ],
    });
  });

  test("uses the document's tokens", () => {
    const { w, list } = setup();
    w.ok("setToken", { name: "--brand", type: "color", value: "red" });
    const { output } = insert(w, {
      parent: list,
      html: `<div style="color: var(--brand); outline-color: var(--nope)"></div>`,
    });
    expect(output.diagnostics.map(({ reason }) => reason)).toEqual(["unknown-token"]);
    expect(w.doc.nodes[output.nodeIds[0] as string]?.styles).toEqual({ color: "var(--brand)" });
  });

  test.each([
    ["unknown parent", () => ({ parent: "zz-z", html: "<p>x</p>" }), "rejected", "zz-z"],
    [
      "Text parent",
      (ids: { a: string }) => ({ parent: ids.a, html: "<span>x</span>" }),
      "rejected",
      "not a Frame",
    ],
    [
      "Text parent, nothing to insert",
      (ids: { a: string }) => ({ parent: ids.a, html: "" }),
      "rejected",
      "not a Frame",
    ],
    [
      "nesting broken by the destination",
      (ids: { paragraph: string }) => ({ parent: ids.paragraph, html: "<div>x</div>" }),
      "rejected",
      "inside a `p`",
    ],
    [
      "nesting broken deeper",
      (ids: { anchor: string }) => ({ parent: ids.anchor, html: "<span><a>x</a></span>" }),
      "rejected",
      "inside another `a`",
    ],
    [
      "non-string html",
      (ids: { list: string }) => ({ parent: ids.list, html: 3 }),
      "invalid-input",
      "html",
    ],
    [
      "negative index",
      (ids: { list: string }) => ({ parent: ids.list, index: -1, html: "" }),
      "invalid-input",
      "index",
    ],
    ["missing parent", () => ({ html: "" }), "invalid-input", "parent"],
  ] as const)("rejects: %s, leaving the document unchanged", (_, input, reason, message) => {
    const { w, list, a } = setup();
    const paragraph = w.frame(list, "p");
    const anchor = w.frame(list, "a");
    w.rejected("insertHtml", input({ list, a, paragraph, anchor }), reason, message);
  });
});

test("into an existing grid frame too, whitespace between top-level items makes no node", () => {
  const w = workspace();
  const grid = w.frame(w.frame(w.page()));
  w.ok("setStyles", { nodeIds: [grid], declarations: [{ property: "display", value: "grid" }] });
  const html = `<span>A</span>\n  <span>B</span>\n`;
  const { output } = w.ok<{ nodeIds: string[] }>("insertHtml", { parent: grid, html });
  const texts = output.nodeIds.map((id) => {
    const node = w.doc.nodes[id];
    return node?.type === "Text" ? node.text : node?.type;
  });
  expect(texts).toEqual(["A", "B"]);
});

test("into an existing flex frame, whitespace between top-level items makes no node", () => {
  const w = workspace();
  const row = w.frame(w.frame(w.page()));
  w.ok("setStyles", { nodeIds: [row], declarations: [{ property: "display", value: "flex" }] });
  const images = `<img src="${ASSETS[0]}">\n  <img src="${ASSETS[1]}">\n`;
  const { output } = w.ok<{ nodeIds: string[] }>("insertHtml", { parent: row, html: images });
  expect(output.nodeIds.map((id) => w.doc.nodes[id]?.type)).toEqual(["Image", "Image"]);
  // Elsewhere, top-level text is read as in a block parent, as before.
  const block = w.frame(w.page());
  const { output: kept } = w.ok<{ nodeIds: string[] }>("insertHtml", {
    parent: block,
    html: images,
  });
  expect(kept.nodeIds.map((id) => w.doc.nodes[id]?.type)).toEqual(["Image", "Text", "Image"]);
});
