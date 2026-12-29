// The properties panel's checks of the smoke test, with real input events: a value typed in a
// control changes the node on the canvas and in the file, a value the commands refuse shows their
// message and changes nothing, a scrub is one history entry and one save, and at the panel's
// default width every field and token chip shows whole (real layout: happy-dom has none).

import { type Document, openDocument } from "@opendesign/core";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { BUNDLE_DESIGN, BUNDLE_LIMITS, bundlePathFor, openZip } from "@opendesign/server";
import {
  actualSize,
  assert,
  assertEqual,
  check,
  countChanges,
  live,
  menuAction,
  openedDocument,
  openFile,
  typed,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { PICKED } from "./fonts.ts";
import { click, key, sendEvents } from "./input.ts";
import {
  FOCUSED_VALUE,
  FONT_FACES,
  NAME_FIELD,
  NEXT_FRAMES,
  NODE_RECTS,
  OPACITY_SCRUB,
  PANEL_BUTTON,
  PANEL_LAYOUT,
  PANEL_POPUP,
  PROPERTY_MESSAGES,
  SELECT_FIELD_TEXT,
  STATUS,
  TOKEN_CHIPS,
  TOKEN_MENU,
  UNFOLD_SECTIONS,
  WIDTH_FIELD,
} from "./scripts.ts";

type Rect = [x: number, y: number, width: number, height: number];

/** How long a save count must stay put to count as settled. */
const SETTLE_MS = 400;
/** How far, in pixels, the scrub drags the opacity label to the right. */
const SCRUB_PX = 20;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function propertyChecks(running: RunningApp, folder: string): Promise<void> {
  const contents = live(() => running.page);
  const path = join(folder, "properties.opendesign");
  let cardId = "";
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Properties" });
    const board = exec("createArtboard", { pageId, name: "Board", width: 400, height: 480 })
      .nodeId as string;
    exec("insertHtml", {
      parent: board,
      html:
        `<div data-od-name="Card" style="margin: 40px; width: 200px; height: 100px; ` +
        `background-color: #ff0000; opacity: 0.5"></div>`,
    });
    exec("setToken", { name: "--space", type: "dimension", value: "8px" });
    // Every kind of field bound to a token, and lists: the panel's widest content.
    exec("insertHtml", {
      parent: board,
      html:
        `<div data-od-name="Bound" style="margin: 0 40px; width: 120px; height: 40px; ` +
        `padding-top: var(--space); padding-right: 2px; padding-bottom: 3px; padding-left: 4px; ` +
        `border-top-left-radius: var(--space); border-top-right-radius: 2px; ` +
        `border-bottom-right-radius: 3px; border-bottom-left-radius: 4px; ` +
        `border-top-width: var(--space); border-right-width: var(--space); ` +
        `border-bottom-width: var(--space); border-left-width: var(--space); ` +
        `border-style: solid; border-color: #0000ff; margin-top: var(--space); ` +
        `box-shadow: 0 2px 8px rgba(0,0,0,.25); filter: blur(2px)"></div>`,
    });
    // A container with every control of the layout, its size and a limit bound to a token.
    exec("insertHtml", {
      parent: board,
      html:
        `<div data-od-name="Row" style="display: flex; flex-wrap: wrap; ` +
        `justify-content: space-between; width: var(--space); min-width: 60px; height: 30px; ` +
        `column-gap: var(--space); row-gap: 100px; padding: 10px 20px"></div>`,
    });
    exec("insertHtml", {
      parent: board,
      html: `<p data-od-name="Words" style="font-family: serif; margin: 0 40px; width: 200px; height: 24px">Words</p>`,
    });
    // A grid with every control of its tracks, a gradient of each type with its stops and every
    // part, and the longest transforms; its item has the controls of its place in it.
    exec("insertHtml", {
      parent: board,
      html:
        `<div data-od-name="Grid" style="display: grid; margin: 0 40px; width: 300px; ` +
        `height: 100px; grid-template-columns: 40px minmax(0, 1fr) 1fr; ` +
        `grid-template-rows: var(--space); grid-auto-rows: 40px; ` +
        `background-image: radial-gradient(circle farthest-corner at 10% 20% in oklab, ` +
        `rgb(255 0 0 / 0.5) 10%, 30%, #00ff00 40% 50%, blue); ` +
        `transform: translateX(2px) translateY(2px) rotate(1deg); transform-origin: top left">` +
        `<div data-od-name="Item" style="grid-column: 2 / span 2; grid-row: 2; ` +
        `justify-self: stretch; height: 30px; ` +
        `background-image: conic-gradient(from 45deg at 50% 50%, red, blue 0.5turn)"></div></div>`,
    });
    exec("setToken", {
      name: "--sunset",
      type: "gradient",
      value: "linear-gradient(90deg, #ff0000 0%, #0000ff 100%)",
    });
    exec("insertHtml", {
      parent: board,
      html:
        `<div data-od-name="Sunset" style="margin: 0 40px; width: 200px; height: 30px; ` +
        `background-image: var(--sunset)"></div>`,
    });
  });

  const saves = countChanges();

  const styleOf = async (property: string) =>
    (await openedDocument(running)).nodes[cardId]?.styles[property] ?? null;
  const fileStyleOf = async (property: string) => {
    const opened = openDocument(await readFile(path, "utf8"));
    return opened.ok ? (opened.document.nodes[cardId]?.styles[property] ?? null) : null;
  };
  const cardRect = async () => {
    await contents.executeJavaScript(NEXT_FRAMES);
    const rect = ((await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>)[cardId];
    assert(rect !== undefined, "the card is not in the scene");
    return rect;
  };
  /** Types `text` in the width field in place of its value and presses Return, unless `left`. */
  const typeWidth = async (text: string, left = false) => {
    const field = await waitFor(
      "the width field",
      async () =>
        ((await contents.executeJavaScript(WIDTH_FIELD)) as { rect: Rect } | null) ?? undefined,
    );
    await click(contents, center(field.rect));
    const selected = (await contents.executeJavaScript(SELECT_FIELD_TEXT)) as {
      value: string;
      start: number | null;
      end: number | null;
    } | null;
    assert(selected !== null, "the width field has no focus");
    assert(
      selected.start === 0 && selected.end === selected.value.length,
      "the width field's value is not selected whole",
      selected,
    );
    await typed(contents, text);
    if (!left) await key(contents, "Return");
  };

  try {
    await check(
      "a value typed in a control changes the node on the canvas and the file",
      async () => {
        assert(await openFile(running, path), "open was refused");
        const doc: Document = await openedDocument(running);
        const card = Object.entries(doc.nodes).find(([, node]) => node.name === "Card");
        assert(card !== undefined, "no node named Card");
        cardId = card[0];
        await actualSize(running);
        await click(contents, center(await cardRect()));
        await waitFor("the card's width in the panel", async () => {
          const field = (await contents.executeJavaScript(WIDTH_FIELD)) as { value: string } | null;
          return field?.value === "200px" ? true : undefined;
        });
        const before = saves.count;
        await typeWidth("150px");
        await waitFor("the card 150px wide on the canvas", async () =>
          Math.abs((await cardRect())[2] - 150) < 0.5 ? true : undefined,
        );
        assertEqual(await styleOf("width"), "150px", "the node's width");
        await waitFor("the file's width", async () =>
          (await fileStyleOf("width")) === "150px" ? true : undefined,
        );
        await sleep(SETTLE_MS);
        assertEqual(saves.count - before, 1, "saves of one edit");
      },
    );

    await check("a refused value shows the command's message and changes nothing", async () => {
      const before = saves.count;
      const document = JSON.stringify(await openedDocument(running));
      await typeWidth("10vw");
      const messages = await waitFor("the refusal's message", async () => {
        const shown = (await contents.executeJavaScript(PROPERTY_MESSAGES)) as string[];
        return shown.length > 0 ? shown : undefined;
      });
      assert(
        messages.some((message) => message.includes("`vw`")),
        "the message does not name the unit",
        messages,
      );
      await sleep(SETTLE_MS);
      assertEqual(saves.count, before, "saves of a refused value");
      assertEqual(JSON.stringify(await openedDocument(running)), document, "the document");
    });

    await check("a scrub is one history entry and one save; Undo restores the value", async () => {
      await contents.executeJavaScript(UNFOLD_SECTIONS);
      const label = await waitFor(
        "the opacity label",
        async () => ((await contents.executeJavaScript(OPACITY_SCRUB)) as Rect | null) ?? undefined,
      );
      const before = saves.count;
      const [x, y] = center(label);
      await sendEvents(contents, [
        { type: "mouseMove", x, y },
        { type: "mouseDown", x, y, button: "left", clickCount: 1 },
      ]);
      const steps = 5;
      for (let i = 1; i <= steps; i++) {
        // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
        await sendEvents(contents, [
          {
            type: "mouseMove",
            x: x + (SCRUB_PX * i) / steps,
            y,
            modifiers: ["leftbuttondown"],
          },
        ]);
        // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
        await contents.executeJavaScript(NEXT_FRAMES);
      }
      await sendEvents(contents, [
        {
          type: "mouseUp",
          x: x + SCRUB_PX,
          y,
          button: "left",
          clickCount: 1,
        },
      ]);
      const scrubbed = await waitFor("the scrubbed opacity", async () => {
        const value = await styleOf("opacity");
        return value !== null && value !== "0.5" ? value : undefined;
      });
      assert(Number(scrubbed) > 0.5, "the scrub did not raise the opacity", scrubbed);
      await waitFor("the save", async () => (saves.count > before ? true : undefined));
      await sleep(SETTLE_MS);
      assertEqual(saves.count - before, 1, "saves of a scrub");
      const undone = await running.controller.undo();
      assert(undone.ok, "the scrub could not be undone", undone);
      assertEqual(await styleOf("opacity"), "0.5", "the opacity after one Undo");
      assertEqual(await styleOf("width"), "150px", "the width after one Undo");
    });

    /**
     * Selects the node named `name` with a click on the canvas: `nested` in another, with the
     * platform's modifier, which picks the deepest node.
     */
    const selectNode = async (name: string, nested = false) => {
      const doc = await openedDocument(running);
      const id = Object.entries(doc.nodes).find(([, node]) => node.name === name)?.[0];
      assert(id !== undefined, `no node named ${name}`);
      await contents.executeJavaScript(NEXT_FRAMES);
      const rect = ((await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>)[id];
      assert(rect !== undefined, `${name} is not in the scene`);
      const modifier = process.platform === "darwin" ? "meta" : "control";
      await click(contents, center(rect), nested ? [modifier] : []);
      await waitFor(`${name} in the panel`, async () =>
        (await contents.executeJavaScript(NAME_FIELD)) === name ? true : undefined,
      );
      await contents.executeJavaScript(NEXT_FRAMES);
      return id;
    };
    /** Clicks the panel's button labeled `label`. */
    const press = async (label: string) => {
      const rect = (await contents.executeJavaScript(PANEL_BUTTON(label))) as Rect | null;
      assert(rect !== null, `no button ${label}`);
      await click(contents, center(rect));
      await contents.executeJavaScript(NEXT_FRAMES);
    };
    type Popup = { outside: number[]; onTop: boolean; options: Record<string, Rect> };
    const popup = () => contents.executeJavaScript(PANEL_POPUP) as Promise<Popup | null>;

    await check("at the panel's default width, every field and token shows whole", async () => {
      for (const name of ["Bound", "Row", "Words", "Grid", "Item", "Sunset"]) {
        // oxlint-disable-next-line no-await-in-loop -- one selection at a time
        await selectNode(name, name === "Item");
        // oxlint-disable-next-line no-await-in-loop -- the panel of this selection
        const layout = (await contents.executeJavaScript(PANEL_LAYOUT)) as {
          width: number;
          bad: unknown[];
        };
        if (name === "Bound") {
          // oxlint-disable-next-line no-await-in-loop -- the same
          const chips = (await contents.executeJavaScript(TOKEN_CHIPS)) as number;
          assert(chips >= 4, "the bound node shows too few token chips", chips);
        }
        assertEqual(layout.bad, [], `what of ${name} is cut in the ${layout.width}px panel`);
      }
    });

    await check("a list opens whole over the panel, and a click in it sets the value", async () => {
      const row = await selectNode("Row");
      await press("Justify");
      const open = await popup();
      assert(open !== null, "no list opened");
      assertEqual(open.outside, [0, 0, 0, 0], "what is outside the window");
      assert(open.onTop, "something covers or cuts the list");
      const option = open.options["flex-end"];
      assert(option !== undefined, "no flex-end in the list", open.options);
      await click(contents, center(option));
      await waitFor("the value set", async () =>
        (await openedDocument(running)).nodes[row]?.styles["justify-content"] === "flex-end"
          ? true
          : undefined,
      );
      assertEqual(await popup(), null, "the list after the pick");
    });

    await check("a Google family picked in the font picker is set, then downloaded", async () => {
      const words = await selectNode("Words");
      await press("Font");
      const open = await popup();
      assert(open !== null, "the font picker did not open");
      assertEqual(open.outside, [0, 0, 0, 0], "what is outside the window");
      assert(open.onTop, "something covers or cuts the font picker");
      // The search has the focus: typed and confirmed from the keyboard.
      await typed(contents, PICKED);
      await waitFor("the family in the list", async () =>
        (await popup())?.options[PICKED] !== undefined ? true : undefined,
      );
      await key(contents, "Return");
      await waitFor("the family set", async () =>
        (await openedDocument(running)).nodes[words]?.styles["font-family"] === `"${PICKED}",serif`
          ? true
          : undefined,
      );
      await waitFor("the family on the canvas", async () => {
        const faces = (await contents.executeJavaScript(FONT_FACES)) as {
          family: string;
          status: string;
        }[];
        return faces.some((face) => face.family === PICKED && face.status === "loaded")
          ? true
          : undefined;
      });
      assertEqual(
        await contents.executeJavaScript(PROPERTY_MESSAGES),
        [],
        "what the panel says of the download",
      );
      await selectNode("Bound");
    });

    await check(
      "a token menu opens below its button, which a second click still reaches",
      async () => {
        const menu = (await contents.executeJavaScript(TOKEN_MENU)) as {
          below: number;
          closed: boolean;
        };
        assert(menu.below >= 0 && menu.below <= 8, "the menu is not just below its button", menu);
        assert(menu.closed, "the menu stayed open", menu);
      },
    );

    await check(
      "a width left in its field is in the file after Close Tab and in an exported bundle (#236)",
      async () => {
        const selectCard = async (width: string) => {
          await actualSize(running);
          await click(contents, center(await cardRect()));
          await waitFor(`the card's width ${width} in the panel`, async () => {
            const field = (await contents.executeJavaScript(WIDTH_FIELD)) as {
              value: string;
            } | null;
            return field?.value === width ? true : undefined;
          });
        };
        const bundle = bundlePathFor(path);
        const bundledWidth = async () => {
          const opened = await openZip(bundle, BUNDLE_LIMITS);
          assert(opened.ok, "the bundle does not open", opened);
          try {
            const entry = opened.zip.entries.find(({ name }) => name === BUNDLE_DESIGN);
            assert(entry !== undefined, "no design in the bundle");
            const read = await opened.zip.read(entry, BUNDLE_LIMITS.maxDesignBytes);
            assert(read.ok, "the design does not read", read);
            const design = openDocument(new TextDecoder().decode(read.bytes));
            assert(design.ok, "the bundled design does not open", design);
            return design.document.nodes[cardId]?.styles["width"] ?? null;
          } finally {
            await opened.zip.close();
          }
        };
        const exported = async () => {
          await rm(bundle, { force: true });
          menuAction("export-bundle");
          await waitFor("the bundle written", async () =>
            (await stat(bundle).catch(() => null)) === null ? undefined : true,
          );
          // Written whole: the file is renamed into place once complete.
          return bundledWidth();
        };
        const status = async () => (await contents.executeJavaScript(STATUS)) as string | null;

        await selectCard("150px");
        // Focused, never committed: Close Tab saves it.
        await typeWidth("175px", true);
        menuAction("close");
        await waitFor("the tab closed", async () =>
          running.tabs.list().length === 0 ? true : undefined,
        );
        assertEqual(await fileStyleOf("width"), "175px", "the file's width after Close Tab");
        assert(await openFile(running, path), "open was refused");
        assertEqual(await styleOf("width"), "175px", "the reopened width");

        // Focused at Export Bundle: in the bundle and the file, and still in the field.
        await selectCard("175px");
        await typeWidth("180px", true);
        assertEqual(await exported(), "180px", "the bundle's width, the field focused");
        assertEqual(await fileStyleOf("width"), "180px", "the file's width after the export");
        assertEqual(
          await contents.executeJavaScript(FOCUSED_VALUE),
          "180px",
          "the focused field after the export",
        );

        // Left before the export: committed by the blur.
        await typeWidth("190px", true);
        await contents.executeJavaScript(`document.activeElement.blur()`);
        assertEqual(await exported(), "190px", "the bundle's width, the field left");

        // Refused: Close Tab and the window's close are cancelled and say why; the text stays.
        const refusedBy = async (close: () => void, what: string) => {
          await typeWidth("wide", true);
          await contents.executeJavaScript(`document.querySelector(".od-status").hidden = true`);
          close();
          const told = await waitFor(`${what}'s message`, async () => {
            const shown = await status();
            return shown?.includes("“wide” in the width field") === true ? shown : undefined;
          });
          assert(told.includes("Repeat the action"), "the message does not say what to do", told);
          assertEqual(running.tabs.list().length, 1, `tabs after ${what}`);
          assertEqual(await contents.executeJavaScript(FOCUSED_VALUE), "wide", "the field's text");
          // Escape gives the draft up; nothing was written.
          await key(contents, "Escape");
          assertEqual(await fileStyleOf("width"), "190px", "the file's width");
        };
        await selectCard("190px");
        await refusedBy(() => menuAction("close"), "Close Tab");
        // A change since: the next close asks again rather than discard.
        await typeWidth("190.5px");
        await waitFor("the file's width", async () =>
          (await fileStyleOf("width")) === "190.5px" ? true : undefined,
        );
        await typeWidth("190px");
        await waitFor("the file's width", async () =>
          (await fileStyleOf("width")) === "190px" ? true : undefined,
        );
        let closed = false;
        running.window.once("closed", () => (closed = true));
        await refusedBy(() => running.window.close(), "the window's close");
        assert(!closed && !running.window.isDestroyed(), "the window closed");
        menuAction("close");
        await waitFor("the tab closed", async () =>
          running.tabs.list().length === 0 ? true : undefined,
        );
        assertEqual(await fileStyleOf("width"), "190px", "the file's width after the close");
      },
    );
  } finally {
    saves.stop();
  }
}

function center([x, y, width, height]: Rect): [number, number] {
  return [Math.round(x + width / 2), Math.round(y + height / 2)];
}
