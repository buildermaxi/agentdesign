import { describe, expect, test } from "bun:test";
import { createDocument, exportHtml } from "../src/index.ts";
import { workspace } from "./helpers.ts";

type Created = { nodeId: string };

describe("exportHtml", () => {
  test("writes a 3-level tree exactly, children in sortKey order whatever the build order", () => {
    const w = workspace();
    const pageId = w.page();
    const card = w.ok<Created>("createNode", {
      parent: pageId,
      type: "Frame",
      tag: "section",
      name: "Card",
    }).output.nodeId;
    // Built out of order: the footer first, then the header before it, then the body between.
    const footer = w.ok<Created>("createNode", {
      parent: card,
      type: "Text",
      tag: "p",
      name: "Footer",
      text: "Bye",
    }).output.nodeId;
    const header = w.ok<Created>("createNode", {
      parent: card,
      index: 0,
      type: "Frame",
      tag: "header",
      name: "Header",
    }).output.nodeId;
    const title = w.ok<Created>("createNode", {
      parent: header,
      type: "Text",
      tag: "h1",
      name: "Title",
      text: "Hello",
    }).output.nodeId;
    w.ok<Created>("createNode", {
      parent: card,
      index: 1,
      type: "Frame",
      tag: "div",
      name: "Body",
    });
    w.ok("setNodeProps", { nodeIds: [header], hidden: true });
    w.ok("setNodeProps", { nodeIds: [footer], locked: true, hidden: true });
    w.ok("setStyles", {
      nodeIds: [card],
      declarations: [
        { property: "padding", value: "8px" },
        { property: "display", value: "flex" },
      ],
    });
    w.ok("setStyles", { nodeIds: [title], declarations: [{ property: "color", value: "red" }] });

    expect(exportHtml(w.doc, card)).toEqual({
      ok: true,
      html:
        '<section data-od-type="Frame" data-od-name="Card" style="display: flex; padding: 8px">' +
        '<header data-od-type="Frame" data-od-name="Header" data-od-hidden="true">' +
        '<h1 data-od-type="Text" data-od-name="Title" style="color: red">Hello</h1>' +
        "</header>" +
        '<div data-od-type="Frame" data-od-name="Body"></div>' +
        '<p data-od-type="Text" data-od-name="Footer" data-od-hidden="true" data-od-locked="true">Bye</p>' +
        "</section>",
    });
  });

  test("escapes text and attribute values", () => {
    const w = workspace();
    const pageId = w.page();
    const node = w.ok<Created>("createNode", {
      parent: pageId,
      type: "Text",
      tag: "p",
      name: 'Main "title" & co',
      text: "a < b & c > d",
    }).output.nodeId;
    w.ok("setStyles", {
      nodeIds: [node],
      declarations: [{ property: "font-family", value: `"Helvetica Neue", 'A&B', serif` }],
    });
    expect(exportHtml(w.doc, node)).toEqual({
      ok: true,
      html:
        '<p data-od-type="Text" data-od-name="Main &quot;title&quot; &amp; co" ' +
        'style="font-family: &quot;Helvetica Neue&quot;,&quot;A&amp;B&quot;,serif">' +
        "a &lt; b &amp; c &gt; d</p>",
    });
  });

  test('`tokens: "resolved"` replaces `var(--name)` and leaves literals intact', () => {
    const w = workspace();
    const pageId = w.page();
    const div = w.frame(pageId);
    w.ok("setToken", { name: "--brand", type: "color", value: "#3366FF" });
    w.ok("setToken", { name: "--gap", type: "dimension", value: "4px" });
    w.ok("setStyles", {
      nodeIds: [div],
      declarations: [
        { property: "color", value: "var(--brand)" },
        { property: "row-gap", value: "var(--gap)" },
        { property: "width", value: "10px" },
      ],
    });
    const start = `<div data-od-type="Frame" data-od-name="div" style=`;
    expect(exportHtml(w.doc, div)).toEqual({
      ok: true,
      html: `${start}"color: var(--brand); row-gap: var(--gap); width: 10px"></div>`,
    });
    expect(exportHtml(w.doc, div, { tokens: "var" })).toEqual(exportHtml(w.doc, div));
    expect(exportHtml(w.doc, div, { tokens: "resolved" })).toEqual({
      ok: true,
      html: `${start}"color: #3366ff; row-gap: 4px; width: 10px"></div>`,
    });
  });

  test("fails without throwing on an unknown node or a page", () => {
    const w = workspace();
    const pageId = w.page();
    expect(exportHtml(w.doc, "zz-z")).toEqual({
      ok: false,
      reason: "unknown-node",
      message: expect.stringContaining("zz-z"),
      unknownIds: ["zz-z"],
    });
    expect(exportHtml(w.doc, pageId)).toMatchObject({ ok: false, reason: "unknown-node" });
    expect(exportHtml(w.doc, "__proto__")).toMatchObject({ ok: false, reason: "unknown-node" });
  });

  test("handles a deep tree without overflowing the stack", () => {
    const doc = createDocument();
    doc.pages["1-d"] = { name: "Page", sortKey: "a0" };
    let parent = "1-d";
    for (let i = 2; i <= 20_001; i++) {
      const id = `${i.toString(36)}-d`;
      doc.nodes[id] = {
        type: "Frame",
        name: "F",
        tag: "div",
        styles: {},
        hidden: false,
        locked: false,
      };
      doc.relations[id] = { parent, sortKey: "a0" };
      parent = id;
    }
    const result = exportHtml(doc, "2-d");
    expect(result.ok && result.html.split("<div").length - 1).toBe(20_000);
  });
});
