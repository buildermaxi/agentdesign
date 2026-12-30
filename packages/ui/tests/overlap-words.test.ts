// What is said of a change that someone else's stands against (#110), and where its card goes.

import {
  createDocument,
  type Document,
  type Overlap,
  type Patch,
  type SyncDraft,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import { cardPlace } from "../src/layer-card.ts";
import { overlapText, versionsOf } from "../src/overlap-words.ts";
import { editor } from "./helpers.ts";

function design() {
  const made = editor(createDocument());
  const { pageId } = made.execute("createPage", { name: "Home" }).output;
  const board = made.execute("createArtboard", { pageId, name: "Cart", width: 10, height: 10 })
    .output.nodeId!;
  const text = (words: string) =>
    made.execute("createNode", { parent: board, type: "Text", tag: "p", text: words }).output
      .nodeId!;
  return { doc: made.doc as Document, page: pageId!, board, first: text("One"), last: text("Two") };
}

const over = (more: Partial<Overlap>): Overlap => ({
  by: { kind: "agent", id: "claude" },
  clashes: true,
  state: "differs",
  changes: [],
  nodes: [],
  lost: null,
  both: null,
  ...more,
});

const draft = (reason: SyncDraft["refusal"]["reason"] = "conflict"): SyncDraft => ({
  n: 1,
  operation: { kind: "edit", commands: [], ids: [] } as unknown as SyncDraft["operation"],
  refusal: { ok: false, reason, message: "No." },
});

const set = (path: Patch["path"], value: unknown) =>
  ({ op: "set", path, value }) as unknown as Patch;

describe("the sentence", () => {
  test("names who, and what in the words of the design", () => {
    const { doc, board, first, page } = design();
    const said = (overlap: Partial<Overlap>, reason?: SyncDraft["refusal"]["reason"]) =>
      overlapText(doc, { draft: draft(reason), overlap: over(overlap) });
    expect(said({ nodes: [board, first] })).toBe("You and claude both changed “Cart” and 1 more.");
    expect(said({ nodes: [board], by: { kind: "human" } as Overlap["by"] })).toBe(
      "You and someone else both changed “Cart”.",
    );
    expect(said({ nodes: [board], by: "self" })).toBe(
      "A change of yours to “Cart” was not made, and you have changed it again since.",
    );
    expect(said({ changes: [set(["pages", page, "name"], "Start")] })).toBe(
      "You and claude both changed the page “Home”.",
    );
    expect(said({ changes: [set(["meta", "notes"], "Calm")] })).toContain("the project notes");
    expect(said({ lost: { name: "One", within: "Cart" } })).toBe(
      "claude deleted “Cart”, with “One” in it, which you changed.",
    );
    expect(said({ lost: { name: "One", within: null }, by: null })).toBe(
      "Someone else deleted “One”, which you changed.",
    );
  });

  test("says that it may be there already, or that the file was read again, with nobody to name", () => {
    const { doc, board } = design();
    const said = (reason: SyncDraft["refusal"]["reason"]) =>
      overlapText(doc, { draft: draft(reason), overlap: over({ by: null, nodes: [board] }) });
    expect(said("uncertain")).toContain("never said whether it made your change to “Cart”");
    expect(said("expired-generation")).toContain("read again before your change to “Cart”");
  });
});

describe("the two versions", () => {
  test("of a text alone have no label; of several layers, each is named", () => {
    const { doc, first, last } = design();
    const text = set(["nodes", first, "text"], "Mine");
    expect(versionsOf(doc, over({ nodes: [first], changes: [text] }))).toEqual([
      { label: null, mine: "Mine", theirs: "One" },
    ]);
    const more = set(["nodes", last, "styles", "color"], "#ff0000");
    expect(versionsOf(doc, over({ nodes: [first, last], changes: [text, more] }))).toEqual([
      { label: "One, text", mine: "Mine", theirs: "One" },
      { label: "Two, color", mine: "#ff0000", theirs: "None" },
    ]);
  });

  test("of a place are said as the person sees them, once for a layer", () => {
    const { doc, board, first, page } = design();
    const relation = doc.relations[first]!;
    const changes = [
      set(["relations", first, "parent"], page),
      set(["relations", first, "position"], { x: 5, y: 7 }),
    ];
    expect(relation.parent).toBe(board);
    expect(versionsOf(doc, over({ nodes: [first], changes }))).toEqual([
      {
        label: "place",
        mine: expect.stringContaining("On the page"),
        theirs: "In “Cart”, place 1",
      },
      { label: "position", mine: "At 5, 7", theirs: "None" },
    ]);
  });

  test("of a layer hidden, deleted or emptied are words, never a raw value", () => {
    const { doc, first } = design();
    const changes = [
      set(["nodes", first, "hidden"], true),
      { op: "remove", path: ["nodes", first] } as Patch,
      set(["nodes", first, "text"], " "),
    ];
    expect(versionsOf(doc, over({ nodes: [first], changes }))).toEqual([
      { label: "Layer", mine: "Hidden", theirs: "Shown" },
      { label: "Layer", mine: "Deleted", theirs: "Still there, changed" },
      { label: null, mine: "(empty)", theirs: "One" },
    ]);
  });
});

describe("the card's place", () => {
  const area = { x: 0, y: 40, width: 400, height: 360 };
  const card = { width: 200, height: 100 };
  const at = (x: number, y: number, width: number, height: number) =>
    cardPlace({ x, y, width, height }, card, area);

  test("is under the layer, above it with no room there, and at the bottom with none at all", () => {
    expect(at(50, 100, 80, 40)).toEqual({ x: 50, y: 150 });
    expect(at(50, 260, 80, 40)).toEqual({ x: 50, y: 150 });
    expect(at(0, 0, 400, 500)).toEqual({ x: 10, y: 290 });
  });

  test("stays within the free canvas", () => {
    expect(at(-60, 100, 80, 40).x).toBe(10);
    expect(at(350, 100, 80, 40).x).toBe(190);
  });
});
