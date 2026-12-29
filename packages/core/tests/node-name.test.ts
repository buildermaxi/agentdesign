import { describe, expect, test } from "bun:test";
import {
  createSession,
  type Document,
  exportHtml,
  getDescendants,
  getPages,
  type Node,
  type NodeId,
  nodeNameIn,
  nodeNamer,
  openDocument,
  serializeDocument,
  summarizeTree,
  describeNode,
  svgTitle,
} from "../src/index.ts";
import { ASSETS } from "../src/testing.ts";
import { growthRatio, workspace } from "./helpers.ts";

/** A board with `html` inside, and the names its nodes are shown under, in document order. */
function imported(html: string) {
  const w = workspace();
  const board = w.frame(w.page());
  const { nodeIds } = w.ok<{ nodeIds: NodeId[] }>("insertHtml", { parent: board, html }).output;
  const ids = getDescendants(w.doc, board);
  return { w, board, nodeIds, ids, names: ids.map((id) => nodeNameIn(w.doc, id)) };
}
const names = (html: string) => imported(html).names;

/** A file no one validated. */
type Loose = { nodes: unknown; relations: Record<string, Record<string, unknown>> };

/** Names a text of `size` blanks, then words. */
const blank = (size: number) => {
  const text = `${" ".repeat(size)}x${" y".repeat(size)}`;
  const node = { type: "Text", tag: "p", text, styles: {}, hidden: false, locked: false };
  const doc = { nodes: { a: node }, relations: {} } as unknown as Document;
  for (let i = 0; i < 20; i++) nodeNameIn(doc, "a");
};

/** A schema 11 file with `html` on a board, each node's stored name set by `stored`. */
function older(html: string, stored: (string | undefined)[], boardName = "Board") {
  const { w, board, ids } = imported(html);
  const file = JSON.parse(serializeDocument(w.doc)) as Document;
  file.schema = 11;
  (file.nodes[board] as Node).name = boardName;
  for (const [i, id] of ids.entries()) {
    const name = stored[i];
    if (name !== undefined) (file.nodes[id] as Node).name = name;
  }
  return { file, board, ids };
}

/** The names stored once that file is open. */
function migrated(html: string, stored: (string | undefined)[]) {
  const { file, ids } = older(html, stored);
  const opened = openDocument(JSON.stringify(file));
  if (!opened.ok) throw new Error(opened.message);
  return ids.map((id) => opened.document.nodes[id]?.name);
}

/** Reads a title in a text that never ends its tag. */
const openTitle = (part: string) => (size: number) => {
  svgTitle(`<title${part.repeat(size)}`);
};

describe("derived names (#170)", () => {
  test("a Text: the first line of its text, whitespace collapsed", () => {
    expect(names(`<p>€</p><p>1 EUR = 1,0827 USD</p><h1>Welcome\n  back</h1>`)).toEqual([
      "€",
      "1 EUR = 1,0827 USD",
      "Welcome back",
    ]);
    expect(names(`<div>Loose text <b>bold</b></div><p>One<br>Two</p>`)).toEqual([
      "Loose text bold",
      "One",
    ]);
    // A blank line is skipped, a text with no other is "Text".
    expect(names(`<p><br>Two</p><p data-od-type="Text"></p>`)).toEqual(["Two", "Text"]);
    expect(names(`<p style="white-space: pre">  a\tb  \nc</p>`)).toEqual(["a b"]);
  });

  test("a long text is cut at a word, with an ellipsis, never inside a character", () => {
    expect(names(`<p>The quick brown fox jumps over the lazy dog and keeps running</p>`)).toEqual([
      "The quick brown fox jumps over the lazy…",
    ]);
    expect(names(`<p>${"x".repeat(40)}</p><p>${"x".repeat(60)}</p>`)).toEqual([
      "x".repeat(40),
      `${"x".repeat(40)}…`,
    ]);
    const [name] = names(`<p>${"a".repeat(39)}🎨 art and more words</p>`);
    expect(name).toBe(`${"a".repeat(39)}…`);
    expect(name?.isWellFormed()).toBe(true);
  });

  test("a Frame whose tag says something: its tag", () => {
    for (const [tag, name] of [
      ["button", "Button"],
      ["a", "Link"],
      ["header", "Header"],
      ["footer", "Footer"],
      ["nav", "Nav"],
      ["ul", "List"],
      ["ol", "List"],
      ["li", "List item"],
      ["section", "Section"],
      ["article", "Article"],
      ["main", "Main"],
      ["aside", "Aside"],
      ["p", "Paragraph"],
      ["h3", "Heading"],
      ["label", "Label"],
    ]) {
      expect(names(`<${tag} style="background-color: red"></${tag}>`), tag).toEqual([
        name as string,
      ]);
    }
  });

  test("a `div` or a `span`: Rectangle when empty with a fill, else Frame, never its text", () => {
    expect(names(`<div><p>Pro</p></div><div></div>`)).toEqual(["Frame", "Pro", "Frame"]);
    const empty = (style: string) => names(`<div style="${style}"></div>`)[0];
    expect(empty("background-color: #eee")).toBe("Rectangle");
    expect(empty("background-image: linear-gradient(red, blue)")).toBe("Rectangle");
    expect(empty("background-color: transparent")).toBe("Frame");
    expect(empty("background-color: rgb(0 0 0 / 0)")).toBe("Frame");
    expect(empty("background-color: inherit")).toBe("Frame");
    expect(empty("background-image: none")).toBe("Frame");
    expect(empty("border: 1px solid red")).toBe("Frame");
    expect(names(`<div style="background-color: #eee"><p>x</p></div>`)).toEqual(["Frame", "x"]);
  });

  test("a fill given by a token counts, whatever its value", () => {
    const { w, ids } = imported(`<div></div>`);
    w.ok("setToken", { name: "--fill", type: "color", value: "#eee" });
    w.ok("setStyles", {
      nodeIds: ids,
      declarations: [{ property: "background-color", value: "var(--fill)" }],
    });
    expect(nodeNameIn(w.doc, ids[0] as NodeId)).toBe("Rectangle");
  });

  test("an Svg: its own `<title>`, else Icon; an Image: Image", () => {
    expect(
      names(
        `<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>` +
          `<svg viewBox="0 0 1 1"><title></title></svg>` +
          `<img src="${ASSETS[0]}">`,
      ),
    ).toEqual(["Icon", "Icon", "Image"]);
    expect(names(`<svg><title>Arrow &amp; tail</title><path d="M0 0"/></svg>`)).toEqual([
      "Arrow & tail",
    ]);
    // A title inside names a part, and may come before the icon's own.
    const inside = `<g><title>Part</title><path d="M0 0"></path></g>`;
    expect(names(`<svg>${inside}</svg>`)).toEqual(["Icon"]);
    expect(names(`<svg>${inside}<title id="t">Whole</title></svg>`)).toEqual(["Whole"]);
    expect(svgTitle(`<svg><title>&amp;lt; &lt;</title></svg>`)).toBe("&lt; <");
  });

  test("svgTitle reads a text with no end of tag in a time that follows its length", () => {
    for (const part of ["<!", "!", " <a"]) {
      expect(growthRatio(openTitle(part), 50_000, 400_000), part).toBeLessThan(24);
    }
  }, 60_000);

  test("a name is read from the start of a text, however long or blank", () => {
    expect(growthRatio(blank, 20_000, 160_000)).toBeLessThan(24);
  }, 60_000);
});

/** `size` empty artboards with a fill, whose name depends on having no children. */
const filled = (size: number): Document => {
  const ids = Array.from({ length: size }, (_, i) => `n${i}`);
  const styles = { "background-color": "red" };
  const node = { type: "Frame", tag: "div", styles, hidden: false, locked: false };
  return {
    nodes: Object.fromEntries(ids.map((id) => [id, node])),
    relations: Object.fromEntries(ids.map((id) => [id, { parent: "page", sortKey: id }])),
  } as unknown as Document;
};

describe("nodeNamer: the names of many nodes of one document", () => {
  test("gives what `nodeNameIn` gives", () => {
    const { w, ids } = imported(
      `<div style="background-color: red"></div><div style="background-color: red"><p>Hi</p></div>`,
    );
    const nameOf = nodeNamer(w.doc);
    expect(ids.map(nameOf)).toEqual(["Rectangle", "Frame", "Hi"]);
    expect(ids.map(nameOf)).toEqual(ids.map((id) => nodeNameIn(w.doc, id)));
  });

  test("its cost grows with the document, not with its square", () => {
    const docs = new Map([2_000, 16_000].map((size) => [size, filled(size)]));
    const nameAll = (size: number) => {
      const doc = docs.get(size) as Document;
      Object.keys(doc.nodes).forEach(nodeNamer(doc));
    };
    expect(growthRatio(nameAll, 2_000, 16_000)).toBeLessThan(24);
  }, 60_000);
});

describe("a name given, or not (#170)", () => {
  test("a derived name follows each change; nothing is stored", () => {
    const { w, ids } = imported(`<div style="background-color: red"></div><p>Old</p>`);
    const [box, text] = ids as [NodeId, NodeId];
    w.ok("setText", { nodeId: text, text: "New" });
    expect(nodeNameIn(w.doc, text)).toBe("New");
    w.ok("setTag", { nodeId: box, tag: "section" });
    expect(nodeNameIn(w.doc, box)).toBe("Section");
    w.ok("setTag", { nodeId: box, tag: "div" });
    expect(nodeNameIn(w.doc, box)).toBe("Rectangle");
    w.ok("moveNodes", { nodeIds: [text], parent: box });
    expect(nodeNameIn(w.doc, box)).toBe("Frame");
    expect(serializeDocument(w.doc)).not.toContain(`"name": "New"`);
    expect([box, text].some((id) => Object.hasOwn(w.doc.nodes[id] as Node, "name"))).toBe(false);
  });

  test("a Text renamed then edited keeps its name, and undoing the rename derives it again", () => {
    const { w, ids } = imported(`<p>Old</p>`);
    const id = ids[0] as NodeId;
    const session = createSession({ document: w.doc, sessionSuffix: "n" });
    const author = { kind: "human" as const };
    const run = (name: string, input: unknown, time: number) =>
      expect(session.execute(name, input, { author, time }).ok).toBe(true);
    run("setNodeProps", { nodeIds: [id], name: "Price" }, 10_000);
    run("setText", { nodeId: id, text: "New" }, 20_000);
    expect(nodeNameIn(session.document, id)).toBe("Price");
    run("setNodeProps", { nodeIds: [id], name: "Amount" }, 30_000);
    expect(nodeNameIn(session.document, id)).toBe("Amount");
    session.undo();
    expect(nodeNameIn(session.document, id)).toBe("Price");
    session.undo();
    session.undo();
    expect(nodeNameIn(session.document, id)).toBe("Old");
    expect(Object.hasOwn(session.document.nodes[id] as Node, "name")).toBe(false);
    session.redo();
    expect(nodeNameIn(session.document, id)).toBe("Price");
  });

  test("a name given equal to the derived one is a choice: it stays", () => {
    const { w, ids } = imported(`<p>Old</p>`);
    const id = ids[0] as NodeId;
    w.ok("setNodeProps", { nodeIds: [id], name: "Old" });
    w.ok("setText", { nodeId: id, text: "New" });
    expect(nodeNameIn(w.doc, id)).toBe("Old");
    // Hiding a node names nothing.
    const other = imported(`<p>Old</p>`);
    other.w.ok("setNodeProps", { nodeIds: other.ids, hidden: true });
    expect(other.w.doc.nodes[other.ids[0] as NodeId]?.name).toBeUndefined();
  });

  test("a copy of a node with no name has none; a variant is named after what is shown", () => {
    const w = workspace();
    const board = w.ok<{ nodeIds: NodeId[] }>("insertHtml", {
      parent: w.page(),
      html: `<section><p>Hi</p></section>`,
    }).output.nodeIds[0] as NodeId;
    const { nodeIds } = w.ok<{ nodeIds: NodeId[] }>("duplicateNodes", { nodeIds: [board] }).output;
    expect(w.doc.nodes[nodeIds[0] as NodeId]?.name).toBeUndefined();
    const variants = w.ok<{ nodeIds: NodeId[] }>("createVariants", { artboardId: board, count: 1 });
    expect(w.doc.nodes[variants.output.nodeIds[0] as NodeId]?.name).toBe("Section · Variant 1");
  });

  test("reads give the name shown, with `named: false` only when it is derived", () => {
    const { w, board } = imported(`<p>Hi</p><p data-od-name="Lead">Yo</p>`);
    const tree = summarizeTree(w.doc, board, 1);
    if (!tree.ok || !("node" in tree)) throw new Error("no tree");
    expect(tree.node.children?.map(({ name, named }) => [name, named])).toEqual([
      ["Hi", false],
      ["Lead", undefined],
    ]);
    const [first, second] = getDescendants(w.doc, board) as [NodeId, NodeId];
    expect(describeNode(w.doc, first)).toMatchObject({ node: { name: "Hi", named: false } });
    const named = describeNode(w.doc, second);
    expect(named.ok && Object.hasOwn(named.node, "named")).toBe(false);
  });

  test("the HTML round trip keeps a name given, `Frame` included, and a derived one derived", () => {
    const { w, nodeIds } = imported(
      `<section><div data-od-name="Frame"><p>Hi</p></div><div></div><svg><title>X</title></svg>` +
        `<img src="${ASSETS[0]}"></section>`,
    );
    const first = exportHtml(w.doc, nodeIds[0] as NodeId);
    if (!first.ok) throw new Error(first.message);
    expect(first.html.match(/data-od-name="[^"]*"/g)).toEqual([`data-od-name="Frame"`]);
    const again = imported(first.html);
    const given = again.ids.map((id) => again.w.doc.nodes[id]?.name);
    expect(given).toEqual([undefined, "Frame", undefined, undefined, undefined, undefined]);
    expect(exportHtml(again.w.doc, again.nodeIds[0] as NodeId)).toEqual(first);
  });
});

describe("11 → 12: the names an import gave are dropped (#170)", () => {
  test("the name of the type", () => {
    const html = `<div><p>Hi</p><svg></svg><img src="${ASSETS[0]}"></div>`;
    expect(migrated(html, ["Frame", "Text", "Svg", "Image"])).toEqual(Array(4).fill(undefined));
  });

  test("what #129 named it after: its text, its tag, its first text", () => {
    const long = "The quick brown fox jumps over the lazy dog";
    expect(
      migrated(`<section><div><span> </span><p>${long}</p></div><p>One<br>Two</p></section>`, [
        "Section",
        "The quick brown fox jumps over the lazy…",
        undefined,
        "The quick brown fox jumps over the lazy…",
        "One Two",
      ]).slice(0, 2),
    ).toEqual([undefined, undefined]);
    expect(migrated(`<p>One<br>Two</p>`, ["One Two"])).toEqual([undefined]);
  });

  test("a name chosen, or left behind by a text edited since, stays", () => {
    expect(
      migrated(`<section><p>Premium</p></section><div><p>x</p></div><div></div>`, [
        "Hero",
        "Pro",
        "Section",
        "Text",
        "Text",
      ]),
    ).toEqual(["Hero", "Pro", "Section", undefined, "Text"]);
  });

  test("an artboard keeps a name equal to its first words, not the name of its type", () => {
    for (const [name, kept] of [
      ["Settings", "Settings"],
      ["Frame", undefined],
    ] as const) {
      const { file, board } = older(`<h1>Settings</h1>`, ["Settings"], name);
      const opened = openDocument(JSON.stringify(file));
      if (!opened.ok) throw new Error(opened.message);
      expect(opened.document.nodes[board]?.name).toBe(kept);
    }
  });

  test("any other top-level node is no artboard: it loses what its text or its tag gave", () => {
    const w = workspace();
    const { nodeIds } = w.ok<{ nodeIds: NodeId[] }>("insertHtml", {
      parent: w.page(),
      html: `<p>Old</p><header></header><span><em>Hi</em> <i>x</i></span>`,
    }).output;
    const file = { ...structuredClone(w.doc), schema: 11 };
    for (const [i, name] of ["Old", "Header", "Hi x"].entries()) {
      (file.nodes[nodeIds[i] as NodeId] as Node).name = name;
    }
    const opened = openDocument(JSON.stringify(file));
    if (!opened.ok) throw new Error(opened.message);
    expect(nodeIds.map((id) => opened.document.nodes[id]?.name)).toEqual(Array(3).fill(undefined));
  });

  test("before schema 9 an import only gave the type's name: any other was chosen", () => {
    const html = `<section><div><p>Amount</p></div><p>Send</p><p>x</p></section>`;
    const given = ["Section", "Amount", "Amount", "Send", "Text"];
    for (const [schema, kept] of [
      [8, ["Section", "Amount", "Amount", "Send", undefined]],
      [9, Array(5).fill(undefined)],
    ] as const) {
      const { file, ids } = older(html, given);
      const opened = openDocument(JSON.stringify({ ...file, schema }));
      if (!opened.ok) throw new Error(opened.message);
      expect(ids.map((id) => opened.document.nodes[id]?.name)).toEqual([...kept]);
    }
  });

  test("a malformed file is left for validation to refuse, a loop included", () => {
    const { file, board, ids } = older(`<div><p>Hi</p></div>`, ["Hi", "Hi"]);
    const page = getPages(file)[0] as string;
    const broken = (change: (copy: Loose) => void) => {
      const copy = structuredClone(file) as unknown as Loose;
      change(copy);
      expect(openDocument(JSON.stringify(copy))).toMatchObject({
        ok: false,
        reason: "invalid-document",
      });
    };
    broken((copy) => (copy.nodes = []));
    broken(
      (copy) => ((copy.nodes as Loose["relations"])[ids[1] as string] = { type: "Text", text: 1 }),
    );
    broken((copy) => (copy.relations[board] = { ...copy.relations[board], sortKey: 1 }));
    broken((copy) => (copy.relations[board] = { ...copy.relations[board], parent: ids[0] }));
    broken((copy) => {
      const nodes = copy.nodes as Loose["relations"];
      nodes[page] = nodes[board] as Record<string, unknown>;
      copy.relations[page] = { parent: page, sortKey: "a1", position: { x: 0, y: 0 } };
    });
  });
});
