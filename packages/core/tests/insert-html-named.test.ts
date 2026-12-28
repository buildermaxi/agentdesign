import { describe, expect, test } from "bun:test";
import { getChildren, MAX_NAMED_NODES, type NamedNode, type NodeId } from "../src/index.ts";
import { workspace } from "./helpers.ts";

type Workspace = ReturnType<typeof workspace>;
type Output = {
  nodeIds: NodeId[];
  named: NamedNode[];
  namedCut?: true;
  deleted?: NodeId[];
  diagnostics: { reason: string; tag: string; attribute?: string }[];
};

function setup() {
  const w = workspace();
  const page = w.page();
  const board = w.frame(page);
  return { w, page, board };
}

const insert = (w: Workspace, input: object) => w.ok<Output>("insertHtml", input).output;

/** The name the document holds for each listed ID: what `named` says must be true of it. */
function namesOf(w: Workspace, named: readonly NamedNode[]): string[] {
  return named.map(({ id }) => w.doc.nodes[id]?.name ?? "missing");
}

/** `count` Texts named `N0`, `N1`… */
const items = (count: number) =>
  Array.from({ length: count }, (_, i) => `<p data-od-name="N${i}">${i}</p>`).join("");

describe("insertHtml: named", () => {
  test("lists the nodes the HTML names, in document order, at any depth", () => {
    const { w, board } = setup();
    const output = insert(w, {
      parent: board,
      html:
        `<section data-od-name="Card"><div><h2 data-od-name="Title">Hi</h2></div>` +
        `<p>Body</p><img data-od-name="Photo" src="asset://${"a".repeat(64)}">` +
        `<svg data-od-name="Icon" viewBox="0 0 1 1"><path d="M0 0"/></svg></section>` +
        `<button data-od-name="Go">Go</button>`,
    });
    expect(output.named.map(({ name }) => name)).toEqual(["Card", "Title", "Photo", "Icon", "Go"]);
    expect(namesOf(w, output.named)).toEqual(["Card", "Title", "Photo", "Icon", "Go"]);
    const [card, go] = output.nodeIds;
    expect(output.named[0]?.id).toBe(card as NodeId);
    expect(output.named[4]?.id).toBe(go as NodeId);
    const title = getChildren(w.doc, getChildren(w.doc, card as NodeId)[0] as NodeId)[0];
    expect(output.named[1]?.id).toBe(title as NodeId);
    expect(output.namedCut).toBeUndefined();
  });

  test("nothing named: an empty list, unnamed nodes left out", () => {
    const { w, board } = setup();
    const output = insert(w, { parent: board, html: "<div><p>a</p><span>b</span></div>" });
    expect(output.named).toEqual([]);
  });

  test("duplicate names are each listed, with their own ID", () => {
    const { w, board } = setup();
    const output = insert(w, {
      parent: board,
      html: `<p data-od-name="Row">1</p><p data-od-name="Row">2</p><p data-od-name="Row">3</p>`,
    });
    expect(output.named).toEqual(output.nodeIds.map((id) => ({ id, name: "Row" })));
    expect(new Set(output.named.map(({ id }) => id)).size).toBe(3);
  });

  test("a name equal to the derived one is listed; a node with none is not", () => {
    const { w, board } = setup();
    const output = insert(w, {
      parent: board,
      html:
        `<div data-od-name="Frame"></div><div></div>` +
        `<p data-od-name="Hello">Hello</p><p>Hello</p>`,
    });
    const [framed, , texted] = output.nodeIds;
    expect(output.named).toEqual([
      { id: framed as NodeId, name: "Frame" },
      { id: texted as NodeId, name: "Hello" },
    ]);
    expect(output.nodeIds.map((id) => w.doc.nodes[id]?.name)).toEqual([
      "Frame",
      undefined,
      "Hello",
      undefined,
    ]);
  });

  test("an invalid name is not listed: the node has none, with a diagnostic", () => {
    const { w, board } = setup();
    const output = insert(w, {
      parent: board,
      html: `<div data-od-name=""></div><div data-od-name="a\u0001b"></div><div data-od-name="Ok"></div>`,
    });
    expect(output.named).toEqual([{ id: output.nodeIds[2] as NodeId, name: "Ok" }]);
    expect(output.diagnostics.filter(({ reason }) => reason === "invalid-name")).toHaveLength(2);
  });

  test("a dropped element is not listed, nor anything named inside it", () => {
    const { w, board } = setup();
    const output = insert(w, {
      parent: board,
      html:
        `<template data-od-name="T"><div data-od-name="In"></div></template>` +
        `<select data-od-name="S"></select>` +
        `<p><div data-od-name="Nested">x</div></p>` +
        `<img data-od-name="Remote" src="https://example.com/a.png">` +
        `<a data-od-name="Outer"><a data-od-name="Inner">x</a></a>` +
        `<div data-od-name="Kept"></div>`,
    });
    const names = output.named.map(({ name }) => name);
    for (const dropped of ["T", "In", "S", "Remote"]) expect(names).not.toContain(dropped);
    expect(names).toContain("Kept");
    // Every listed ID is a node of the document, under the name listed.
    expect(namesOf(w, output.named)).toEqual(names);
  });

  test("named inline formatting inside a text is a node of its own: listed", () => {
    const { w, board } = setup();
    const output = insert(w, {
      parent: board,
      html: `<p data-od-name="Para">Hello <b data-od-name="Bold">you</b> <i>there</i></p>`,
    });
    expect(output.named.map(({ name }) => name)).toEqual(["Para", "Bold"]);
    expect(namesOf(w, output.named)).toEqual(["Para", "Bold"]);
    expect(output.named[0]?.id).toBe(output.nodeIds[0] as NodeId);
  });

  test("replace: the replacement's named nodes, with the replaced node's deletion", () => {
    const { w, board } = setup();
    const [old] = insert(w, { parent: board, html: `<div data-od-name="Old"></div>` }).nodeIds;
    const output = insert(w, {
      replace: old,
      html: `<div data-od-name="New"><span data-od-name="Badge">1</span></div>`,
    });
    expect(output.deleted).toEqual([old as NodeId]);
    expect(output.named.map(({ name }) => name)).toEqual(["New", "Badge"]);
    expect(namesOf(w, output.named)).toEqual(["New", "Badge"]);
    expect(output.named[0]?.id).toBe(output.nodeIds[0] as NodeId);
  });

  test("a copy keeps its names unlisted; a name on the od-clone itself is listed", () => {
    const { w, board } = setup();
    const [card] = insert(w, {
      parent: board,
      html: `<div data-od-name="Card"><p data-od-name="Label">1</p></div>`,
    }).nodeIds;
    const output = insert(w, {
      parent: board,
      html:
        `<od-clone node="${card}"></od-clone>` +
        `<od-clone node="${card}" data-od-name="Card 2">2</od-clone>` +
        `<od-clone node="${card}" data-od-name=""></od-clone>` +
        `<div data-od-name="After"></div>`,
    });
    const [plain, renamed, invalid, after] = output.nodeIds;
    expect(output.named).toEqual([
      { id: renamed as NodeId, name: "Card 2" },
      { id: after as NodeId, name: "After" },
    ]);
    // The copies' nodes kept the source's names, all the same.
    expect(w.doc.nodes[plain as NodeId]?.name).toBe("Card");
    expect(w.doc.nodes[invalid as NodeId]?.name).toBe("Card");
    const label = getChildren(w.doc, renamed as NodeId)[0] as NodeId;
    expect(w.doc.nodes[label]?.name).toBe("Label");
  });

  test(`at most ${MAX_NAMED_NODES}, the first ones in document order, then namedCut`, () => {
    const { w, board } = setup();
    const exact = insert(w, { parent: board, html: items(MAX_NAMED_NODES) });
    expect(exact.named).toHaveLength(MAX_NAMED_NODES);
    expect(exact.namedCut).toBeUndefined();

    const over = insert(w, {
      parent: board,
      html: `<div>${items(MAX_NAMED_NODES + 1)}</div>`,
    });
    expect(over.named).toHaveLength(MAX_NAMED_NODES);
    expect(over.namedCut).toBe(true);
    expect(over.named.map(({ name }) => name)).toEqual(
      Array.from({ length: MAX_NAMED_NODES }, (_, i) => `N${i}`),
    );
    expect(namesOf(w, over.named)).toEqual(over.named.map(({ name }) => name));
  });
});
