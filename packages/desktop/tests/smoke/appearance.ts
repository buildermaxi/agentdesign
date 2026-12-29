// The appearance checks of the smoke test (#185): the editor follows the system's, live, and a
// design does not, on the canvas and in a capture.

import { exportRenderPage, type NodeId, WINDOW_COLORS } from "@opendesign/core";
import { nativeTheme, type WebContents } from "electron";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  check,
  closeAll,
  live,
  menuAction,
  openedDocument,
  openFile,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { key } from "./input.ts";
import { NEXT_FRAMES, NODE_RECTS } from "./scripts.ts";

type Rect = [number, number, number, number];
type Appearance = "light" | "dark";
type Pixels = { width: number; height: number; bitmap: Buffer };

/** An image the library does not hold: the scene draws its placeholder. */
const MISSING_ASSET = `asset://${"0e".repeat(32)}`;
/** The styles of artboards that let the canvas through, each in its own way (white by default). */
const THROUGH: Record<string, Record<string, string | null>> = {
  filtered: { filter: "opacity(50%)" },
  clipped: { "background-clip": "content-box", "padding-left": "20px" },
  moved: { "background-color": null, transform: "translateX(40px)" },
  turned: { "background-color": null, transform: "rotate(30deg)" },
};
/** The side of these artboards: the five fit between the panels. */
const BOARD_PX = 70;
/** Room between an artboard's top and where its name is drawn, in pixels. */
const NAME_STRIP = { above: 30, height: 16 };

/**
 * The editor's outermost elements with no value for a role of the palette, and the elements of the
 * scene with one. An element that holds the scene has none, and must not.
 */
const ROLES = `(() => {
  const value = (element) => getComputedStyle(element).getPropertyValue("--od-ui-text");
  const layer = document.querySelector(".od-camera");
  const named = (element) => element.className || element.getAttribute("data-od-id") || element.localName;
  const scene = layer === null ? [] : [layer, ...layer.querySelectorAll("*")];
  const above = [];
  for (let at = layer; at !== null; at = at.parentElement) above.push(at);
  const editor = [...document.body.querySelectorAll("[class*='od-']")].filter(
    (element) => !element.contains(layer) && !scene.includes(element),
  );
  // The shell's own boxes, between the page and what shows on it, draw nothing.
  const boxes = new Set(["od-stage", "od-document", "od-shell", "od-canvas-area", "od-canvas-slot", "od-canvas", "od-palette-root"]);
  return {
    editor: editor.length,
    scene: scene.length,
    without: editor.filter((one) => !boxes.has(one.className) && value(one) === "").map(named),
    leaks: [...scene, ...above].filter((one) => value(one) !== "").map(named),
    schemes: [...new Set(scene.slice(1).map((one) => getComputedStyle(one).colorScheme))],
  };
})()`;

/** What the panels, and their shadows, leave of the canvas. */
const CLEAR_RECT = `(() => {
  const shadow = 24;
  const box = document.querySelector(".od-canvas-free").getBoundingClientRect();
  return [box.left + shadow, box.top, box.width - 2 * shadow, box.height];
})()`;

/** The computed color and background of the element a selector finds, or `null`. */
const paint = (selector: string) => `(() => {
  const element = document.querySelector(${JSON.stringify(selector)});
  if (element === null) return null;
  const { color, backgroundColor } = getComputedStyle(element);
  return { color, background: backgroundColor };
})()`;

/** Puts the system in `appearance`, as a change of its setting does, and nothing else. */
async function turn(contents: WebContents, appearance: Appearance): Promise<void> {
  nativeTheme.themeSource = appearance;
  await waitFor(`the page to be told of the ${appearance} appearance`, async () =>
    (await contents.executeJavaScript(
      `matchMedia("(prefers-color-scheme: ${appearance})").matches`,
    )) === true
      ? true
      : undefined,
  );
  await contents.executeJavaScript(NEXT_FRAMES);
}

async function pixels(contents: WebContents, [x, y, width, height]: Rect): Promise<Pixels> {
  const image = await contents.capturePage({ x, y, width, height });
  return { ...image.getSize(), bitmap: image.toBitmap() };
}

/** The pixel at `x`, `y` of a capture, as `#rrggbb`. */
function colorAt({ width, bitmap }: Pixels, x: number, y: number): string {
  const at = (y * width + x) * 4;
  const [blue, green, red] = bitmap.subarray(at, at + 3);
  return `#${[red, green, blue].map((one) => one!.toString(16).padStart(2, "0")).join("")}`;
}

/** The green channel of a capture's pixels: as good as their lightness for grays. */
function greens({ bitmap }: Pixels): Uint8Array {
  return bitmap.filter((_, i) => i % 4 === 1);
}

/** How many pixels two captures of one size differ by. */
function difference(a: Pixels, b: Pixels): number {
  assertEqual([a.width, a.height], [b.width, b.height], "the sizes of two captures");
  let count = 0;
  for (let i = 0; i < a.bitmap.length; i += 4) {
    if (!a.bitmap.subarray(i, i + 4).equals(b.bitmap.subarray(i, i + 4))) count++;
  }
  return count;
}

/** Calls `read` in the light appearance, then in the dark one. */
async function inBoth<T>(
  contents: WebContents,
  read: () => Promise<T>,
): Promise<Record<Appearance, T>> {
  await turn(contents, "light");
  const light = await read();
  await turn(contents, "dark");
  return { light, dark: await read() };
}

export async function appearanceChecks(running: RunningApp, folder: string): Promise<void> {
  const contents = live(() => running.page);
  const boards: Record<string, NodeId> = {};
  const path = join(folder, "appearance.opendesign");
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Appearance" });
    const board = (name: string, background: string | null) => {
      const id = exec("createArtboard", { pageId, name, width: 150, height: 220 }).nodeId as string;
      boards[name] = id;
      exec("setStyles", {
        nodeIds: [id],
        declarations: [{ property: "background-color", value: background }],
      });
      // Default colors, a scroll bar, an editor's role that no design has, a missing image.
      exec("insertHtml", {
        parent: id,
        html:
          `<p>Plain text</p>` +
          `<div style="width: 120px; height: 60px; overflow: scroll; border: 2px solid">` +
          `<div style="width: 200px; height: 200px">Scrolled</div></div>` +
          `<div style="color: #ff0000; background-color: rgba(0, 0, 255, 0.2)">Veil</div>` +
          `<img src="${MISSING_ASSET}" style="width: 40px; height: 30px">`,
      });
    };
    board("Solid", "#ffffff");
    // The canvas shows through these two.
    board("Bare", null);
    board("Glass", "rgba(255, 255, 255, 0.5)");
    exec("setStyles", {
      nodeIds: [boards.Glass],
      declarations: [{ property: "mix-blend-mode", value: "multiply" }],
    });
  });

  try {
    await check(
      "the canvas follows the system's appearance live; a design is the same in both",
      async () => {
        assert(await openFile(running, path), "open was refused");
        await actualSize(running);
        const rects = (await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>;
        const names = Object.keys(boards);
        const areas = names.map((name) => rects[boards[name]!]!);
        const view = (await contents.executeJavaScript(CLEAR_RECT)) as Rect;
        for (const area of areas) {
          assert(area.every(Number.isInteger), "an artboard is off the pixel grid", areas);
          assert(
            area[0] >= view[0] && area[0] + area[2] <= view[0] + view[2],
            "an artboard is under a panel",
            { areas, view },
          );
        }
        const [x, y] = areas[0]!;
        const strip: Rect = [x, y - NAME_STRIP.above, 60, NAME_STRIP.height];
        const read = async () => ({
          boards: await Promise.all(areas.map((area) => pixels(contents, area))),
          strip: await pixels(contents, strip),
          beside: colorAt(await pixels(contents, [x - 10, y + 10, 1, 1]), 0, 0),
          panel: await contents.executeJavaScript(paint(".od-panel")),
          window: running.window.getBackgroundColor().toLowerCase(),
        });
        const { light, dark } = await inBoth(contents, read);

        for (const [i, name] of names.entries()) {
          const count = difference(light.boards[i]!, dark.boards[i]!);
          assertEqual(count, 0, `pixels of ${name} that changed with the appearance`);
        }
        assertEqual(light.beside, WINDOW_COLORS.light, "the light canvas");
        assertEqual(dark.beside, WINDOW_COLORS.dark, "the dark canvas");
        assertEqual(light.window, WINDOW_COLORS.light, "the window's color, light");
        assertEqual(dark.window, WINDOW_COLORS.dark, "the window's color, dark");
        assertEqual(
          [light.panel, dark.panel],
          [
            { color: "rgb(25, 33, 44)", background: "rgb(255, 255, 255)" },
            { color: "rgb(243, 246, 250)", background: "rgb(36, 39, 44)" },
          ],
          "the panels",
        );
        // The HUD, drawn again with no input: the artboard's name is light on the dark canvas.
        assert(Math.min(...greens(light.strip)) < 0x90, "no dark name on the light canvas");
        assert(Math.max(...greens(dark.strip)) > 0x80, "no light name on the dark canvas");
      },
    );

    await check("a capture is the same in both appearances", async () => {
      const doc = await openedDocument(running);
      const { light, dark } = await inBoth(contents, () =>
        Promise.all(
          Object.values(boards).map(async (nodeId) => {
            const page = exportRenderPage(doc, nodeId);
            assert(page.ok, "no render page", page);
            const { html, assets } = page;
            const shot = await running.renderer.capture({
              html,
              assets,
              nodeId,
              scale: 1,
              background: "white",
            });
            assert(shot.ok, "the capture failed", shot);
            return Buffer.from(shot.bytes).toString("base64");
          }),
        ),
      );
      assert(JSON.stringify(light) === JSON.stringify(dark), "a capture changed");
    });

    await check("every part of the editor has the palette, and no part of a design", async () => {
      const read = async () => {
        const found = (await contents.executeJavaScript(ROLES)) as {
          editor: number;
          scene: number;
          without: string[];
          leaks: string[];
          schemes: string[];
        };
        assert(found.editor > 0, "no editor element was read", found);
        assertEqual(found.without, [], "elements of the editor without the palette");
        assertEqual(found.leaks, [], "elements of the scene, or above it, with the palette");
        return found;
      };
      await contents.executeJavaScript(NEXT_FRAMES);
      const onCanvas = await read();
      assert(onCanvas.scene > 0, "no scene element was read", onCanvas);
      assertEqual(onCanvas.schemes, ["normal"], "the color scheme of the scene");
      menuAction("select-all");
      menuAction("command-palette");
      await waitFor("the palette", async () =>
        (await contents.executeJavaScript(paint(".od-palette"))) === null ? undefined : true,
      );
      await read();
      await key(contents, "Escape");
      menuAction("image-library");
      await waitFor("the Library screen", async () =>
        (await contents.executeJavaScript(paint(".od-library"))) === null ? undefined : true,
      );
      await read();
      const library = await inBoth(contents, () =>
        contents.executeJavaScript(paint(".od-library-area")),
      );
      assertEqual(
        library,
        {
          light: { color: "rgb(25, 33, 44)", background: "rgb(250, 251, 253)" },
          dark: { color: "rgb(243, 246, 250)", background: "rgb(30, 33, 37)" },
        },
        "the Library screen",
      );
      await key(contents, "Escape");
      assert(await closeAll(running), "the tabs did not close");
      await waitFor("Home", async () =>
        (await contents.executeJavaScript(paint(".od-home"))) === null ? undefined : true,
      );
      await read();
      const home = await inBoth(contents, async () => [
        await contents.executeJavaScript(paint(".od-empty")),
        await contents.executeJavaScript(paint(".od-tabs")),
      ]);
      assertEqual(
        home,
        {
          light: [
            { color: "rgb(25, 33, 44)", background: "rgb(250, 251, 253)" },
            { color: "rgb(25, 33, 44)", background: "rgb(250, 251, 253)" },
          ],
          dark: [
            { color: "rgb(243, 246, 250)", background: "rgb(30, 33, 37)" },
            { color: "rgb(243, 246, 250)", background: "rgb(30, 33, 37)" },
          ],
        },
        "Home and the tab bar",
      );
    });

    await check(
      "whatever lets the canvas through an artboard, its pixels are the same",
      async () => {
        const through: Record<string, NodeId> = {};
        const file = join(folder, "through.opendesign");
        await writeDocument(file, (exec) => {
          const { pageId } = exec("createPage", { name: "Through" });
          const style = (id: NodeId, styles: Record<string, string | null>) =>
            exec("setStyles", {
              nodeIds: [id],
              declarations: Object.entries(styles).map(([property, value]) => ({
                property,
                value,
              })),
            });
          for (const [name, styles] of Object.entries(THROUGH)) {
            const id = exec("createArtboard", { pageId, name, width: BOARD_PX, height: BOARD_PX })
              .nodeId as NodeId;
            through[name] = id;
            style(id, styles);
            exec("insertHtml", { parent: id, html: "<p>Text</p>" });
          }
          // Out of the flow of its slot, which then has no size of its own.
          const first = Object.values(through)[0]!;
          const placed = exec("createNode", {
            parent: first,
            type: "Frame",
            tag: "div",
            name: "Placed",
          }).nodeId as NodeId;
          style(placed, { position: "absolute", width: `${BOARD_PX}px`, height: `${BOARD_PX}px` });
          exec("insertHtml", { parent: placed, html: "<p>Text</p>" });
          exec("moveNodes", { nodeIds: [placed], parent: pageId });
          through.placed = placed;
        });
        assert(await openFile(running, file), "open was refused");
        await actualSize(running);
        const rects = (await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>;
        const view = (await contents.executeJavaScript(CLEAR_RECT)) as Rect;
        const names = Object.keys(through);
        // Inside its edges, which fall between two pixels when it is turned.
        const areas = names.map((name): Rect => {
          const [x, y, width, height] = rects[through[name]!]!;
          assert(width >= BOARD_PX && height >= BOARD_PX, `${name} has no size`, rects);
          assert(x >= view[0] && x + width <= view[0] + view[2], `${name} is under a panel`, rects);
          return [
            Math.ceil(x) + 1,
            Math.ceil(y) + 1,
            Math.floor(width) - 3,
            Math.floor(height) - 3,
          ];
        });
        const { light, dark } = await inBoth(contents, () =>
          Promise.all(areas.map((area) => pixels(contents, area))),
        );
        assertEqual(
          names.filter((_, i) => difference(light[i]!, dark[i]!) > 0),
          [],
          "artboards that changed with the appearance",
        );
      },
    );
  } finally {
    nativeTheme.themeSource = "light";
  }
}
