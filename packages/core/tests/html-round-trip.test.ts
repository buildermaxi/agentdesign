import { expect, test } from "bun:test";
import {
  createDocument,
  createIdGenerator,
  type Document,
  executeCommand,
  exportHtml,
  getChildren,
  getPages,
  type ImportedNode,
  importHtml,
  type NodeId,
} from "../src/index.ts";
import { EXAMPLE_TOKENS, generate, pickCommand, TOKEN_EXAMPLES } from "../src/testing.ts";
import { cloneDocument, cpuMs, seededRandom } from "./helpers.ts";

/** A subtree of `doc` in the shape `importHtml` returns: everything but IDs and sort keys. */
function subtree(doc: Document, id: NodeId): ImportedNode {
  const node = doc.nodes[id];
  if (node === undefined) throw new Error(`No node ${id}.`);
  const { type, name, tag, styles, hidden, locked } = node;
  const children = getChildren(doc, id).map((child) => subtree(doc, child));
  if (node.type === "Text") {
    const text = { type, name, tag, styles, hidden, locked, text: node.text, children };
    return node.ranges === undefined ? text : { ...text, ranges: node.ranges };
  }
  if (node.type === "Image")
    return { type, name, tag, styles, hidden, locked, src: node.src, children };
  if (node.type === "Svg")
    return { type, name, tag, styles, hidden, locked, markup: node.markup, children };
  return { type, name, tag, styles, hidden, locked, children };
}

const DOCUMENTS = 250;
// Comment commands take part of the picks and add no node: 82 steps build what 70 did before them.
const STEPS = 82;

test(`HTML round trip: ${DOCUMENTS} random documents, every artboard`, () => {
  const started = cpuMs();
  let artboards = 0;
  let nodes = 0;
  let images = 0;
  let svgs = 0;
  for (let seed = 1; seed <= DOCUMENTS; seed++) {
    const rng = seededRandom(seed);
    const doc = createDocument();
    const context = { ids: createIdGenerator("h") };
    for (let step = 0; step < STEPS; step++) {
      const name = pickCommand(rng);
      executeCommand(doc, name, generate(name, doc, rng), context);
    }

    for (const pageId of getPages(doc)) {
      for (const id of getChildren(doc, pageId)) {
        const exported = exportHtml(doc, id);
        if (!exported.ok) throw new Error(exported.message);
        const imported = importHtml(exported.html, doc.tokens);
        const where = `seed ${seed}, ${exported.html}`;
        expect(imported.diagnostics, where).toEqual([]);
        expect(imported.nodes, where).toEqual([subtree(doc, id)]);

        // Re-imported into a document, the subtree exports to the same HTML. On a page of its own:
        // the generators make artboards wide enough to leave no room on theirs (#117).
        const copy = cloneDocument(doc);
        const copyContext = { ids: createIdGenerator("r") };
        const page = executeCommand(copy, "createPage", { name: "Round trip" }, copyContext);
        if (!page.ok) throw new Error(page.message);
        const inserted = executeCommand(
          copy,
          "insertHtml",
          { parent: (page.output as { pageId: string }).pageId, html: exported.html },
          copyContext,
        );
        if (!inserted.ok) throw new Error(`${where}: ${inserted.message}`);
        const [copyId] = inserted.output.nodeIds;
        expect(exportHtml(copy, copyId as NodeId), where).toEqual(exported);

        artboards++;
        nodes += 1 + exported.html.split("data-od-type=").length - 2;
        images += exported.html.split('data-od-type="Image"').length - 1;
        svgs += exported.html.split('data-od-type="Svg"').length - 1;
      }
    }
  }
  // The generators build documents worth checking: several artboards each, some with subtrees.
  expect(artboards).toBeGreaterThan(DOCUMENTS * 3);
  expect(nodes).toBeGreaterThan(artboards * 2);
  expect(images).toBeGreaterThan(DOCUMENTS);
  expect(svgs).toBeGreaterThan(DOCUMENTS);
  // Under 10 seconds (#36), in CPU time: a busy machine stretches the wall clock many times over
  // (5 to 20 s seen beside other checks), the work much less (1.5 s alone, 3.5 s then).
  expect(cpuMs() - started).toBeLessThan(10_000);
});

test("HTML round trip: each accepted token form of #124 and #160, in var and resolved exports", () => {
  for (const { declaration, styles, diagnostics = [] } of TOKEN_EXAMPLES.accepted) {
    const doc = createDocument();
    doc.tokens = structuredClone(EXAMPLE_TOKENS) as Document["tokens"];
    const context = { ids: createIdGenerator("t") };
    const run = (name: string, input: unknown) => {
      const outcome = executeCommand(doc, name, input, context);
      if (!outcome.ok) throw new Error(`${declaration}: ${outcome.message}`);
      return outcome.output as Record<string, unknown>;
    };
    const { pageId } = run("createPage", { name: "Tokens" }) as { pageId: string };
    const { nodeId: board } = run("createArtboard", {
      pageId,
      name: "Board",
      width: 200,
      height: 200,
    }) as { nodeId: NodeId };
    const html = `<div style="${declaration}">x</div>`;
    const inserted = run("insertHtml", { parent: board, html }) as {
      nodeIds: NodeId[];
      diagnostics: { reason: string }[];
    };
    expect(
      inserted.diagnostics.map(({ reason }) => reason),
      declaration,
    ).toEqual([...diagnostics]);
    const [id] = inserted.nodeIds as [NodeId];
    expect(doc.nodes[id]?.styles, declaration).toEqual(styles);

    const exported = exportHtml(doc, id);
    if (!exported.ok) throw new Error(exported.message);
    const imported = importHtml(exported.html, doc.tokens);
    expect(imported.diagnostics, declaration).toEqual([]);
    expect(imported.nodes, declaration).toEqual([subtree(doc, id)]);

    // Resolved in each mode, each token is written as its value there, which reads back as such.
    for (const mode of doc.tokens.modes) {
      const resolved = exportHtml(doc, id, { tokens: "resolved", mode });
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.html, `${declaration} in ${mode}`).not.toContain("var(");
      expect(importHtml(resolved.html, doc.tokens).diagnostics, declaration).toEqual([]);
    }
  }
});
