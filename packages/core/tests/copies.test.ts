import { describe, expect, test } from "bun:test";
import {
  getChildren,
  getDescendants,
  MAX_NAMED_NODES,
  type NamedNode,
  type NodeCopy,
  type NodeId,
  nodeNameIn,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

type Output = { nodeIds: NodeId[]; named: NamedNode[]; copies: NodeCopy[]; namedCut?: true };
type Workspace = ReturnType<typeof workspace>;

const CARD =
  `<div data-od-name="Card"><div><p data-od-name="Value">12</p><p>a label</p></div>` +
  `<svg data-od-name="Icon" viewBox="0 0 1 1"><path d="M0 0"/></svg><button><p>Go</p></button></div>`;

function setup() {
  const w = workspace();
  const page = w.page();
  const board = w.frame(page);
  const { nodeIds, named } = insert(w, { parent: board, html: CARD });
  const ids = Object.fromEntries(named.map(({ id, name }) => [name, id])) as Record<
    "Card" | "Value" | "Icon",
    NodeId
  >;
  return { w, page, board, card: nodeIds[0] as NodeId, ids };
}

const insert = (w: Workspace, input: object) => w.ok<Output>("insertHtml", input).output;

/** Checks that each listed node is the copy of its source, inside its copy; returns the names. */
function namesOf(w: Workspace, copy: NodeCopy): string[] {
  const inside = new Set(getDescendants(w.doc, copy.id));
  return copy.named.map(({ sourceId, id }) => {
    expect(inside.has(id)).toBe(true);
    expect(id).not.toBe(sourceId);
    const name = w.doc.nodes[id]?.name;
    expect(name).toBe(w.doc.nodes[sourceId]?.name as string);
    return name ?? "not given";
  });
}

describe("duplicateNodes: copies", () => {
  test("gives where the named nodes inside went, in document order, not the default names", () => {
    const { w, card, ids } = setup();
    const { output } = w.ok<Output>("duplicateNodes", { nodeIds: [card, card] });
    expect(output.copies.map(({ sourceId, id }) => [sourceId, id]).toSorted()).toEqual(
      output.nodeIds.map((id) => [card, id]).toSorted(),
    );
    for (const copy of output.copies) {
      expect(namesOf(w, copy)).toEqual(["Value", "Icon"]);
      expect(copy.named.map(({ sourceId }) => sourceId)).toEqual([ids.Value, ids.Icon]);
    }
    expect(output.namedCut).toBeUndefined();
  });

  test("a copy with no named node inside is not listed", () => {
    const { w, board, ids } = setup();
    const { nodeIds } = insert(w, { parent: board, html: "<div><p>a</p></div>" });
    const { output } = w.ok<Output>("duplicateNodes", { nodeIds: [...nodeIds, ids.Value] });
    expect(output.copies).toEqual([]);
  });

  test("a node given the name it would have anyway counts; one whose text changed does not", () => {
    const { w, page } = setup();
    const board = w.frame(page);
    const named = w.text(board, "Hello");
    w.ok("setNodeProps", { nodeIds: [named], name: "Hello" });
    const edited = w.text(board, "Hello");
    w.ok("setText", { nodeId: edited, text: "Bye" });
    const { output } = w.ok<Output>("duplicateNodes", { nodeIds: [board] });
    expect(output.copies[0]?.named.map(({ sourceId }) => sourceId)).toEqual([named]);
  });

  test("a renamed node counts", () => {
    const { w, card } = setup();
    const label = getDescendants(w.doc, card).find((id) => nodeNameIn(w.doc, id) === "a label");
    w.ok("setNodeProps", { nodeIds: [label], name: "Label" });
    const { output } = w.ok<Output>("duplicateNodes", { nodeIds: [card] });
    expect(namesOf(w, output.copies[0] as NodeCopy)).toEqual(["Value", "Label", "Icon"]);
  });
});

test("createVariants: each variant gives its own copies of the named nodes", () => {
  const { w, board, card, ids } = setup();
  const { output } = w.ok<Output>("createVariants", { artboardId: board, count: 3 });
  expect(output.copies.map(({ id }) => id)).toEqual(output.nodeIds);
  for (const copy of output.copies) {
    expect(copy.sourceId).toBe(board);
    expect(namesOf(w, copy)).toEqual(["Card", "Value", "Icon"]);
    expect(copy.named.map(({ sourceId }) => sourceId)).toEqual([card, ids.Value, ids.Icon]);
  }
});

describe("insertHtml: copies", () => {
  test("each od-clone gives the named nodes it brought, wherever it is", () => {
    const { w, board, card, ids } = setup();
    const output = insert(w, {
      parent: board,
      html:
        `<section data-od-name="Row"><od-clone node="${card}"></od-clone>` +
        `<od-clone node="${card}" data-od-name="Second"></od-clone></section>`,
    });
    const row = output.nodeIds[0] as NodeId;
    expect(output.copies.map(({ id }) => id)).toEqual(getChildren(w.doc, row));
    expect(output.named.map(({ name }) => name)).toEqual(["Row", "Second"]);
    expect(output.named[1]?.id).toBe(output.copies[1]?.id as NodeId);
    for (const copy of output.copies) {
      expect(copy.sourceId).toBe(card);
      expect(namesOf(w, copy)).toEqual(["Value", "Icon"]);
      expect(copy.named[0]?.sourceId).toBe(ids.Value);
    }
  });

  test("a clone dropped, or with no named node inside, is not listed", () => {
    const { w, board, card, ids } = setup();
    const output = insert(w, {
      parent: board,
      html:
        `<p>x <od-clone node="${card}"></od-clone></p><od-clone node="nope"></od-clone>` +
        `<od-clone node="${ids.Value}"></od-clone>`,
    });
    expect(output.copies).toEqual([]);
  });

  test("a clone of what is replaced tells where it went", () => {
    const { w, card, ids } = setup();
    const { copies } = w.ok<Output>("insertHtml", {
      replace: card,
      html: `<section><od-clone node="${card}"></od-clone></section>`,
    }).output;
    expect(copies).toHaveLength(1);
    expect(copies[0]?.named.map(({ sourceId }) => sourceId)).toEqual([ids.Value, ids.Icon]);
    expect(copies[0]?.named.map(({ id }) => w.doc.nodes[id]?.name)).toEqual(["Value", "Icon"]);
  });
});

/** `count` named texts in a row. */
const rows = (count: number) =>
  `<div>${Array.from({ length: count }, (_, i) => `<p data-od-name="N${i}">${i}</p>`).join("")}</div>`;

/** How many named nodes an answer lists. */
const listed = ({ copies, named = [] }: Output) =>
  copies.reduce((total, copy) => total + copy.named.length, named.length);

describe("the bound", () => {
  test("counts every copy together, the first ones in document order", () => {
    const { w, page } = setup();
    const [board] = insert(w, { parent: page, html: rows(MAX_NAMED_NODES / 2) }).nodeIds;
    const two = w.ok<Output>("duplicateNodes", { nodeIds: [board, board] }).output;
    expect(listed(two)).toBe(MAX_NAMED_NODES);
    expect(two.namedCut).toBeUndefined();
    const three = w.ok<Output>("createVariants", { artboardId: board, count: 3 }).output;
    expect(listed(three)).toBe(MAX_NAMED_NODES);
    expect(three.namedCut).toBe(true);
    expect(three.copies.map(({ id }) => id)).toEqual(three.nodeIds.slice(0, 2));
  });

  test("is one for `named` and `copies`", () => {
    const { w, board } = setup();
    const half = MAX_NAMED_NODES / 2;
    const [source] = insert(w, { parent: board, html: rows(half) }).nodeIds;
    const clone = `<od-clone node="${source}"></od-clone>`;
    const full = insert(w, { parent: board, html: `${rows(half)}${clone}` });
    expect([full.named.length, full.copies[0]?.named.length]).toEqual([half, half]);
    expect(full.namedCut).toBeUndefined();
    const cut = insert(w, { parent: board, html: `${rows(half + 1)}${clone}` });
    expect([cut.named.length, cut.copies[0]?.named.length]).toEqual([half + 1, half - 1]);
    expect(cut.namedCut).toBe(true);
  });
});
