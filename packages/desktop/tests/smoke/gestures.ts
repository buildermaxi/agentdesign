// The gesture checks of the smoke test, with real input events over a fixture of every layout
// (row, column, wrap, nested, absolute): a resize lands on the box asked for, a reorder changes
// the DOM order as the document's, each gesture is one save, and no offset (`left`, `top`,
// `margin`) is ever written on a node in a flow.

import { type Document, getChildren, nodeNameIn } from "@opendesign/core";
import type { WebContents } from "electron";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  check,
  countChanges,
  live,
  openedDocument,
  openFile,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { type Modifier, click, sendEvents } from "./input.ts";
import { NEXT_FRAMES, NODE_RECTS } from "./scripts.ts";

type Rect = [x: number, y: number, width: number, height: number];

/** The platform modifier: ⌘ on a Mac, Ctrl elsewhere. It selects the deepest node, and stops snapping. */
const PLATFORM: Modifier = process.platform === "darwin" ? "meta" : "control";
/** How far a resized box may land from the box asked for. */
const BOX_TOLERANCE_PX = 0.5;
/** How long a save count must stay put to count as settled. */
const SETTLE_MS = 400;

/** The background of the fixture's `Col`. */
const COLUMN_COLOR = [0xdd, 0xdd, 0xdd];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function color(i: number): string {
  return `#${((i * 2654435761) >>> 8).toString(16).slice(-6).padStart(6, "0")}`;
}

function box(name: string, width: number, height: number, i: number): string {
  return (
    `<div data-od-name="${name}" style="width: ${width}px; height: ${height}px; ` +
    `background-color: ${color(i)}"></div>`
  );
}

/** Every layout the translation knows, side by side on one artboard. */
const FIXTURE_HTML =
  `<div data-od-name="Row" style="display: flex; column-gap: 10px; padding: 10px; width: 400px; background-color: #eeeeee">` +
  `${box("R1", 60, 40, 1)}${box("R2", 60, 40, 2)}${box("R3", 60, 40, 3)}</div>` +
  `<div data-od-name="Col" style="display: flex; flex-direction: column; row-gap: 8px; padding: 10px; width: 200px; background-color: #dddddd">` +
  // Wide enough for the label of a gap to leave their edge clear.
  `${box("C1", 120, 30, 4)}${box("C2", 120, 30, 5)}${box("C3", 120, 30, 6)}</div>` +
  `<div data-od-name="Wrap" style="display: flex; flex-wrap: wrap; gap: 6px; padding: 10px; width: 200px; background-color: #cccccc">` +
  `${[1, 2, 3, 4, 5].map((i) => box(`W${i}`, 50, 30, 6 + i)).join("")}</div>` +
  `<div data-od-name="Outer" style="display: flex; padding: 10px; background-color: #bbbbbb">` +
  `<div data-od-name="Mid" style="display: flex; flex-direction: column; padding: 8px; background-color: #aaaaaa">` +
  `${box("Leaf", 50, 50, 12)}</div></div>` +
  `<div data-od-name="Stage" style="position: relative; width: 300px; height: 120px; background-color: #999999">` +
  `<div data-od-name="Abs" style="position: absolute; left: 20px; top: 20px; width: 60px; height: 40px; background-color: #ff00ff"></div></div>`;

/** Layouts whose boxes alone do not tell the gaps: an auto margin in a wrapping row, a spanning cell. */
const BANDS_HTML =
  `<div data-od-name="Bar" style="display: flex; flex-wrap: wrap; gap: 10px; padding: 10px; width: 114px; background-color: #dddddd">` +
  `${box("Lead", 50, 30, 1)}<div data-od-name="Trailing" style="margin-left: auto; width: 50px; height: 30px; background-color: #336699"></div></div>` +
  `<div data-od-name="Grid" style="display: grid; grid-template-columns: 50px 50px; grid-template-rows: 20px 20px 20px; gap: 10px; padding: 10px; background-color: #dddddd">` +
  `<div data-od-name="Span" style="grid-row: 1 / span 3; background-color: #336699"></div>` +
  `${[1, 2, 3].map((i) => box(`G${i}`, 50, 20, i)).join("")}</div>`;

/**
 * The containers an absolute child is drawn through (#239): none, a scale up, a scale down, a
 * grid whose second column is the child's containing block, and none with the child set between
 * its two offsets by `justify-self`. Each holds a child anchored left and one anchored right
 * (`Aligned`: centered, and at the end), `<Kind>-L` and `<Kind>-R`, in parents of their own.
 */
const PLACED_KINDS = {
  Plain: "",
  Double: "transform-origin: 0 0; transform: scale(2); ",
  Half: "transform-origin: 0 0; transform: scale(0.5); ",
  Grid: "display: grid; grid-template-columns: 100px 100px; ",
  Aligned: "",
} as const;

const PLACED_HTML = Object.entries(PLACED_KINDS)
  .flatMap(([kind, parent], i) =>
    (["L", "R"] as const).map((side, j) => {
      const top = [10, 110, 290, 350, 440][i]! + j * ([45, 90, 25, 45, 45][i] as number);
      const anchor =
        kind === "Aligned"
          ? `left: 0px; right: 0px; justify-self: ${side === "L" ? "center" : "end"}`
          : side === "L"
            ? "left: 40px"
            : "right: 30px";
      const cell = kind === "Grid" ? "grid-column: 2; " : "";
      return (
        `<div data-od-name="${kind}-${side}-parent" style="position: absolute; left: 45px; top: ${top}px; ` +
        `width: 210px; height: 40px; ${parent}background-color: #eeeeee">` +
        `<div data-od-name="${kind}-${side}" style="position: absolute; ${cell}${anchor}; ` +
        `top: 3px; width: 50px; height: 35px; background-color: #3355ff"></div></div>`
      );
    }),
  )
  .join("");

export async function gestureChecks(running: RunningApp, folder: string): Promise<void> {
  const contents = live(() => running.page);
  const names: Record<string, string> = {};
  const byName = (name: string) => {
    const id = names[name];
    assert(id !== undefined, `no node named ${name}`);
    return id;
  };
  const nameAll = (doc: Document) => {
    for (const id of Object.keys(doc.nodes)) names[nodeNameIn(doc, id)] = id;
  };
  const path = join(folder, "layouts.opendesign");
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Layouts" });
    const board = exec("createArtboard", { pageId, name: "Board", width: 640, height: 560 })
      .nodeId as string;
    exec("insertHtml", { parent: board, html: FIXTURE_HTML });
  });

  const saves = countChanges();

  const rects = async (): Promise<Record<string, Rect>> => {
    await contents.executeJavaScript(NEXT_FRAMES);
    return (await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>;
  };
  const rectOf = async (name: string): Promise<Rect> => {
    const rect = (await rects())[byName(name)];
    assert(rect !== undefined, `${name} is not in the scene`);
    return rect;
  };
  const selected = async (): Promise<string[]> => {
    const selection = await running.controller.host.selection();
    return selection.ok ? selection.nodeIds : [];
  };
  /** Selects node `name` alone, with a platform click (the deepest node), then waits for it. */
  const select = async (name: string) => {
    const [x, y, width, height] = await rectOf(name);
    await click(contents, [x + width / 2, y + height / 2], [PLATFORM]);
    await waitFor(`${name} selected`, async () =>
      JSON.stringify(await selected()) === JSON.stringify([byName(name)]) ? true : undefined,
    );
  };
  /** Runs a gesture and checks it saved exactly once. */
  const oneSave = async (what: string, gesture: () => Promise<void>) => {
    const before = saves.count;
    await gesture();
    await waitFor(`the save of ${what}`, async () => (saves.count > before ? true : undefined));
    await sleep(SETTLE_MS);
    assertEqual(saves.count - before, 1, `saves of ${what}`);
  };
  const doc = () => openedDocument(running);

  try {
    await check("a layout fixture opens: row, column, wrap, nested and absolute", async () => {
      assert(await openFile(running, path), "open was refused");
      nameAll(await doc());
      await actualSize(running);
      const [width, height] = running.window.getContentSize() as [number, number];
      const all = await rects();
      for (const name of ["R3", "C3", "W5", "Leaf", "Abs"]) {
        const [x, y, w, h] = all[byName(name)] ?? [-1, -1, 0, 0];
        assert(x >= 0 && y >= 0 && x + w <= width && y + h <= height, `${name} is off screen`, {
          rect: all[byName(name)],
          width,
          height,
        });
      }
    });

    await check(
      "a resize from the corner handle lands on the box asked for, within 0.5 px, in every layout",
      async () => {
        for (const name of ["R2", "C2", "W3", "Leaf", "Abs"]) {
          // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
          await select(name);
          // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
          const [x, y, width, height] = await rectOf(name);
          const target: Rect = [x, y, width + 24, height + 16];
          // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
          await oneSave(`the resize of ${name}`, async () =>
            drag(contents, [x + width, y + height], [x + width + 24, y + height + 16], [PLATFORM]),
          );
          // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
          const after = await rectOf(name);
          assert(
            after.every((value, i) => Math.abs(value - target[i]!) <= BOX_TOLERANCE_PX),
            `${name} did not land on the box asked for`,
            { after, target },
          );
        }
      },
    );

    await check("a drag reorders a row and a column: the DOM order is the document's", async () => {
      await select("R1");
      const r1 = await rectOf("R1");
      const r3 = await rectOf("R3");
      await oneSave("the reorder of R1", async () =>
        drag(contents, center(r1), [r3[0] + r3[2] + 8, r3[1] + r3[3] / 2]),
      );
      await select("C3");
      const c3 = await rectOf("C3");
      const c1 = await rectOf("C1");
      await oneSave("the reorder of C3", async () =>
        drag(contents, center(c3), [c1[0] + c1[2] / 2, c1[1] + 4]),
      );
      const document = await doc();
      const childNames = (name: string) =>
        getChildren(document, byName(name)).map((id) => document.nodes[id]?.name);
      assertEqual(childNames("Row"), ["R2", "R3", "R1"], "the row's order");
      assertEqual(childNames("Col"), ["C3", "C1", "C2"], "the column's order");
      const domOrder = (await contents.executeJavaScript(
        `["${byName("Row")}", "${byName("Col")}"].map((id) => Array.from(
          document.querySelector('[data-od-id="' + id + '"]').children,
          (child) => child.dataset.odId))`,
      )) as string[][];
      assertEqual(
        domOrder,
        [getChildren(document, byName("Row")), getChildren(document, byName("Col"))],
        "the DOM order",
      );
    });

    await check("a drag moves an absolute node by its offsets, to the pixel", async () => {
      await select("Abs");
      const before = await rectOf("Abs");
      await oneSave("the move of Abs", async () =>
        drag(
          contents,
          center(before),
          [center(before)[0] + 40, center(before)[1] + 30],
          [PLATFORM],
        ),
      );
      const after = await rectOf("Abs");
      assert(
        Math.abs(after[0] - before[0] - 40) <= BOX_TOLERANCE_PX &&
          Math.abs(after[1] - before[1] - 30) <= BOX_TOLERANCE_PX,
        "Abs did not move by the drag",
        { before, after },
      );
    });

    await check(
      "a drag moves an artboard's position; Escape cancels one with no save",
      async () => {
        const board = byName("Board");
        const start = (await doc()).relations[board]?.position;
        await rectOf("Board");
        // A press on the artboard's own padding area: the artboard, outermost.
        const [x, y] = await rectOf("Board");
        await click(contents, [x + 630, y + 550]);
        await waitFor("the artboard selected", async () =>
          JSON.stringify(await selected()) === JSON.stringify([board]) ? true : undefined,
        );
        await oneSave("the move of the artboard", async () =>
          drag(contents, [x + 620, y + 540], [x + 570, y + 520], [PLATFORM]),
        );
        assertEqual(
          (await doc()).relations[board]?.position,
          { x: (start?.x ?? 0) - 50, y: (start?.y ?? 0) - 20 },
          "the artboard's position",
        );
        const before = saves.count;
        const [x2, y2] = await rectOf("Board");
        const at: [number, number] = [x2 + 620, y2 + 540];
        await sendEvents(contents, [
          { type: "mouseMove", x: at[0], y: at[1] },
          {
            type: "mouseDown",
            x: at[0],
            y: at[1],
            button: "left",
            clickCount: 1,
          },
        ]);
        for (let i = 1; i <= 5; i++) {
          // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
          await sendEvents(contents, [
            {
              type: "mouseMove",
              x: at[0] + i * 10,
              y: at[1],
              modifiers: ["leftbuttondown"],
            },
          ]);
        }
        await sendEvents(contents, [{ type: "keyDown", keyCode: "Escape" }]);
        await sendEvents(contents, [{ type: "keyUp", keyCode: "Escape" }]);
        await sendEvents(contents, [
          {
            type: "mouseUp",
            x: at[0] + 50,
            y: at[1],
            button: "left",
            clickCount: 1,
          },
        ]);
        await sleep(SETTLE_MS);
        assertEqual(saves.count, before, "saves of a cancelled drag");
        assertEqual(
          (await doc()).relations[board]?.position,
          { x: (start?.x ?? 0) - 50, y: (start?.y ?? 0) - 20 },
          "the artboard's position after Escape",
        );
      },
    );

    await check("the band of a gap follows its items as they are dragged, by pixel", async () => {
      // The column's own area, right of its items: the column is selected, not an item.
      const [x, y, width, height] = await rectOf("Col");
      await click(contents, [x + width - 4, y + height / 2], [PLATFORM]);
      await waitFor("Col selected", async () =>
        JSON.stringify(await selected()) === JSON.stringify([byName("Col")]) ? true : undefined,
      );
      const [upper, lower] = getChildren(await doc(), byName("Col"));
      assert(upper !== undefined && lower !== undefined, "Col has no two items");
      const items = async () => {
        const all = await rects();
        return { above: all[upper] as Rect, below: all[lower] as Rect };
      };
      const start = await items();
      const startGap = start.below[1] - start.above[1] - start.above[3];
      const from = [start.above[0] + 2, Math.round(start.below[1] - startGap / 2)] as const;
      const press = { x: from[0], button: "left", clickCount: 1 } as const;
      await sendEvents(contents, [
        { type: "mouseMove", x: from[0], y: from[1] },
        { type: "mouseDown", y: from[1], ...press },
      ]);
      let to = from[1];
      try {
        for (const gap of [24, 12, 0]) {
          to = from[1] + gap - startGap;
          // oxlint-disable-next-line no-await-in-loop -- one step after the other
          await sendEvents(contents, [
            { type: "mouseMove", x: from[0], y: to, modifiers: ["leftbuttondown"] },
          ]);
          // oxlint-disable-next-line no-await-in-loop -- one step after the other
          const { above, below } = await items();
          const end = above[1] + above[3];
          assert(Math.abs(below[1] - end - gap) <= BOX_TOLERANCE_PX, `the gap is not ${gap}`);
          // Left of the label: through the item above, the gap and the item below.
          // oxlint-disable-next-line no-await-in-loop -- one step after the other
          const pixels = await column(contents, from[0], end - 10, gap + 20);
          const at = (offset: number) => pixels[10 + offset] as number[];
          const context = { gap, pixels };
          const aboveItem = at(-9);
          const belowItem = at(gap + 8);
          // At 0, a strip of 6 px over both edges; else the gap, whole, and nothing of the items.
          const strip = gap === 0;
          assert(differ(aboveItem, at(-2)) === strip, "the edge of the item above", context);
          assert(differ(belowItem, at(gap + 1)) === strip, "the edge of the item below", context);
          assert(!differ(aboveItem, at(-5)), "the band is over the item above", context);
          assert(!differ(belowItem, at(gap + 4)), "the band is over the item below", context);
          for (const offset of strip ? [] : [1, gap / 2, gap - 2]) {
            assert(differ(at(offset), COLUMN_COLOR), "the band is not over the gap", context);
          }
        }
      } finally {
        await sendEvents(contents, [{ type: "mouseUp", y: to, ...press }]);
      }
      assertEqual((await doc()).nodes[byName("Col")]?.styles["row-gap"], "0px", "the row gap");
    });

    await check("no gesture wrote an offset on a node in a flow", async () => {
      const document = await doc();
      for (const name of [
        "Row",
        "R1",
        "R2",
        "R3",
        "Col",
        "C1",
        "C2",
        "C3",
        "Wrap",
        "W3",
        "Outer",
        "Mid",
        "Leaf",
      ]) {
        const styles = document.nodes[byName(name)]?.styles ?? {};
        const offsets = Object.keys(styles).filter(
          (property) =>
            property === "left" ||
            property === "top" ||
            property === "right" ||
            property === "bottom" ||
            property === "position" ||
            property.startsWith("margin") ||
            property.startsWith("inset"),
        );
        assertEqual(offsets, [], `offsets on ${name}`);
      }
    });

    await check(
      "a band is only over a gap: an auto margin that wraps, a cell that spans",
      async () => {
        const bands = join(folder, "bands.opendesign");
        await writeDocument(bands, (exec) => {
          const { pageId } = exec("createPage", { name: "Bands" });
          const board = exec("createArtboard", { pageId, name: "Board", width: 400, height: 300 })
            .nodeId as string;
          exec("insertHtml", { parent: board, html: BANDS_HTML });
        });
        assert(await openFile(running, bands), "open was refused");
        nameAll(await doc());
        await actualSize(running);
        const selectAt = async (name: string, at: readonly number[]) => {
          await click(contents, at, [PLATFORM]);
          await waitFor(`${name} selected`, async () =>
            JSON.stringify(await selected()) === JSON.stringify([byName(name)]) ? true : undefined,
          );
        };
        const pixel = async (x: number, y: number) =>
          (await column(contents, x, y, 1))[0] as number[];

        // The row leaves 14 px between the two: a gap over that takes the trailing item to the next line.
        const [barX, barY, barWidth, barHeight] = await rectOf("Bar");
        await selectAt("Bar", [barX + barWidth - 4, barY + barHeight - 4]);
        const press = { x: barX + 67, y: barY + 25, button: "left", clickCount: 1 } as const;
        await sendEvents(contents, [
          { type: "mouseMove", x: press.x, y: press.y },
          { type: "mouseDown", ...press },
        ]);
        for (const [gap, shown] of [
          [12, true],
          [20, false],
          [11, true],
        ] as const) {
          // oxlint-disable-next-line no-await-in-loop -- one step after the other
          await sendEvents(contents, [
            {
              type: "mouseMove",
              x: press.x + gap - 10,
              y: press.y,
              modifiers: ["leftbuttondown"],
            },
          ]);
          // oxlint-disable-next-line no-await-in-loop -- one step after the other
          const [, trailingY] = await rectOf("Trailing");
          assertEqual(trailingY > barY + 10, !shown, `wrapped at ${gap}`);
          // oxlint-disable-next-line no-await-in-loop -- one step after the other
          const drawn = await pixel(barX + 62, barY + 11);
          assertEqual(differ(drawn, COLUMN_COLOR), shown, `a band at ${gap}`);
        }
        await sendEvents(contents, [{ type: "mouseUp", ...press }]);

        // The cell spans the three rows: a drag on it, level with the second gap, is no gap's.
        const [gridX, gridY, gridWidth] = await rectOf("Grid");
        await selectAt("Grid", [gridX + gridWidth - 4, gridY + 4]);
        await drag(contents, [gridX + 35, gridY + 65], [gridX + 35, gridY + 75]);
        await sleep(SETTLE_MS);
        assertEqual((await doc()).nodes[byName("Grid")]?.styles["row-gap"], "10px", "the row gap");
      },
    );

    await check(
      "an absolute child follows the pointer, and a right resize keeps its left edge, " +
        "in a scaled parent, a grid area or between its offsets (#239)",
      async () => {
        const placed = join(folder, "placed.opendesign");
        await writeDocument(placed, (exec) => {
          const { pageId } = exec("createPage", { name: "Placed" });
          const board = exec("createArtboard", { pageId, name: "Board", width: 520, height: 540 })
            .nodeId as string;
          exec("insertHtml", { parent: board, html: PLACED_HTML });
        });
        assert(await openFile(running, placed), "open was refused");
        nameAll(await doc());
        await actualSize(running);
        for (const kind of Object.keys(PLACED_KINDS)) {
          for (const side of ["L", "R"]) {
            const name = `${kind}-${side}`;
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            await select(name);
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            const before = await rectOf(name);
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            await oneSave(`the move of ${name}`, async () =>
              drag(
                contents,
                center(before),
                [center(before)[0] + 20, center(before)[1]],
                [PLATFORM],
              ),
            );
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            const moved = await rectOf(name);
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            const movedStyles = (await doc()).nodes[byName(name)]?.styles;
            assert(
              near(moved[0], before[0] + 20) &&
                near(moved[1], before[1]) &&
                near(moved[2], before[2]) &&
                near(moved[3], before[3]),
              `${name} did not move by the 20 px of the drag`,
              { before, moved, styles: movedStyles },
            );
            // The right edge's handle, at its middle.
            const [x, y, width, height] = moved;
            const handle = [x + width, y + height / 2];
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            await oneSave(`the resize of ${name}`, async () =>
              drag(contents, handle, [handle[0]! + 20, handle[1]!], [PLATFORM]),
            );
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            const resized = await rectOf(name);
            // oxlint-disable-next-line no-await-in-loop -- one gesture after the other
            const resizedStyles = (await doc()).nodes[byName(name)]?.styles;
            assert(
              near(resized[0], x) &&
                near(resized[1], y) &&
                near(resized[2], width + 20) &&
                near(resized[3], height),
              `${name}'s right resize did not add 20 px with its left edge kept`,
              { moved, resized, styles: resizedStyles },
            );
          }
        }
        // A move the scale does not divide into whole pixels of its own still follows the pointer.
        await select("Double-L");
        const before = await rectOf("Double-L");
        await oneSave("the 5 px move of Double-L", async () =>
          drag(contents, center(before), [center(before)[0] + 5, center(before)[1]], [PLATFORM]),
        );
        const after = await rectOf("Double-L");
        assert(near(after[0], before[0] + 5), "Double-L did not move by the 5 px of the drag", {
          before,
          after,
          styles: (await doc()).nodes[byName("Double-L")]?.styles,
        });
      },
    );
  } finally {
    saves.stop();
  }
}

/** Whether two lengths are the same, within `BOX_TOLERANCE_PX`. */
function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= BOX_TOLERANCE_PX;
}

function center([x, y, width, height]: Rect): [number, number] {
  return [Math.round(x + width / 2), Math.round(y + height / 2)];
}

/** The colors of a column of the page's pixels, one per DIP, from (x, y) down. */
async function column(contents: WebContents, x: number, y: number, height: number) {
  const image = await contents.capturePage({
    x: Math.round(x),
    y: Math.round(y),
    width: 1,
    height,
  });
  const { width: across, height: pixels } = image.getSize();
  const bitmap = image.toBitmap();
  // The capture is in device pixels: as many per DIP as the window's scale.
  return Array.from({ length: height }, (_, i) => {
    const at = Math.floor(((i + 0.5) * pixels) / height) * across * 4;
    return [bitmap[at + 2] as number, bitmap[at + 1] as number, bitmap[at] as number];
  });
}

/** Whether two colors differ by more than color management may move a channel. */
function differ(a: readonly number[], b: readonly number[]): boolean {
  return a.some((value, i) => Math.abs(value - (b[i] as number)) > 8);
}

/** A press at `from`, a pointer that moves to `to` in a few steps, and a release there. */
async function drag(
  contents: WebContents,
  from: readonly number[],
  to: readonly number[],
  modifiers: Modifier[] = [],
): Promise<void> {
  const [fx, fy] = from as [number, number];
  const [tx, ty] = to as [number, number];
  await sendEvents(contents, [
    { type: "mouseMove", x: fx, y: fy, modifiers },
    {
      type: "mouseDown",
      x: fx,
      y: fy,
      button: "left",
      clickCount: 1,
      modifiers,
    },
  ]);
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
    await sendEvents(contents, [
      {
        type: "mouseMove",
        x: fx + ((tx - fx) * i) / steps,
        y: fy + ((ty - fy) * i) / steps,
        modifiers: [...modifiers, "leftbuttondown"],
      },
    ]);
    // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
    await contents.executeJavaScript(NEXT_FRAMES);
  }
  await sendEvents(contents, [
    {
      type: "mouseUp",
      x: tx,
      y: ty,
      button: "left",
      clickCount: 1,
      modifiers,
    },
  ]);
}
