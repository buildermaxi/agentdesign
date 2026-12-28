// The text editing checks of the smoke test, with real input events: the transparent layer lays
// its text out exactly as the scene does, at three zoom levels and for every way a text gets its
// box (a block, a wrapped paragraph, a flex container, flex items, inline runs), but for the space
// it keeps where a line wraps; the HUD draws the selection and the caret where the browser has
// them; typing a word is one history entry and one save; Escape with no change is none; the
// spaces the scene collapses take no room in the layer, typed or composed, so a click lands on the
// character it shows; a word typed before a space keeps it; a press beside an inline text leaves
// it; Enter breaks the line and Mod+B bolds the selection, the layer still on the scene; the `T`
// tool; a paste arrives as plain text, its line breaks kept; closing the document while a text is
// edited saves what was typed.

import {
  canonicalJson,
  canonicalRanges,
  type Document,
  type JsonValue,
  nodeNameIn,
  openDocument,
  type TextRange,
} from "@opendesign/core";
import { clipboard, ClipboardItem } from "electron";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  type Box,
  check,
  countChanges,
  closeAll,
  live,
  menuAction,
  merged,
  openedDocument,
  openFile,
  sameBox,
  waitFor,
  waitForCamera,
  writeDocument,
} from "./harness.ts";
import { click, key, type Modifier, typeText } from "./input.ts";
import { copyClipboard } from "./mcp.ts";
import { NEXT_FRAMES, NODE_RECTS, TEXT_SELECTION, textLayerBoxes } from "./scripts.ts";

type Rect = [x: number, y: number, width: number, height: number];

/** The platform modifier: ⌘ on a Mac, Ctrl elsewhere. It selects the deepest node. */
const PLATFORM: Modifier = process.platform === "darwin" ? "meta" : "control";
/** How long a save count must stay put to count as settled. */
const SETTLE_MS = 400;
/** The HUD's color of selected text over white (the accent at `TEXT_SELECTION_OPACITY`, in `hud.ts`). */
const SELECTED_OVER_WHITE = [182, 224, 255];
/** The color of the fixture's title: its caret's. */
const TITLE_COLOR = [0xd6, 0x24, 0x9f];
/** Color management may move a channel a little; nothing else there is near these colors. */
const COLOR_TOLERANCE = 40;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every way a text gets its box, on one artboard. */
const FIXTURE_HTML =
  `<h1 data-od-name="Title" style="margin: 0; font-size: 28px; font-weight: 700; letter-spacing: -0.5px; color: #d6249f">Design, typed</h1>` +
  `<p data-od-name="Para" style="margin: 12px 0; width: 220px; padding: 6px 10px; border: 2px solid #999999; font-family: sans-serif; font-size: 15px; line-height: 22px; text-align: center">A paragraph long enough to wrap over several lines of its box</p>` +
  `<button data-od-name="Button" style="display: flex; align-items: center; justify-content: center; width: 160px; height: 44px; border: 1px solid #333333; font-size: 14px; text-transform: uppercase">Send it</button>` +
  `<div data-od-name="Row" style="display: flex; column-gap: 8px; align-items: baseline; margin-top: 12px">` +
  `<span data-od-name="Label" style="font-size: 12px; font-family: monospace">Label</span>` +
  `<span data-od-name="Value" style="font-size: 20px; font-variant-numeric: tabular-nums">Value 42</span></div>` +
  `<p data-od-name="Rich" style="width: 300px; font-size: 16px; line-height: 24px">Before ` +
  `<span data-od-name="Bold" style="font-weight: 700; padding-left: 4px; padding-right: 4px">bold words</span> after</p>` +
  `<p data-od-name="Long" style="width: 200px; font-size: 14px; line-height: 20px">Start ` +
  `<span data-od-name="Wrapped" style="font-style: italic">an inline run that wraps over more than one line</span> end</p>` +
  `<p data-od-name="Spaced" style="width: 200px; font-size: 14px; line-height: 20px; text-indent: 24px; word-spacing: 6px; text-wrap: balance">Balanced lines, the first one indented, words apart</p>` +
  `<p data-od-name="Balanced" style="width: 200px; font-size: 14px; line-height: 20px; text-wrap: balance"><span data-od-name="Run" style="padding-left: 0px">An inline run balanced over its two lines</span></p>`;

/** The texts of the fixture: each is edited in turn. */
const TEXTS = ["Title", "Para", "Button", "Label", "Value", "Bold", "Wrapped", "Spaced", "Run"];

type LayerBoxes = { layer: Box[]; scene: Box[]; text: string; focused: boolean };

export async function textChecks(running: RunningApp, folder: string): Promise<void> {
  const contents = live(() => running.page);
  const names: Record<string, string> = {};
  const byName = (name: string) => {
    const id = names[name];
    assert(id !== undefined, `no node named ${name}`);
    return id;
  };
  const path = join(folder, "texts.opendesign");
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Texts" });
    const board = exec("createArtboard", { pageId, name: "Board", width: 420, height: 420 })
      .nodeId as string;
    exec("insertHtml", { parent: board, html: FIXTURE_HTML });
  });

  const saves = countChanges();

  const doc = () => openedDocument(running);
  const textOf = async (name: string) =>
    ((await doc()).nodes[byName(name)] as { text?: string } | undefined)?.text;
  const rectOf = async (name: string): Promise<Rect> => {
    await contents.executeJavaScript(NEXT_FRAMES);
    const all = (await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>;
    const rect = all[byName(name)];
    assert(rect !== undefined, `${name} is not in the scene`);
    return rect;
  };
  const layerBoxes = async (name: string): Promise<LayerBoxes | null> => {
    await contents.executeJavaScript(NEXT_FRAMES);
    return (await contents.executeJavaScript(textLayerBoxes(byName(name)))) as LayerBoxes | null;
  };
  /** Selects text `name` alone (a platform click: the deepest node), then opens it with Enter. */
  const edit = async (name: string) => {
    const [x, y, width, height] = await rectOf(name);
    await click(contents, [x + Math.min(width / 2, 12), y + height / 2], [PLATFORM]);
    await waitFor(`${name} selected`, async () => {
      const selection = await running.controller.host.selection();
      return selection.ok && selection.nodeIds.join() === byName(name) ? true : undefined;
    });
    await key(contents, "Enter");
    await waitFor(`the editor of ${name}`, async () =>
      (await layerBoxes(name))?.focused === true ? true : undefined,
    );
  };
  const leave = async () => {
    await key(contents, "Escape");
    await waitFor("the editor to close", async () =>
      (await contents.executeJavaScript(`document.querySelector(".od-text") === null`)) === true
        ? true
        : undefined,
    );
  };
  /** The layer's text boxes over Para against the scene's, line by line, once it holds `text`. */
  const sameLines = async (what: string, text: string) => {
    let last: LayerBoxes | null = null;
    try {
      return await waitFor(`the layer to hold ${what}, on the scene's lines`, async () => {
        last = await layerBoxes("Para");
        if (last?.text !== text) return undefined;
        const layer = merged(last.layer);
        const scene = merged(last.scene);
        return layer.length === scene.length &&
          scene.every((box, i) => sameBox(box, layer[i] as Box))
          ? scene
          : undefined;
      });
    } catch (error) {
      assert(false, (error as Error).message, last);
    }
  };
  /** A row of the window's pixels around `[x, y]`. */
  const pixels = async ([x, y]: readonly number[], width: number) => {
    await contents.executeJavaScript(NEXT_FRAMES);
    const image = await contents.capturePage({
      x: Math.round(x as number),
      y: Math.round(y as number),
      width,
      height: 1,
    });
    const bitmap = image.toBitmap();
    return Array.from({ length: image.getSize().width }, (_, i) => [
      bitmap[i * 4 + 2] as number,
      bitmap[i * 4 + 1] as number,
      bitmap[i * 4] as number,
    ]);
  };

  try {
    await check(
      "a text fixture opens: block, paragraph, flex, flex items, inline runs",
      async () => {
        assert(await openFile(running, path), "open was refused");
        const document: Document = await doc();
        for (const id of Object.keys(document.nodes)) names[nodeNameIn(document, id)] = id;
        for (const name of TEXTS) {
          assertEqual(document.nodes[byName(name)]?.type, "Text", `the type of ${name}`);
        }
        await actualSize(running);
      },
    );

    await check("Escape with no change is no history entry and no save", async () => {
      const before = saves.count;
      await edit("Title");
      await leave();
      await sleep(SETTLE_MS);
      assertEqual(saves.count, before, "saves of an editor left unchanged");
      const undone = await running.controller.undo();
      assertEqual(undone.ok, false, "something to undo");
    });

    await check(
      "the layer's text boxes are the scene's, for every text, at 100%, 200% and 50%",
      async () => {
        const zooms: [string, number][] = [
          ["zoom-to-100", 1],
          ["zoom-in", 2],
          ["zoom-out", 1],
          ["zoom-out", 0.5],
        ];
        for (const name of TEXTS) {
          // oxlint-disable-next-line no-await-in-loop -- one editor after the other
          await edit(name);
          for (const [action, zoom] of zooms) {
            menuAction(action);
            // oxlint-disable-next-line no-await-in-loop -- one zoom after the other
            await waitForCamera(running, `at ${zoom}`, (state) => state.zoom === zoom);
            // oxlint-disable-next-line no-await-in-loop -- one zoom after the other
            const boxes = await layerBoxes(name);
            assert(boxes !== null, `no layer over ${name}`);
            assert(boxes.scene.length > 0, `${name} shows no text`);
            const glyphs = withoutKeptSpaces(boxes.layer, boxes.scene);
            assert(
              glyphs.length === boxes.scene.length,
              `the text box count of ${name} at ${zoom}`,
              boxes,
            );
            boxes.scene.forEach((box, i) => {
              const other = glyphs[i];
              assert(other !== undefined && sameBox(box, other), `${name} at ${zoom}: box ${i}`, {
                scene: boxes.scene,
                layer: boxes.layer,
              });
            });
          }
          menuAction("zoom-to-100");
          // oxlint-disable-next-line no-await-in-loop -- one editor after the other
          await waitForCamera(running, "back at 100%", (state) => state.zoom === 1);
          // oxlint-disable-next-line no-await-in-loop -- one editor after the other
          await leave();
        }
      },
    );

    await check(
      "the HUD draws the selected text, then the caret, where the browser has them",
      async () => {
        await edit("Title");
        // Enter selected the whole text: its box is tinted.
        const [selected] = (await contents.executeJavaScript(TEXT_SELECTION)) as Rect[];
        assert(selected !== undefined && selected[2] > 0, "no selected text", selected);
        const tinted = await pixels([selected[0], selected[1] + 2], Math.round(selected[2]));
        assert(
          tinted.some((color) => near(color, SELECTED_OVER_WHITE)),
          "no selection drawn over the text",
          tinted.slice(0, 8),
        );
        // The caret at the end of the text: one line in the text's color, where no glyph is.
        await key(contents, "End");
        const caret = await waitFor("a caret", async () => {
          const [box] = ((await contents.executeJavaScript(TEXT_SELECTION)) as Rect[] | null) ?? [];
          return box !== undefined && box[2] === 0 ? box : undefined;
        });
        // It blinks: seen within a blink or two.
        await waitFor("the caret drawn by the HUD", async () => {
          const row = await pixels([caret[0] - 1, caret[1] + caret[3] / 2], 3);
          return row.some((color) => near(color, TITLE_COLOR)) ? true : undefined;
        });
        await leave();
        const gone = await pixels([caret[0] - 1, caret[1] + caret[3] / 2], 3);
        assert(!gone.some((color) => near(color, TITLE_COLOR)), "a caret after leaving", gone);
      },
    );

    await check("typing a word changes the document: one history entry, one save", async () => {
      const before = saves.count;
      await edit("Title");
      await typeText(contents, "Typed  words ");
      await waitFor("the layer to show it", async () =>
        (await layerBoxes("Title"))?.text === "Typed  words " ? true : undefined,
      );
      // The scene follows live; nothing is saved while the person types.
      const scene = await contents.executeJavaScript(
        `document.querySelector('[data-od-id="${byName("Title")}"]').textContent`,
      );
      assertEqual(scene, "Typed words", "the scene's text during the burst");
      assertEqual(saves.count, before, "saves during the burst");
      await leave();
      await waitFor("the save of the burst", async () => (saves.count > before ? true : undefined));
      await sleep(SETTLE_MS);
      assertEqual(saves.count - before, 1, "saves of the burst");
      // Collapsed as an import would.
      assertEqual(await textOf("Title"), "Typed words", "the document's text");

      const undone = await running.controller.undo();
      assert(undone.ok, "Undo failed", undone);
      assertEqual(await textOf("Title"), "Design, typed", "the text after one Undo");
      const again = await running.controller.undo();
      assertEqual(again.ok, false, "a second Undo");
      const redone = await running.controller.redo();
      assert(redone.ok, "Redo failed", redone);
      assertEqual(await textOf("Title"), "Typed words", "the text after Redo");
    });

    /**
     * Puts `typed` in over the whole text of `name` (typed, unless `enter` does it another way),
     * then checks the layer against the scene.
     */
    const typedShowsAsScene = async (
      name: string,
      typed: string,
      after: string,
      enter: (text: string) => Promise<void> | void = (text) => typeText(contents, text),
    ) => {
      await edit(name);
      await enter(typed);
      // The layer holds every space typed; those the scene collapses take no room in it. An input
      // method writes to the layer before the editor reads it and marks those spaces: the text
      // shows first, the boxes match once the editor has it.
      let last: LayerBoxes | null = null;
      try {
        await waitFor(`the layer to hold what was typed, on the scene's boxes`, async () => {
          last = await layerBoxes(name);
          if (last?.text !== typed) return undefined;
          const layer = merged(last.layer);
          const scene = merged(last.scene);
          return layer.length === scene.length &&
            scene.every((box, i) => sameBox(box, layer[i] as Box))
            ? true
            : undefined;
        });
      } catch (error) {
        assert(false, `${name}: ${(error as Error).message}`, last);
      }
      // A click on the right half of the last character the scene shows: the caret goes after it.
      const [x, y, width, height] = await rectOf(name);
      await click(contents, [x + width - 2, y + height / 2]);
      await typeText(contents, "Z");
      await waitFor("the character typed after the last one", async () =>
        (await layerBoxes(name))?.text === `${typed}Z` ? true : undefined,
      );
      await leave();
      assertEqual(await textOf(name), after, "the document's text");
      const undone = await running.controller.undo();
      assert(undone.ok, "Undo failed", undone);
    };

    await check(
      "repeated spaces take no room in the layer, as in the scene: a click lands where it shows",
      async () => {
        await typedShowsAsScene("Label", "a     bc", "a bcZ");
        assertEqual(await textOf("Label"), "Label", "the text after Undo");
      },
    );

    await check(
      "a space the scene drops at the start of a flex item takes no room in the layer either",
      async () => {
        // Label is a `span`: its text keeps the space, and Chrome drops it at the start of a line.
        await typedShowsAsScene("Label", "   abc", " abcZ");
        assertEqual(await textOf("Label"), "Label", "the text after Undo");
      },
    );

    await check(
      "a composition that ends leaves the layer on the scene: a click lands where it shows",
      async () => {
        // An input method, through Chromium's own input commands: composed, then committed.
        const cdp = contents.debugger;
        cdp.attach("1.3");
        try {
          await typedShowsAsScene("Label", "a     bc", "a bcZ", async (text) => {
            await cdp.sendCommand("Input.imeSetComposition", {
              text,
              selectionStart: text.length,
              selectionEnd: text.length,
            });
            await cdp.sendCommand("Input.insertText", { text });
          });
        } finally {
          cdp.detach();
        }
        assertEqual(await textOf("Label"), "Label", "the text after Undo");
      },
    );

    await check("typing between two words, or over the first one, keeps them apart", async () => {
      const start = await textOf("Title");
      assertEqual(start, "Typed words", "the title before");
      await edit("Title");
      // The whole text is selected: Left puts the caret at its start.
      // ProseMirror takes a caret that jumps to the start of the text within 200 ms of the focus
      // for a browser quirk, and puts its selection back: a person is not that fast.
      await sleep(SETTLE_MS);
      // The whole text is selected: Left puts the caret at its start.
      await key(contents, "Left");
      await key(contents, "Right", [], 5);
      await typeText(contents, " big");
      await sleep(SETTLE_MS);
      assertEqual((await layerBoxes("Title"))?.text, "Typed big words", "the layer's text");
      await key(contents, "Left", [], 9);
      await key(contents, "Right", ["shift"], 5);
      await key(contents, "Backspace");
      await typeText(contents, "Hi");
      await sleep(SETTLE_MS);
      assertEqual((await layerBoxes("Title"))?.text, "Hi big words", "the layer's text");
      await leave();
      assertEqual(await textOf("Title"), "Hi big words", "the document's text");
      const undone = await running.controller.undo();
      assert(undone.ok, "Undo failed", undone);
      assertEqual(await textOf("Title"), start, "the text after Undo");
    });

    await check(
      "a press beside an inline text being edited leaves it: its neighbor is not typed in",
      async () => {
        const before = await doc();
        await edit("Bold");
        // On the paragraph's first word, left of the inline run, on its line.
        const [x, y] = await rectOf("Rich");
        await click(contents, [x + 6, y + 12]);
        await waitFor("the editor to close", async () =>
          (await contents.executeJavaScript(`document.querySelector(".od-text") === null`)) === true
            ? true
            : undefined,
        );
        await typeText(contents, "Z");
        await sleep(SETTLE_MS);
        const after = await doc();
        for (const [id, node] of Object.entries(before.nodes)) {
          assertEqual(
            (after.nodes[id] as { text?: string }).text,
            (node as { text?: string }).text,
            `the text of ${node.name}`,
          );
        }
      },
    );

    await check(
      "Undo typed in the editor is the session's; the editor shows the text again",
      async () => {
        await edit("Label");
        await typeText(contents, "Changed");
        await waitFor("the layer to show it", async () =>
          (await layerBoxes("Label"))?.text === "Changed" ? true : undefined,
        );
        await key(contents, "z", [PLATFORM]);
        await waitFor("the editor back on the text", async () =>
          (await layerBoxes("Label"))?.text === "Label" ? true : undefined,
        );
        await leave();
        assertEqual(await textOf("Label"), "Label", "the document's text");
      },
    );

    await check(
      "Enter breaks the line and Mod+B bolds the selection: the layer stays on the scene (#72)",
      async () => {
        const start = await textOf("Para");
        await edit("Para");
        await typeText(contents, "Short line");
        await key(contents, "Enter");
        await typeText(contents, "and a second one");
        const lines = await sameLines("a line break", "Short line\nand a second one");
        assertEqual(lines.length, 2, "the lines of the paragraph");
        await key(contents, "a", [PLATFORM]);
        await key(contents, "b", [PLATFORM]);
        const bold = await waitFor("the bold range", async () => {
          const node = (await doc()).nodes[byName("Para")] as { ranges?: unknown[] };
          return node.ranges !== undefined ? node.ranges : undefined;
        });
        assertEqual(
          bold,
          [{ start: 0, end: 27, styles: { "font-weight": "700" } }],
          "the paragraph's ranges",
        );
        const wider = await sameLines("bold", "Short line\nand a second one");
        assert((wider[0] as Box)[2] > (lines[0] as Box)[2], "bold is not wider", { lines, wider });
        await leave();
        assertEqual(await textOf("Para"), "Short line\nand a second one", "the document's text");
        for (let i = 0; i < 2; i++) {
          // oxlint-disable-next-line no-await-in-loop -- one Undo after the other
          const undone = await running.controller.undo();
          assert(undone.ok, "Undo failed", undone);
        }
        assertEqual(await textOf("Para"), start, "the text after two Undos");
      },
    );

    await check(
      "the T tool makes a text where the click is: typed in at once, one history entry",
      async () => {
        const row = byName("Row");
        const [x, y, width, height] = await rectOf("Row");
        await key(contents, "t");
        // In the row, right of its two items: the new text is its last child.
        await click(contents, [x + width - 30, y + height / 2]);
        const id = await waitFor("the new text's editor", async () => {
          const selection = await running.controller.host.selection();
          const [selected] = selection.ok ? selection.nodeIds : [];
          const open = await contents.executeJavaScript(
            `document.activeElement === document.querySelector(".od-text")`,
          );
          return selected !== undefined && selected !== row && open === true ? selected : undefined;
        });
        await typeText(contents, "new");
        // What the layer showed last, for the message if it never shows `new` on the scene.
        let shown: LayerBoxes | null = null;
        try {
          await waitFor("the layer to show it", async () => {
            await contents.executeJavaScript(NEXT_FRAMES);
            shown = (await contents.executeJavaScript(textLayerBoxes(id))) as LayerBoxes | null;
            if (shown?.text !== "new" || shown.scene.length !== 1) return undefined;
            const [layer] = shown.layer;
            return layer !== undefined && sameBox(shown.scene[0] as Box, layer) ? true : undefined;
          });
        } catch (error) {
          assert(false, (error as Error).message, shown);
        }
        await leave();
        const made = await doc();
        assertEqual((made.nodes[id] as { text?: string }).text, "new", "the new text");
        assertEqual(made.relations[id]?.parent, row, "its parent");
        const undone = await running.controller.undo();
        assert(undone.ok, "Undo failed", undone);
        assert(!Object.hasOwn((await doc()).nodes, id), "the text is still there after one Undo");
      },
    );

    await check("a paste arrives as plain text, its line breaks kept", async () => {
      // The developer's clipboard, in all its formats, is put back after.
      const previous = await copyClipboard();
      try {
        await clipboard.write([
          new ClipboardItem({
            "text/plain": "plain\ntext",
            "text/html": "<b>bold</b><br><i>markup</i>",
          }),
        ]);
        await edit("Value");
        contents.paste();
        await waitFor("the pasted text", async () =>
          (await layerBoxes("Value"))?.text === "plain\ntext" ? true : undefined,
        );
        await leave();
        assertEqual(await textOf("Value"), "plain\ntext", "the document's text");
      } finally {
        if (previous.length === 0) clipboard.clear();
        else await clipboard.write(previous);
      }
    });

    await check(
      "deleting one of two identical characters keeps the other's styles, on disk too (#241)",
      async () => {
        const id = byName("Value");
        const value = await textOf("Value");
        const write = async (input: Record<string, unknown>) => {
          const written = await running.controller.host.execute(
            "setText",
            { nodeId: id, ...input },
            { kind: "agent", id: "smoke" },
          );
          assert(written.ok, "setText failed", written);
        };
        const rangesOf = (document: Document) =>
          (document.nodes[id] as { ranges?: TextRange[] }).ranges ?? [];
        /**
         * Value as `html`, whose last two characters look the same: the `first` of them or the
         * other is selected and deleted with Backspace, after `spaces` typed before them.
         */
        const deleteOne = async (html: string, first: boolean, spaces = "") => {
          await write({ html });
          const before = await doc();
          const text = (before.nodes[id] as { text: string }).text;
          // One or two code units each.
          const unit = text.endsWith("😀") ? 2 : 1;
          const twins = text.length - 2 * unit;
          const deleted = first ? twins : twins + unit;
          const left = text.slice(0, deleted) + text.slice(deleted + unit);
          const shift = (at: number) => (at <= deleted ? at : Math.max(deleted, at - unit));
          const ranges = canonicalRanges(
            rangesOf(before).map(({ start, end, styles }) => ({
              start: shift(start),
              end: shift(end),
              styles,
            })),
            left,
          );

          await edit("Value");
          await sleep(SETTLE_MS);
          // The whole text is selected: Left puts the caret at its start.
          await key(contents, "Left");
          if (twins > 0) await key(contents, "Right", [], twins);
          // Spaces the document collapses: the layer holds them, the document does not.
          if (spaces !== "") await typeText(contents, spaces);
          if (!first) await key(contents, "Right");
          await key(contents, "Right", ["shift"]);
          await key(contents, "Backspace");
          await waitFor(`the deletion in ${html}`, async () =>
            (await textOf("Value")) === left ? true : undefined,
          );
          await leave();
          const what = `${html}, its ${first ? "first" : "second"} twin deleted`;
          const after = await doc();
          assertEqual((after.nodes[id] as { text: string }).text, left, `the text of ${what}`);
          assertEqual(rangesOf(after), ranges, `the ranges of ${what}`);
          assert((await running.controller.flush()).ok, "the save failed");
          const opened = openDocument(await readFile(path, "utf8"));
          assert(opened.ok, "the file does not open", opened);
          assertEqual(canonical(opened.document, id), canonical(after, id), `${what}, reopened`);
          assert((await running.controller.undo()).ok, "Undo failed");
          assertEqual(canonical(await doc(), id), canonical(before, id), `${what}, after Undo`);
          assert((await running.controller.redo()).ok, "Redo failed");
          assertEqual(canonical(await doc(), id), canonical(after, id), `${what}, after Redo`);
        };
        const red = `<span style="color: #ff0000">a</span>`;
        const green = `<span style="color: #008000">a</span>`;
        const cases: [html: string, first: boolean, spaces?: string][] = [
          ["<b>A</b>A", true],
          ["<b>A</b>A", false],
          ["A<b>A</b>", true],
          ["A<b>A</b>", false],
          [red + green, true],
          ["<b>😀</b>😀", true],
          ["😀<b>😀</b>", true],
          // The layer holds `x    AA`, the document `x AA`.
          ["x <b>A</b>A", true, "   "],
          // The control: two characters that differ.
          ["<b>A</b>B", true],
        ];
        for (const [html, first, spaces] of cases) {
          // oxlint-disable-next-line no-await-in-loop -- one case after the other
          await deleteOne(html, first, spaces);
        }
        await write({ text: value, ranges: [] });
      },
    );

    await check("closing the document while a text is edited saves what was typed", async () => {
      await edit("Bold");
      await typeText(contents, "kept");
      await waitFor("the layer to show it", async () =>
        (await layerBoxes("Bold"))?.text === "kept" ? true : undefined,
      );
      assert(await closeAll(running), "close was refused");
      const saved = JSON.parse(await readFile(path, "utf8")) as Document;
      assertEqual(
        (saved.nodes[byName("Bold")] as { text?: string }).text,
        "kept",
        "the text on disk",
      );
    });
  } finally {
    saves.stop();
  }
}

/** Node `id` of `document`, its fields in one order: a node read back from disk lists them in another. */
function canonical(document: Document, id: string): string {
  return canonicalJson(document.nodes[id] as unknown as JsonValue);
}

/**
 * The layer's text boxes without the space it lays out where the scene drops it: the layer lays
 * out every space it holds, so the space a line wraps at is a box of its own there, hanging right
 * after the line's last glyph, where the scene has none. Only such a box is left out: one
 * that starts exactly where the box before it ends, on its line, and is not the scene's next box.
 */
function withoutKeptSpaces(layer: readonly Box[], scene: readonly Box[]): Box[] {
  const out: Box[] = [];
  for (const box of layer) {
    const expected = scene[out.length];
    const before = out.at(-1);
    const keptSpace =
      before !== undefined &&
      (expected === undefined || !sameBox(box, expected)) &&
      sameBox([before[0] + before[2], before[1], before[3]], [box[0], box[1], box[3]]);
    if (!keptSpace) out.push(box);
  }
  return out;
}

function near(color: readonly number[], expected: readonly number[]): boolean {
  return color.every((value, i) => Math.abs(value - (expected[i] as number)) <= COLOR_TOLERANCE);
}
