// The editor checks of the smoke test, with real input events: the camera zooms at the cursor,
// clicks select through hit-testing on measured boxes at every zoom, a locked node is skipped, a
// click selects the node whose color shows by stacking level and visibility, the
// HUD draws where the nodes are, a pan or a zoom changes nothing outside the camera container but
// the zoom the toolbar shows, and
// frame times under a scripted zoom and pan on 2,000 nodes. Then what an agent sees and shows:
// `get_selection` and the working marks.

import { type Document, nodeNameIn } from "@opendesign/core";
import type { WebContents } from "electron";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  cameraState,
  check,
  live,
  menuAction,
  openedDocument,
  openFile,
  waitFor,
  waitForCamera,
  writeDocument,
} from "./harness.ts";
import { type Modifier, click, key, sendEvents } from "./input.ts";
import { connect, output } from "./mcp.ts";
import {
  FRAMES_SEEN,
  FRAMES_START,
  LAYER_ROWS,
  FRAMES_TAKE,
  MUTATIONS_START,
  MUTATIONS_TAKE,
  NEXT_FRAMES,
  NODE_RECTS,
} from "./scripts.ts";

/** The HUD's colors (`--od-ui-accent`, `--od-ui-agent` of `renderer.css`). */
const SELECTION_COLOR = [0x08, 0x65, 0xdc];
const WORKING_COLOR = [0x07, 0x55, 0xb6];
/** Color management may move a channel a little; nothing else on screen is near these colors. */
const COLOR_TOLERANCE = 40;

type Rect = [x: number, y: number, width: number, height: number];

/** The platform modifier: ⌘ on a Mac, Ctrl elsewhere. */
const PLATFORM: Modifier = process.platform === "darwin" ? "meta" : "control";

async function rects(running: RunningApp): Promise<Record<string, Rect>> {
  return (await running.page.executeJavaScript(NODE_RECTS)) as Record<string, Rect>;
}

async function rectOf(running: RunningApp, id: string): Promise<Rect> {
  const rect = (await rects(running))[id];
  assert(rect !== undefined, `${id} is not in the scene`);
  return rect;
}

function center([x, y, width, height]: Rect): [number, number] {
  return [Math.round(x + width / 2), Math.round(y + height / 2)];
}

async function move(contents: WebContents, [x, y]: readonly number[]): Promise<void> {
  await sendEvents(contents, [{ type: "mouseMove", x: x as number, y: y as number }]);
}

function wheel(
  contents: WebContents,
  [x, y]: readonly number[],
  deltaX: number,
  deltaY: number,
  modifiers: Modifier[] = [],
): void {
  contents.sendInputEvent({
    type: "mouseWheel",
    x: x as number,
    y: y as number,
    deltaX,
    deltaY,
    modifiers,
  });
}

async function selectionIs(running: RunningApp, expected: string[], what: string): Promise<void> {
  let last: unknown;
  try {
    await waitFor(what, async () => {
      const selection = await running.controller.host.selection();
      last = selection;
      return selection.ok && JSON.stringify(selection.nodeIds) === JSON.stringify(expected)
        ? true
        : undefined;
    });
  } catch {
    assertEqual(last, { ok: true, nodeIds: expected }, what);
  }
}

/** The colors of a row of the window's pixels, from `[x, y]` (DIP), `width` long. */
async function row(running: RunningApp, [x, y]: readonly number[], width: number) {
  await running.page.executeJavaScript(NEXT_FRAMES);
  const image = await running.page.capturePage({
    x: Math.round(x as number),
    y: Math.round(y as number),
    width,
    height: 1,
  });
  const { width: pixels } = image.getSize();
  // The capture is in device pixels: as many per DIP as the window's scale.
  const bitmap = image.toBitmap();
  return Array.from({ length: pixels }, (_, i) => [
    bitmap[i * 4 + 2] as number,
    bitmap[i * 4 + 1] as number,
    bitmap[i * 4] as number,
  ]);
}

function near(color: readonly number[], expected: readonly number[]): boolean {
  return color.every((value, i) => Math.abs(value - (expected[i] as number)) <= COLOR_TOLERANCE);
}

function percentile(values: readonly number[], p: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0;
}

function report(name: string, frames: readonly number[]): string {
  return (
    `${name}: ${frames.length} frames, p95 ${percentile(frames, 95).toFixed(1)} ms, ` +
    `max ${Math.max(...frames).toFixed(1)} ms`
  );
}

/** The input events of a gesture whose frames are timed, and the frames it must give. */
const GESTURE_EVENTS = 90;
const MIN_FRAMES = 30;
/** How many times that gesture is made at most. */
const MAX_GESTURES = 10;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function editorChecks(running: RunningApp, folder: string): Promise<void> {
  const contents = live(() => running.page);
  const names: Record<string, string> = {};
  const byName = (name: string) => {
    const id = names[name];
    assert(id !== undefined, `no node named ${name}`);
    return id;
  };
  const path = join(folder, "editor.opendesign");
  const nameAll = (doc: Document) => {
    for (const id of Object.keys(doc.nodes)) names[nodeNameIn(doc, id)] = id;
  };
  nameAll(
    await writeDocument(path, (exec) => {
      const { pageId } = exec("createPage", { name: "Editor" });
      const board = exec("createArtboard", { pageId, name: "Board", width: 400, height: 300 })
        .nodeId as string;
      exec("insertHtml", {
        parent: board,
        html:
          `<div data-od-name="Card" style="margin: 40px; width: 200px; height: 120px; ` +
          `background-color: #ff0000">` +
          `<div data-od-name="Inner" style="width: 80px; height: 40px; background-color: #00ff00"></div>` +
          `</div>` +
          `<div data-od-name="Locked" data-od-locked="true" style="margin-left: 40px; ` +
          `width: 100px; height: 60px; background-color: #0000ff"></div>`,
      });
      exec("createArtboard", { pageId, name: "Second", width: 160, height: 160 });
    }),
  );

  await check("a document opens fitted, at most at 100%, with nothing selected", async () => {
    assert(await openFile(running, path), "open was refused");
    nameAll(await openedDocument(running));
    const state = await waitForCamera(running, "fitted");
    assertEqual(state.zoom, 1, "a small document opens at 100%");
    assertEqual(await running.controller.host.selection(), { ok: true, nodeIds: [] }, "selection");
  });

  /** Zooms with the wheel at a point of the card, and checks that point stays under the cursor. */
  const zoomKeepsPoint = async (deltaY: number, label: string) => {
    const card = byName("Card");
    const before = await rectOf(running, card);
    const at: [number, number] = [
      Math.round(before[0] + before[2] * 0.3),
      Math.round(before[1] + before[3] * 0.4),
    ];
    const relative = [(at[0] - before[0]) / before[2], (at[1] - before[1]) / before[3]];
    const zoom = (await cameraState(running)).zoom;
    for (let i = 0; i < 3; i++) wheel(contents, at, 0, deltaY, ["control"]);
    await waitForCamera(running, `zoomed ${label}`, (state) => state.zoom !== zoom);
    const after = await rectOf(running, card);
    const moved = [
      after[0] + relative[0]! * after[2] - at[0],
      after[1] + relative[1]! * after[3] - at[1],
    ];
    // Rounded to the physical pixel at rest: at most half a pixel each way.
    assert(
      Math.abs(moved[0]!) <= 1 && Math.abs(moved[1]!) <= 1,
      `the point under the cursor moved (${label})`,
      { before, after, at, moved },
    );
    assert(Math.abs(after[2] / before[2] - 1) > 0.2, `the zoom barely changed (${label})`, {
      before,
      after,
    });
  };

  await check("zooming at a point keeps the node under the cursor under the cursor", async () => {
    await actualSize(running);
    await zoomKeepsPoint(120, "one way");
    await zoomKeepsPoint(-120, "the other way");
  });

  await check("a click at a node's center selects it, at every zoom level tested", async () => {
    const card = byName("Card");
    const board = byName("Board");
    const zooms: number[] = [];
    for (const [action, steps] of [
      ["zoom-to-100", 0],
      [null, 3],
      [null, 3],
      ["zoom-to-100", -3],
      [null, -3],
    ] as const) {
      if (action !== null) {
        menuAction(action);
        // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
        await waitForCamera(running, "at 100%", (state) => state.zoom === 1);
      }
      if (steps !== 0) {
        // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
        const target = center(await rectOf(running, card));
        // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
        const zoom = (await cameraState(running)).zoom;
        for (let i = 0; i < Math.abs(steps); i++) {
          wheel(contents, target, 0, steps > 0 ? 120 : -120, ["control"]);
        }
        // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
        await waitForCamera(running, "zoomed", (state) => state.zoom !== zoom);
      }
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      zooms.push((await cameraState(running)).zoom);
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      const rect = await rectOf(running, card);
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      await click(contents, center(rect));
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      await selectionIs(running, [card], `the card selected at ${zooms.at(-1)}`);
      // Escape twice: the artboard, then nothing.
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      await key(contents, "Escape");
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      await selectionIs(running, [board], "Escape selects the parent");
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      await key(contents, "Escape");
      // oxlint-disable-next-line no-await-in-loop -- each zoom level after the other
      await selectionIs(running, [], "Escape again clears");
    }
    assert(Math.max(...zooms) > 1.5 && Math.min(...zooms) < 0.7, "zoom levels tested", zooms);
    // The platform modifier selects the deepest node.
    await actualSize(running);
    await click(contents, center(await rectOf(running, byName("Inner"))), [PLATFORM]);
    await selectionIs(running, [byName("Inner")], "the modifier selects the deepest");
    await key(contents, "Escape");
    await key(contents, "Escape");
    await key(contents, "Escape");
    await selectionIs(running, [], "cleared");
  });

  await check("a locked node is skipped: the click reaches what is under it", async () => {
    await actualSize(running);
    await click(contents, center(await rectOf(running, byName("Locked"))));
    await selectionIs(running, [byName("Board")], "the artboard under the locked node");
    await key(contents, "Escape");
    await selectionIs(running, [], "cleared");
  });

  await check("the HUD's selection outline is where the node is, checked by pixel", async () => {
    await actualSize(running);
    const card = await rectOf(running, byName("Card"));
    const strip = (rect: Rect) => row(running, [rect[0] - 4, rect[1] + rect[3] / 2], 9);
    // The pointer away from the card: no hover outline either.
    await move(contents, [5, 5]);
    const before = await strip(card);
    assert(!before.some((color) => near(color, SELECTION_COLOR)), "an outline before", before);
    await click(contents, center(card));
    await selectionIs(running, [byName("Card")], "the card selected");
    await move(contents, [5, 5]);
    const after = await strip(card);
    assert(
      after.some((color) => near(color, SELECTION_COLOR)),
      "no outline on the edge",
      after,
    );
    // Inside the card, a few pixels from the edge, the card's own red.
    const inside = await row(running, [card[0] + 6, card[1] + card[3] / 2], 1);
    assertEqual(inside, [[255, 0, 0]], "the card's color inside its outline");
    await key(contents, "Escape");
    await key(contents, "Escape");
    await selectionIs(running, [], "cleared");
  });

  await check("a pan or a zoom changes nothing outside the camera but the zoom shown", async () => {
    await actualSize(running);
    // The panels are there, showing the page's layers: they must not change either.
    const layers = (await contents.executeJavaScript(LAYER_ROWS)) as unknown[];
    assert(layers.length > 0, "no layer rows to watch");
    const at = center(await rectOf(running, byName("Card")));
    await move(contents, at);
    await contents.executeJavaScript(NEXT_FRAMES);
    await contents.executeJavaScript(MUTATIONS_START);
    const start = await cameraState(running);
    for (let i = 0; i < 10; i++) wheel(contents, at, 15, 25);
    await waitForCamera(running, "panned", (state) => state.x !== start.x || state.y !== start.y);
    for (let i = 0; i < 6; i++) wheel(contents, at, 0, 120, ["control"]);
    await waitForCamera(running, "zoomed", (state) => state.zoom !== start.zoom);
    await contents.executeJavaScript(NEXT_FRAMES);
    assertEqual(await contents.executeJavaScript(MUTATIONS_TAKE), [], "mutations outside");
  });

  await check(
    "frame times of a scripted zoom and pan on 2,000 nodes (measured, not gated)",
    async () => {
      const big = join(folder, "two-thousand.opendesign");
      const cells = Array.from({ length: 1998 }, (_, i) =>
        i % 10 === 0
          ? `<p style="margin: 0; width: 48px; font-size: 9px">Cell ${i}</p>`
          : `<div style="width: 48px; height: 24px; background-color: #${(i * 2654435761).toString(16).slice(-6).padStart(6, "0")}"></div>`,
      ).join("");
      const doc = await writeDocument(big, (exec) => {
        const { pageId } = exec("createPage", { name: "Big" });
        const board = exec("createArtboard", { pageId, name: "Grid", width: 1440, height: 1200 })
          .nodeId as string;
        exec("insertHtml", {
          parent: board,
          html: `<div style="display: flex; flex-wrap: wrap; column-gap: 4px; row-gap: 4px; padding: 8px">${cells}</div>`,
        });
      });
      assert(Object.keys(doc.nodes).length >= 2000, "too few nodes", Object.keys(doc.nodes).length);
      assert(await openFile(running, big), "open was refused");
      await openedDocument(running);
      await waitForCamera(running, "fitted");
      const [width, height] = running.window.getContentSize() as [number, number];
      const at: [number, number] = [Math.round(width / 2), Math.round(height / 2)];
      await move(contents, at);
      const measure = async (send: (i: number) => void): Promise<number[]> => {
        await contents.executeJavaScript(FRAMES_START);
        const enough = async () =>
          ((await contents.executeJavaScript(FRAMES_SEEN)) as number) > MIN_FRAMES;
        // A busy machine paints fewer frames in the same time: the gesture goes on until enough
        // came (#52), and ends all the same if none do.
        // oxlint-disable-next-line no-await-in-loop -- asked once a gesture ended
        for (let round = 0; round < MAX_GESTURES && (round === 0 || !(await enough())); round++) {
          for (let i = 0; i < GESTURE_EVENTS; i++) {
            send(i);
            // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
            await sleep(16);
          }
        }
        await waitForCamera(running, "at rest");
        return (await contents.executeJavaScript(FRAMES_TAKE)) as number[];
      };
      const zoom = await measure((i) => wheel(contents, at, 0, i < 45 ? -40 : 40, ["control"]));
      const pan = await measure((i) => wheel(contents, at, i % 2 === 0 ? 30 : -10, 20));
      console.log(`      ${report("zoom", zoom)}\n      ${report("pan", pan)}`);
      assert(zoom.length > MIN_FRAMES && pan.length > MIN_FRAMES, "too few frames recorded", {
        zoom,
        pan,
      });
    },
  );

  await check(
    "a click selects the node whose color shows there, by stacking level and visibility (#240)",
    async () => {
      const file = join(folder, "stacking.opendesign");
      /** Each row: two 60 × 40 children overlapping, the second pulled up over the first. */
      /** An absolutely positioned child at the row's top left corner. */
      const corner = "position: absolute; top: 0; left: 0; margin-top: 0";
      const cases: [name: string, first: string, second: string, inside?: string, row?: string][] =
        [
          ["z-index", "position: relative; z-index: 10", "position: relative; z-index: 1"],
          ["hidden", "", "visibility: hidden"],
          ["transform", "transform: translate(0, 0)", ""],
          ["filter", "filter: blur(0px)", ""],
          ["opacity", "opacity: 0.9", ""],
          ["siblings", "", ""],
          ["visible-inside", "", "visibility: hidden", "visibility: visible"],
          // Red's clip-path keeps its left 20 px: the point is on blue.
          ["clip-path", "clip-path: inset(0 40px 0 0)", ""],
          ["calc", "position: relative; z-index: 1", "position: relative; z-index: calc(9 + 1)"],
          // An absolutely positioned child is no flex or grid item: it paints as `order: 0`.
          ...(["flex", "grid"] as const).map((display): (typeof cases)[number] => [
            `absolute-${display}`,
            `${corner}; order: 1`,
            corner,
            undefined,
            `display: ${display}`,
          ]),
        ];
      const colors: Record<string, number[]> = {
        red: [255, 0, 0],
        blue: [0, 0, 255],
        green: [0, 255, 0],
      };
      const child = (name: string, color: string, style: string, html = "") =>
        `<div data-od-name="${name} ${color}" style="width: 60px; height: 40px; ` +
        `background-color: rgb(${colors[color]!.join(", ")}); ${style}">${html}</div>`;
      const opened = await writeDocument(file, (exec) => {
        const { pageId } = exec("createPage", { name: "Stacking" });
        const board = exec("createArtboard", {
          pageId,
          name: "Stack",
          width: 200,
          height: 50 * cases.length,
          style: "display: block",
        }).nodeId as string;
        exec("insertHtml", {
          parent: board,
          html: cases
            .map(
              ([name, first, second, inside, style = ""]) =>
                `<div data-od-name="${name}" style="position: relative; width: 130px; height: 45px; ` +
                `margin-bottom: 5px; ${style}">` +
                child(name, "red", first) +
                child(
                  name,
                  "blue",
                  `margin-top: -40px; ${second}`,
                  inside === undefined ? "" : child(name, "green", inside),
                ) +
                `</div>`,
            )
            .join(""),
        });
      });
      nameAll(opened);
      assert(await openFile(running, file), "open was refused");
      await actualSize(running);
      await move(contents, [5, 5]);
      const shown: Record<string, string> = {};
      for (const [name] of cases) {
        // oxlint-disable-next-line no-await-in-loop -- one point after the other
        const [x, y] = await rectOf(running, byName(name));
        const at: [number, number] = [Math.round(x + 35), Math.round(y + 20)];
        // oxlint-disable-next-line no-await-in-loop -- one point after the other
        const [pixel] = await row(running, at, 1);
        const color = Object.keys(colors).find((each) => near(pixel!, colors[each]!));
        assert(color !== undefined, `no known color shows in row ${name}`, pixel);
        shown[name] = color;
        // oxlint-disable-next-line no-await-in-loop -- one point after the other
        await click(contents, at, [PLATFORM]);
        // oxlint-disable-next-line no-await-in-loop -- one point after the other
        await selectionIs(running, [byName(`${name} ${color}`)], `row ${name}: the ${color} node`);
      }
      // What Chromium paints, which the selection followed.
      assertEqual(
        shown,
        {
          "z-index": "red",
          hidden: "red",
          transform: "red",
          filter: "red",
          opacity: "red",
          siblings: "blue",
          "visible-inside": "green",
          "clip-path": "blue",
          calc: "blue",
          "absolute-flex": "blue",
          "absolute-grid": "blue",
        },
        "the colors shown",
      );
      // Up from the green node: its parent, its row, the artboard, then nothing.
      for (let i = 0; i < 4; i++) {
        // oxlint-disable-next-line no-await-in-loop -- one key after the other
        await key(contents, "Escape");
      }
      await selectionIs(running, [], "cleared");
    },
  );

  await check("get_selection returns what the user clicked, to an agent", async () => {
    assert(await openFile(running, path), "open was refused");
    nameAll(await openedDocument(running));
    await actualSize(running);
    const agent = await connect(running.server.running ? running.server.url : "", "smoke-agent");
    try {
      assertEqual(
        output(await agent.call("get_selection")),
        { nodes: [], file: running.controller.path },
        "nothing selected",
      );
      await click(contents, center(await rectOf(running, byName("Card"))));
      await selectionIs(running, [byName("Card")], "the card selected");
      const { nodes } = output<{ nodes: { id: string; name: string; type: string }[] }>(
        await agent.call("get_selection"),
      );
      assertEqual(
        nodes.map(({ id, name, type }) => ({ id, name, type })),
        [{ id: byName("Card"), name: "Card", type: "Frame" }],
        "the selection",
      );
    } finally {
      await agent.close();
    }
  });

  await check("Delete removes the selection; Undo brings it back unselected", async () => {
    const card = byName("Card");
    await selectionIs(running, [card], "the card still selected");
    const inDocument = async () => (await openedDocument(running)).nodes[card] !== undefined;
    await key(contents, "Delete");
    await waitFor("the card deleted", async () => ((await inDocument()) ? undefined : true));
    await selectionIs(running, [], "the deleted card left the selection");
    const undone = await running.controller.undo();
    assert(undone.ok, "undo failed", undone);
    assert(await inDocument(), "the card is not back");
    await selectionIs(running, [], "the card came back unselected");
  });

  await check(
    "an agent's working mark is drawn over its artboard's corner, then removed",
    async () => {
      const board = byName("Board");
      const rect = await rectOf(running, board);
      // Through the middle of the label, beside the artboard's name.
      const strip = () => row(running, [rect[0] + rect[2] - 150, rect[1] - 9 - 13], 150);
      /**
       * Waits for the mark to be drawn, or gone. The tool answers before the window's page has drawn
       * it: on a slow machine, a capture made at once is of the frame before (#225).
       */
      const markIs = async (drawn: boolean, what: string) => {
        let last: number[][] = [];
        try {
          await waitFor(what, async () => {
            last = await strip();
            return last.some((color) => near(color, WORKING_COLOR)) === drawn ? true : undefined;
          });
        } catch (error) {
          assert(false, error instanceof Error ? error.message : what, last);
        }
      };
      await move(contents, [5, 5]);
      assert(!(await strip()).some((color) => near(color, WORKING_COLOR)), "a mark before");
      const agent = await connect(running.server.running ? running.server.url : "", "smoke-agent");
      try {
        output(await agent.call("start_working_on_nodes", { nodeIds: [byName("Inner")] }));
        await markIs(true, "the mark to be drawn");
        output(await agent.call("finish_working_on_nodes"));
        await markIs(false, "the mark to be removed");
      } finally {
        await agent.close();
      }
    },
  );
}
