import { expect, test } from "bun:test";
import { getPages } from "@opendesign/core";
import { chance, generate, pick, pickCommand, seededRandom } from "@opendesign/core/testing";
import { createScene } from "../src/scene.ts";
import { describeScene, editor, HUMAN, page, sceneOn } from "./helpers.ts";

const SEQUENCES = 200;
const STEPS = 70;

/** Throws unless the incremental scene shows what a fresh scene of the same document shows. */
function expectSameAsFresh(
  s: ReturnType<typeof sceneOn>,
  fresh: ReturnType<typeof page>,
  where: string,
): void {
  const reference = createScene(fresh.container, s.doc);
  const shown = s.scene.shownPage();
  if (shown !== null) reference.showPage(shown);
  const mode = s.scene.shownMode();
  reference.showMode(mode);
  const expected =
    `shown ${reference.shownPage()} in ${reference.shownMode()}\n` + describeScene(fresh.container);
  reference.destroy();
  const actual = `shown ${shown} in ${mode}\n${describeScene(s.container)}`;
  if (actual !== expected) {
    throw new Error(`${where}:\n--- fresh\n${expected}\n--- incremental\n${actual}`);
  }
}

test(`${SEQUENCES} random sequences: after every step, the incremental scene equals a fresh one`, () => {
  // Half the sequences merge every command into one history entry until an undo or a redo: an
  // undo then reverts many moves in one change.
  const fresh = page();
  let changes = 0;
  let undos = 0;
  let redos = 0;
  let switches = 0;
  let modeSwitches = 0;
  let sourceChanges = 0;
  let markupChanges = 0;
  let images = 0;
  let svgs = 0;
  for (let seed = 1; seed <= SEQUENCES; seed++) {
    const rng = seededRandom(seed);
    const s = sceneOn(undefined, { merge: seed % 2 === 0 });
    let time = 0;
    for (let step = 0; step < STEPS; step++) {
      const roll = rng();
      if (roll < 0.1 && s.session.canUndo) {
        s.undo();
        undos++;
      } else if (roll < 0.16 && s.session.canRedo) {
        s.redo();
        redos++;
      } else if (roll < 0.2 && chance(rng, 0.5)) {
        const target = pick(rng, getPages(s.doc));
        if (target !== undefined) {
          s.scene.showPage(target);
          switches++;
        }
      } else if (roll < 0.23 && s.doc.tokens.modes.length > 1) {
        s.scene.showMode(pick(rng, s.doc.tokens.modes) as string);
        modeSwitches++;
      } else {
        const name = pickCommand(rng);
        const input = generate(name, s.doc, rng);
        const result = s.session.execute(name, input, { author: HUMAN, time: (time += 1000) });
        if (result.ok && result.patches.length > 0) {
          s.scene.applyPatches(result.patches);
          changes++;
          if (name === "setImageSource") sourceChanges++;
          if (name === "setSvg") markupChanges++;
        }
      }

      expectSameAsFresh(s, fresh, `seed ${seed}, step ${step}`);
      images += s.container.querySelectorAll("img").length;
      svgs += s.container.querySelectorAll("svg[data-od-id]").length;
    }
  }
  // The sequences exercise every kind of change, Image and Svg nodes included.
  expect(changes).toBeGreaterThan(2500);
  expect(undos).toBeGreaterThan(300);
  expect(redos).toBeGreaterThan(50);
  expect(switches).toBeGreaterThan(100);
  expect(modeSwitches).toBeGreaterThan(100);
  expect(sourceChanges).toBeGreaterThan(20);
  expect(images).toBeGreaterThan(1000);
  expect(markupChanges).toBeGreaterThan(20);
  expect(svgs).toBeGreaterThan(1000);
}, 60_000);

test(`${SEQUENCES} merged runs of moves among a few frames, undone and redone in one change each`, () => {
  // Few frames, nested at random: merged moves often reverse a nesting, which an undo then
  // reverses back in one change.
  const fresh = page();
  let undone = 0;
  for (let seed = 1; seed <= SEQUENCES; seed++) {
    const rng = seededRandom(seed);
    // The page is made outside the history, so no undo removes it.
    const setup = editor();
    const pageId = setup.execute("createPage", { name: "P" }).output.pageId!;
    const s = sceneOn(setup.session.document, { merge: true });
    const frames: string[] = [];
    for (let step = 0; step < STEPS; step++) {
      const roll = rng();
      const parent = chance(rng, 0.25) ? pageId : (pick(rng, frames) ?? pageId);
      if (roll < 0.15 && s.session.canUndo) {
        s.undo();
        undone++;
      } else if (roll < 0.22 && s.session.canRedo) {
        s.redo();
      } else if (frames.length < 6 && roll < 0.4) {
        frames.push(s.run("createNode", { parent, type: "Frame", tag: "div", name: "F" }).nodeId!);
      } else {
        const moved = pick(rng, frames);
        if (moved === undefined) continue;
        // A move into the frame's own subtree is refused: nothing changes.
        const result = s.session.execute(
          "moveNodes",
          { nodeIds: [moved], parent },
          { author: HUMAN, time: step },
        );
        if (result.ok && result.patches.length > 0) s.scene.applyPatches(result.patches);
      }
      // Frames an undo removed are gone from the document.
      for (let i = frames.length - 1; i >= 0; i--) {
        if (!Object.hasOwn(s.doc.nodes, frames[i]!)) frames.splice(i, 1);
      }
      expectSameAsFresh(s, fresh, `seed ${seed}, step ${step}`);
    }
  }
  expect(undone).toBeGreaterThan(200);
}, 60_000);
