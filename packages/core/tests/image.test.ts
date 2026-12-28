import { describe, expect, test } from "bun:test";
import {
  assetHash,
  createDocument,
  type Document,
  type DocumentErrorReason,
  exportHtml,
  getChildren,
  type ImportDiagnostic,
  type ImportedNode,
  importHtml,
  isAssetReference,
  listAssetReferences,
  type Tokens,
  validateDocument,
} from "../src/index.ts";
import { ASSETS, BAD_SOURCES } from "../src/testing.ts";
import { workspace } from "./helpers.ts";

const NO_TOKENS: Tokens = { modes: ["default"], items: {} };
const [A, B, C] = ASSETS;
const HASH_A = A.slice("asset://".length);

describe("asset references", () => {
  test("`asset://` then 64 lowercase hexadecimal characters, and nothing else", () => {
    for (const reference of ASSETS) expect(isAssetReference(reference)).toBe(true);
    for (const source of [
      ...BAD_SOURCES,
      ` ${A}`,
      `${A} `,
      `${A}0`,
      `ASSET://${HASH_A}`,
      1,
      null,
    ]) {
      expect(isAssetReference(source)).toBe(false);
    }
  });

  test("`assetHash` gives the SHA-256 of a reference, `undefined` for anything else", () => {
    expect(assetHash(A)).toBe(HASH_A);
    expect(assetHash(HASH_A)).toBeUndefined();
    expect(assetHash(BAD_SOURCES[0])).toBeUndefined();
    expect(assetHash(undefined)).toBeUndefined();
  });

  test("`listAssetReferences` lists each image a document uses once, sorted", () => {
    const w = workspace();
    const pageId = w.page();
    const board = w.frame(pageId);
    expect(listAssetReferences(w.doc)).toEqual([]);
    w.image(board, B);
    w.image(board, A);
    w.image(w.frame(board), B);
    expect(listAssetReferences(w.doc)).toEqual([A, B].toSorted());
  });
});

const base = () => ({ styles: {}, hidden: false, locked: false });

/** A page, a `div` artboard `2-a` and, under it, an Image `3-a`. */
function imageDocument(): Document {
  const doc = createDocument();
  doc.pages["1-a"] = { name: "Page", sortKey: "a0" };
  doc.nodes["2-a"] = { ...base(), type: "Frame", name: "Board", tag: "div" };
  doc.nodes["3-a"] = { ...base(), type: "Image", name: "Photo", tag: "img", src: A };
  doc.relations["2-a"] = { parent: "1-a", sortKey: "a0", position: { x: 0, y: 0 } };
  doc.relations["3-a"] = { parent: "2-a", sortKey: "a0" };
  return doc;
}

function expectError(doc: Document, path: string[], reason: DocumentErrorReason): void {
  expect(validateDocument(doc)).toEqual({
    ok: false,
    errors: [{ path, reason, message: expect.any(String) }],
  });
}

describe("validateDocument: Image nodes", () => {
  test("accepts a document with Image nodes", () => {
    const doc = imageDocument();
    expect(validateDocument(doc)).toEqual({ ok: true, document: doc });
  });

  test("accepts an `img` under a `p`, an `a` or a `button`", () => {
    for (const tag of ["p", "a", "button", "h1", "span"] as const) {
      const doc = imageDocument();
      doc.nodes["2-a"] = { ...(doc.nodes["2-a"] as Document["nodes"][string]), tag } as never;
      expect(validateDocument(doc)).toMatchObject({ ok: true });
    }
  });

  test("refuses an Image with a child, with the reason", () => {
    const doc = imageDocument();
    doc.nodes["4-a"] = {
      type: "Frame",
      name: "F",
      tag: "div",
      styles: {},
      hidden: false,
      locked: false,
    };
    doc.relations["4-a"] = { parent: "3-a", sortKey: "a0" };
    expectError(doc, ["relations", "4-a", "parent"], "parent-not-frame");
  });

  test("refuses an Image with a `text`", () => {
    const doc = imageDocument();
    (doc.nodes["3-a"] as unknown as Record<string, unknown>).text = "x";
    expectError(doc, ["nodes", "3-a", "text"], "unknown-key");
  });

  test.each(["div", "span", "IMG", "svg"])("refuses an Image with the tag %p", (tag) => {
    const doc = imageDocument();
    (doc.nodes["3-a"] as unknown as Record<string, unknown>).tag = tag;
    expectError(doc, ["nodes", "3-a", "tag"], "invalid-tag");
  });

  test.each(BAD_SOURCES)("refuses an Image whose `src` is %p", (src) => {
    const doc = imageDocument();
    (doc.nodes["3-a"] as unknown as Record<string, unknown>).src = src;
    expectError(doc, ["nodes", "3-a", "src"], "invalid-asset-reference");
  });

  test("refuses an Image with no `src`, and a `src` on a Frame", () => {
    const doc = imageDocument();
    delete (doc.nodes["3-a"] as unknown as Record<string, unknown>).src;
    expectError(doc, ["nodes", "3-a", "src"], "missing-key");
    const frame = imageDocument();
    (frame.nodes["2-a"] as unknown as Record<string, unknown>).src = A;
    expectError(frame, ["nodes", "2-a", "src"], "unknown-key");
  });

  test("refuses `img` as the tag of a Frame or a Text node", () => {
    const doc = imageDocument();
    (doc.nodes["2-a"] as unknown as Record<string, unknown>).tag = "img";
    const result = validateDocument(doc);
    expect(result).toMatchObject({
      ok: false,
      errors: [{ path: ["nodes", "2-a", "tag"], reason: "invalid-tag" }],
    });
    if (!result.ok) expect(result.errors[0]?.message).toContain("Image");
  });
});

describe("commands on Image nodes", () => {
  test("createNode makes an Image with its source, no styles, as a leaf", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const image = w.image(board);
    expect(w.doc.nodes[image]).toEqual({
      type: "Image",
      tag: "img",
      styles: {},
      hidden: false,
      locked: false,
      src: A,
    });
  });

  test.each<[string, Record<string, unknown>, string]>([
    ["no src", { type: "Image", tag: "img" }, "`src` is required"],
    ["an https src", { type: "Image", tag: "img", src: BAD_SOURCES[0] }, "image of the library"],
    ["a data: src", { type: "Image", tag: "img", src: BAD_SOURCES[1] }, "image of the library"],
    ["an Image tagged div", { type: "Image", tag: "div", src: A }, "must be `img`"],
    ["a Frame tagged img", { type: "Frame", tag: "img" }, "Image node only"],
    ["a Text tagged img", { type: "Text", tag: "img", text: "x" }, "Image node only"],
    ["an Image with text", { type: "Image", tag: "img", src: A, text: "x" }, "has no `text`"],
    ["a Frame with src", { type: "Frame", tag: "div", src: A }, "only an Image"],
  ])("createNode refuses %s", (_, fields, message) => {
    const w = workspace();
    const board = w.frame(w.page());
    w.rejected("createNode", { parent: board, name: "N", ...fields }, "invalid-input", message);
  });

  test("nothing is inserted into an Image, and the message says why", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const image = w.image(board);
    const other = w.frame(board);
    const frame = { parent: image, type: "Frame", tag: "div", name: "F" };
    w.rejected("createNode", frame, "rejected", "is an Image: an image has no children");
    w.rejected("insertHtml", { parent: image, html: "<p>x</p>" }, "rejected", "is an Image");
    w.rejected("moveNodes", { nodeIds: [other], parent: image }, "rejected", "is an Image");
  });

  test("setText refuses an Image, saying it has no text", () => {
    const w = workspace();
    const image = w.image(w.frame(w.page()));
    w.rejected("setText", { nodeId: image, text: "x" }, "rejected", "is an Image");
  });

  test("setImageSource changes `src` only, and is a no-op for the same source", () => {
    const w = workspace();
    const image = w.image(w.frame(w.page()));
    const { patches } = w.ok("setImageSource", { nodeId: image, src: B });
    expect(patches).toEqual([{ op: "update", path: ["nodes", image, "src"], value: B }]);
    expect(w.doc.nodes[image]).toMatchObject({ type: "Image", src: B });
    expect(w.ok("setImageSource", { nodeId: image, src: B }).patches).toEqual([]);
  });

  test("setImageSource refuses a node that is not an Image, and a source that is not an asset", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const image = w.image(board);
    const text = w.text(board, "x");
    w.rejected("setImageSource", { nodeId: board, src: B }, "rejected", "not an Image");
    w.rejected("setImageSource", { nodeId: text, src: B }, "rejected", "not an Image");
    w.rejected("setImageSource", { nodeId: "zz-z", src: B }, "rejected", "not a node");
    for (const src of [...BAD_SOURCES, 1, null]) {
      w.rejected("setImageSource", { nodeId: image, src }, "invalid-input", "src");
    }
    w.rejected("setImageSource", { nodeId: image }, "invalid-input", "src");
    w.rejected("setImageSource", { nodeId: image, src: B, alt: "" }, "invalid-input", "alt");
  });
});

const image = (src: string): ImportedNode => ({
  type: "Image",
  tag: "img",
  styles: {},
  hidden: false,
  locked: false,
  src,
  children: [],
});

describe("importHtml: img", () => {
  test("an `img` with an asset source becomes an Image, an empty `alt` silently", () => {
    expect(importHtml(`<img src="${A}"><img src="${B}" alt="">`, NO_TOKENS)).toEqual({
      nodes: [image(A), image(B)],
      diagnostics: [],
    });
  });

  test.each([
    ["https", BAD_SOURCES[0]],
    ["data:", BAD_SOURCES[1]],
    ["relative", BAD_SOURCES[2]],
    ["uppercase hash", BAD_SOURCES[3]],
    ["empty", ""],
  ])("an `img` with a %s source is dropped, with a diagnostic naming it", (_, src) => {
    expect(importHtml(`<div><img src="${src}" alt="x" width="3"></div>`, NO_TOKENS)).toEqual({
      nodes: [expect.objectContaining({ type: "Frame", children: [] })],
      diagnostics: [
        {
          reason: "unsupported-image-source",
          tag: "img",
          attribute: "src",
          value: src,
          message: expect.stringContaining(`src="${src}"`),
        },
      ],
    });
  });

  test("an `img` with no source is dropped, with a diagnostic", () => {
    expect(importHtml(`<img alt="">`, NO_TOKENS)).toEqual({
      nodes: [],
      diagnostics: [
        {
          reason: "unsupported-image-source",
          tag: "img",
          message: "`<img>` has no `src`: dropped.",
        },
      ],
    });
  });

  test("other attributes are dropped with `unsupported-attribute`", () => {
    const html =
      `<img src="${A}" alt="Logo" srcset="${B} 2x" sizes="10px" width="10" height="10" ` +
      `loading="lazy" onerror="x()">`;
    const result = importHtml(html, NO_TOKENS);
    expect(result.nodes).toEqual([image(A)]);
    expect(result.diagnostics.map(({ reason, attribute }) => [reason, attribute])).toEqual(
      ["alt", "srcset", "sizes", "width", "height", "loading", "onerror"].map((name) => [
        "unsupported-attribute",
        name,
      ]),
    );
  });

  test("`src` and `alt` on another element are unsupported attributes", () => {
    expect(
      importHtml(`<div src="${A}" alt=""></div>`, NO_TOKENS).diagnostics.map((d) => d.attribute),
    ).toEqual(["src", "alt"]);
  });

  test("`data-od-type` must be `Image` on an `img`, and only there", () => {
    const result = importHtml(
      `<img data-od-type="Frame" src="${A}"><div data-od-type="Image"></div>`,
      NO_TOKENS,
    );
    expect(result.nodes.map((node) => node.type)).toEqual(["Image", "Frame"]);
    expect(result.diagnostics.map(({ reason, value }) => [reason, value])).toEqual([
      ["invalid-type", "Frame"],
      ["invalid-type", "Image"],
    ]);
  });

  test("`picture` stays dropped with its content", () => {
    const result = importHtml(`<picture><img src="${A}"></picture>`, NO_TOKENS);
    expect(result.nodes).toEqual([]);
    expect(result.diagnostics.map(({ reason, tag }) => [reason, tag])).toEqual([
      ["unsupported-element", "picture"],
    ]);
  });

  test("an `img` sits in a `p`, and the spaces around it are kept, as Chrome renders them", () => {
    const [paragraph] = importHtml(`<p>Pay <img src="${A}"> now</p>`, NO_TOKENS).nodes;
    expect(paragraph?.children.map((child) => child.text ?? child.src)).toEqual([
      "Pay ",
      A,
      " now",
    ]);
  });

  test("next to a dropped `img`, a text loses its edge space as before", () => {
    const [div] = importHtml(`<div>Pay <img src="x"> now</div>`, NO_TOKENS).nodes;
    expect(div?.children.map((child) => child.text)).toEqual(["Pay", "now"]);
  });
});

/** An artboard holding one Image, named, flagged and styled. */
function styledImage(): { doc: Document; board: string; image: string } {
  const w = workspace();
  const boardId = w.frame(w.page());
  const imageId = w.image(boardId, C);
  w.ok("setNodeProps", { nodeIds: [imageId], name: `Logo "1"`, hidden: true, locked: true });
  w.ok("setStyles", {
    nodeIds: [imageId],
    declarations: [
      { property: "width", value: "40px" },
      { property: "object-fit", value: "cover" },
      { property: "object-position", value: "left 10px top 20%" },
    ],
  });
  return { doc: w.doc, board: boardId, image: imageId };
}
describe("exportHtml: Image", () => {
  test("writes an `img` with its source and an empty `alt`, with no closing tag", () => {
    const { doc, image: id } = styledImage();
    expect(exportHtml(doc, id)).toEqual({
      ok: true,
      html:
        `<img data-od-type="Image" data-od-name="Logo &quot;1&quot;" data-od-hidden="true" ` +
        `data-od-locked="true" src="${C}" alt="" ` +
        `style="object-fit: cover; object-position: left 10px top 20%; width: 40px">`,
    });
  });

  test("export then import gives the same nodes, with no diagnostic", () => {
    const { doc, board: id } = styledImage();
    const exported = exportHtml(doc, id);
    if (!exported.ok) throw new Error(exported.message);
    const result = importHtml(exported.html, doc.tokens);
    expect(result.diagnostics).toEqual([]);
    const [imported] = result.nodes;
    const [imageId] = getChildren(doc, id);
    const { type, name, tag, styles, hidden, locked, src } = doc.nodes[imageId as string] as never;
    expect(imported?.children).toEqual([
      { type, name, tag, styles, hidden, locked, src, children: [] },
    ]);
  });
});

describe("insertHtml with images (acceptance)", () => {
  test("inserts the asset image, drops the https one, and names its source", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const remote = "https://example.com/photo.png";
    const { output } = w.ok<{ nodeIds: string[]; diagnostics: ImportDiagnostic[] }>("insertHtml", {
      parent: board,
      html: `<img src="${A}" style="width: 20px"><img src="${remote}">`,
    });
    expect(output.nodeIds).toHaveLength(1);
    expect(w.doc.nodes[output.nodeIds[0] as string]).toMatchObject({
      type: "Image",
      src: A,
      styles: { width: "20px" },
    });
    expect(output.diagnostics).toEqual([
      {
        reason: "unsupported-image-source",
        tag: "img",
        attribute: "src",
        value: remote,
        message: expect.stringContaining(remote),
      },
    ]);
  });
});
