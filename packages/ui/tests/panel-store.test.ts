import { expect, test } from "bun:test";
import { createDocument, type Patch } from "@opendesign/core";
import { generate, pickCommand, seededRandom } from "@opendesign/core/testing";
import { effect } from "@preact/signals";
import { createPanelStore } from "../src/panel-store.ts";
import { editor, HUMAN } from "./helpers.ts";

const SEQUENCES = 200;
// Comment commands take part of the picks, and most of theirs fail on a document with no comment:
// 65 steps make the renames that 45 did before them.
const STEPS = 65;

test(`${SEQUENCES} random sequences: after every step, the store equals one built from scratch`, () => {
  // Half the sequences merge every command into one history entry until an undo or a redo: an
  // undo then reverts many changes in one batch of patches.
  let changes = 0;
  let undos = 0;
  let redos = 0;
  let renames = 0;
  let moves = 0;
  let pageChanges = 0;
  for (let seed = 1; seed <= SEQUENCES; seed++) {
    const rng = seededRandom(seed);
    const { session } = editor(createDocument(), { merge: seed % 2 === 0 });
    const store = createPanelStore(session.document);
    let time = 0;
    for (let step = 0; step < STEPS; step++) {
      const roll = rng();
      let patches: Patch[] = [];
      if (roll < 0.1 && session.canUndo) {
        const result = session.undo();
        if (result.ok) patches = result.patches;
        undos++;
      } else if (roll < 0.16 && session.canRedo) {
        const result = session.redo();
        if (result.ok) patches = result.patches;
        redos++;
      } else {
        const name = pickCommand(rng);
        const input = generate(name, session.document, rng);
        const result = session.execute(name, input, { author: HUMAN, time: (time += 1000) });
        if (result.ok) {
          patches = result.patches;
          if (patches.length > 0) {
            changes++;
            if (name === "setNodeProps") renames++;
            if (name === "moveNodes") moves++;
            if (name.endsWith("Page")) pageChanges++;
          }
        }
      }
      store.applyPatches(patches);
      const expected = createPanelStore(session.document).describe();
      const actual = store.describe();
      if (actual !== expected) {
        throw new Error(
          `seed ${seed}, step ${step}:\n--- fresh\n${expected}\n--- store\n${actual}`,
        );
      }
    }
  }
  expect(changes).toBeGreaterThan(2500);
  expect(undos).toBeGreaterThan(300);
  expect(redos).toBeGreaterThan(50);
  expect(renames).toBeGreaterThan(50);
  expect(moves).toBeGreaterThan(50);
  expect(pageChanges).toBeGreaterThan(100);
}, 60_000);

test("a rename sets that node's fields and no other signal", () => {
  const { session, execute } = editor();
  const { pageId } = execute("createPage", { name: "P" }).output;
  const board = execute("createArtboard", { pageId, name: "A", width: 10, height: 10 }).output
    .nodeId!;
  const other = execute("createNode", { parent: board, type: "Frame", tag: "div", name: "B" })
    .output.nodeId!;
  const store = createPanelStore(session.document);
  const runs: string[] = [];
  const watch = (label: string, read: () => unknown) =>
    effect(() => {
      read();
      runs.push(label);
    });
  const stops = [
    watch("pages", () => store.pages.value),
    watch("board", () => store.fields(board)!.value),
    watch("other", () => store.fields(other)!.value),
    watch("page children", () => store.children(pageId!).value),
    watch("board children", () => store.children(board).value),
  ];
  runs.length = 0;
  store.applyPatches(execute("setNodeProps", { nodeIds: [other], name: "Renamed" }).patches);
  expect(runs).toEqual(["other"]);
  expect(store.fields(other)!.peek().name).toBe("Renamed");
  runs.length = 0;
  store.applyPatches(
    execute("setStyles", {
      nodeIds: [other],
      declarations: [{ property: "width", value: "4px" }],
    }).patches,
  );
  // Styles are not a node's fields: no layer row renders.
  expect(runs).toEqual([]);
  for (const stop of stops) stop();
});

test("a style change sets that node's styles and nothing else; a token change, the tokens", () => {
  const { session, execute } = editor();
  const { pageId } = execute("createPage", { name: "P" }).output;
  const board = execute("createArtboard", { pageId, name: "A", width: 10, height: 10 }).output
    .nodeId!;
  const other = execute("createNode", { parent: board, type: "Frame", tag: "div", name: "B" })
    .output.nodeId!;
  const store = createPanelStore(session.document);
  const runs: string[] = [];
  const watch = (label: string, read: () => unknown) =>
    effect(() => {
      read();
      runs.push(label);
    });
  const stops = [
    watch("board fields", () => store.fields(board)!.value),
    watch("other fields", () => store.fields(other)!.value),
    watch("board styles", () => store.styles(board)!.value),
    watch("other styles", () => store.styles(other)!.value),
    watch("tokens", () => store.tokens.value),
  ];
  runs.length = 0;
  store.applyPatches(
    execute("setStyles", {
      nodeIds: [other],
      declarations: [{ property: "width", value: "4px" }],
    }).patches,
  );
  expect(runs).toEqual(["other styles"]);
  expect(store.styles(other)!.peek()).toEqual({ width: "4px" });
  // The store's copy: the document changing in place later does not change what was read.
  const read = store.styles(other)!.peek();
  store.applyPatches(
    execute("setStyles", {
      nodeIds: [other],
      declarations: [{ property: "width", value: "8px" }],
    }).patches,
  );
  expect(read).toEqual({ width: "4px" });
  runs.length = 0;
  store.applyPatches(execute("setToken", { name: "--c", type: "color", value: "red" }).patches);
  expect(runs).toEqual(["tokens"]);
  expect(store.tokens.peek().items["--c"]).toEqual({ type: "color", values: { default: "red" } });
  for (const stop of stops) stop();
});
