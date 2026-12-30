// The toolbar's checks of the smoke test (#171), with real input events: a frame drawn with the
// Frame tool, a PNG file dropped from the system, an image, SVG and HTML pasted from the system's
// clipboard, artboards aligned from the bar's menu, and the bar itself: at the bottom center of the
// canvas, over nothing that Zoom to Fit shows.

import { getChildren, getPages, readImageHeader } from "@opendesign/core";
import { clipboard, ClipboardItem } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  check,
  drawn,
  execute,
  live,
  menuAction,
  openedDocument,
  openFile,
  resizeContent,
  restoringSize,
  waitFor,
  waitForCamera,
  writeDocument,
} from "./harness.ts";
import { click, key, sendEvents } from "./input.ts";
import { copyClipboard, wholeCopy } from "./mcp.ts";
import { NEXT_FRAMES, NODE_RECTS } from "./scripts.ts";

type Rect = [x: number, y: number, width: number, height: number];

const BAR = `(() => {
  const box = (element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x, y, width, height];
  };
  const bar = document.querySelector(".od-toolbar");
  if (bar === null) return null;
  return {
    bar: box(bar),
    // What the panels leave of it.
    canvas: box(document.querySelector(".od-canvas-free")),
    pressed: [...bar.querySelectorAll('[aria-pressed="true"]')].map((one) => one.ariaLabel),
    zoom: document.querySelector(".od-toolbar-zoom button").textContent,
    // Two lines, or a bar wider than its buttons, would show here.
    overflow: bar.scrollWidth > bar.clientWidth || bar.scrollHeight > bar.clientHeight,
  };
})()`;
type Bar = {
  bar: Rect;
  canvas: Rect;
  pressed: string[];
  zoom: string;
  overflow: boolean;
};

/** The middle of the bar's button whose name starts with `name`. */
const BUTTON = (name: string) => `(() => {
  const found = document.querySelector('.od-toolbar [aria-label^=${JSON.stringify(name)}]');
  const { x, y, width, height } = found.getBoundingClientRect();
  return [x + width / 2, y + height / 2];
})()`;

/** The bar's open menu: its box, and the middle of option `id`; \`null\` while it is closed. */
const MENU = (id: string) => `(() => {
  const menu = document.querySelector(".od-action-menu");
  if (menu === null) return null;
  const box = menu.getBoundingClientRect();
  const row = menu.querySelector('[data-value="${id}"]').getBoundingClientRect();
  return {
    menu: [box.x, box.y, box.width, box.height],
    option: [row.x + row.width / 2, row.y + row.height / 2],
  };
})()`;

const MESSAGE = `(() => {
  const box = document.querySelector(".od-message-box");
  return box === null ? null : box.textContent;
})()`;

/** The middle of the message's Close button; `null` with no message. */
const CLOSE_MESSAGE = `(() => {
  const close = document.querySelector('.od-message-box [aria-label="Close"]');
  if (close === null) return null;
  const { x, y, width, height } = close.getBoundingClientRect();
  return [x + width / 2, y + height / 2];
})()`;

/** Where the message ends, down the window. */
const MESSAGE_BOTTOM = `document.querySelector(".od-message-box").getBoundingClientRect().bottom`;

/** The natural size of the image node `id`, once it is loaded. */
const NATURAL = (id: string) => `(() => {
  const image = document.querySelector('[data-od-id="${id}"]');
  return image?.naturalWidth > 0 ? [image.naturalWidth, image.naturalHeight] : null;
})()`;

/** The artboards, small, open at 100%: closer than that, the fit asked for has been made. */
const closer = (state: { zoom: number }) => state.zoom > 1;

export async function toolChecks(running: RunningApp, folder: string, photo: string) {
  const contents = live(() => running.page);
  const bytes = await readFile(photo);
  const header = readImageHeader(bytes);
  assert(header.ok, "the photo has no header");
  const path = join(folder, "tools.opendesign");
  const ids: Record<string, string> = {};
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Tools" });
    for (const [name, x, y] of [
      ["One", 0, 0],
      ["Two", 300, 60],
    ] as const) {
      const input = { pageId, name, width: 240, height: 200 };
      ids[name] = exec("createArtboard", input).nodeId as string;
      exec("setArtboardPositions", { positions: [{ nodeId: ids[name], x, y }] });
    }
  });
  assert(await openFile(running, path), "open was refused");

  const bar = async () => (await contents.executeJavaScript(BAR)) as Bar;
  const rectOf = async (id: string): Promise<Rect> => {
    await contents.executeJavaScript(NEXT_FRAMES);
    const rects = (await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>;
    assert(rects[id] !== undefined, `${id} is not in the scene`);
    return rects[id];
  };
  const doc = () => openedDocument(running);
  const children = async (parent: string) => getChildren(await doc(), parent);
  const pageOf = async () => getPages(await doc())[0] as string;
  /** The nodes under `parent` that \`act\` adds. */
  const addedIn = async (parent: string, act: () => Promise<void>): Promise<string[]> => {
    const before = new Set(await children(parent));
    await act();
    try {
      return await waitFor("a new node", async () => {
        const now = (await children(parent)).filter((id) => !before.has(id));
        return now.length > 0 ? now : undefined;
      });
    } catch (error) {
      const shown = (await contents.executeJavaScript(MESSAGE)) as string | null;
      assert(false, (error as Error).message, { message: shown });
    }
  };
  /** The artboards' tops on the page. */
  const tops = async () => {
    const { relations } = await doc();
    return (await children(await pageOf())).map((id) => relations[id]!.position!.y);
  };
  const undo = async () => {
    const undone = await running.controller.undo();
    assert(undone.ok, "Undo failed", undone);
  };
  const press = async (name: string) =>
    click(contents, (await contents.executeJavaScript(BUTTON(name))) as number[]);

  await check("the toolbar floats at the bottom center, clear of what Fit shows", async () => {
    menuAction("zoom-to-fit");
    const { zoom } = await waitForCamera(running, "fitted", closer);
    const shown = await bar();
    const [x, y, width, height] = shown.bar;
    const [left, top, across, down] = shown.canvas;
    assertEqual([height, top + down - (y + height)], [56, 34], "its height, and from the bottom");
    assert(Math.abs(x + width / 2 - (left + across / 2)) <= 1, "it is not centered", shown);
    assert(!shown.overflow, "its buttons do not fit", shown);
    assertEqual(shown.zoom, `${Math.round(zoom * 100)}%`, "the zoom shown");
    const boxes = await Promise.all([rectOf(ids.One as string), rectOf(ids.Two as string)]);
    for (const box of boxes) {
      assert(box[1] + box[3] <= y, "it covers an artboard", { box, bar: shown.bar });
    }

    // Artboards that the height of the canvas limits, down to the margin of Fit.
    const two = ids.Two as string;
    const tall = { nodeIds: [two], declarations: [{ property: "height", value: "4000px" }] };
    await execute(running, "setStyles", tall);
    await drawn(running);
    menuAction("zoom-to-fit");
    await waitForCamera(running, "fitted to the tall one", (state) => state.zoom < zoom);
    const box = await rectOf(two);
    const clear = y - (box[1] + box[3]);
    assert(clear >= 4 && clear <= 12, "the tall artboard's end is not just above it", {
      box,
      bar: shown.bar,
    });
    await undo();
    await drawn(running);
    menuAction("zoom-to-fit");
    await waitForCamera(running, "fitted again", closer);
  });

  await check(
    "in a narrow canvas, the toolbar's buttons stay in it, and it in the canvas",
    async () => {
      /** The bar once the canvas is that wide: the tab's page has its size after the window's. */
      const barAt = (across: number) =>
        waitFor(`the canvas ${across} px wide`, async () => {
          const now = await bar();
          return now.canvas[2] === across ? now : undefined;
        });
      const full = (await bar()).canvas[2];
      await restoringSize(running, async (window, height) => {
        const around = window - full;
        for (const across of [440, 380, 320]) {
          // oxlint-disable-next-line no-await-in-loop -- one size of the window at a time
          await resizeContent(running, around + across, height);
          // oxlint-disable-next-line no-await-in-loop -- one size of the window at a time
          const shown = await barAt(across);
          assert(!shown.overflow, "its buttons do not fit", shown);
          const [left, right] = [shown.bar[0], shown.bar[0] + shown.bar[2]];
          const [from, to] = [shown.canvas[0], shown.canvas[0] + across];
          assert(left >= from && right <= to, "it is not in the canvas", shown);
          assert(Math.abs(left - from - (to - right)) <= 1, "it is not centered", shown);
        }
      });
      await barAt(full);
    },
  );

  await check("the bars on several lines cover neither what Fit shows nor a message", async () => {
    const two = ids.Two as string;
    const tall = { nodeIds: [two], declarations: [{ property: "height", value: "4000px" }] };
    await execute(running, "setStyles", tall);
    const previous = await copyClipboard();
    const around = running.window.getContentSize()[0]! - (await bar()).canvas[2];
    try {
      await restoringSize(running, async (_, height) => {
        for (const across of [480, 275, 175]) {
          /* oxlint-disable no-await-in-loop -- one size of the window at a time */
          await resizeContent(running, around + across, height);
          await waitFor(`the canvas ${across} px wide`, async () =>
            (await bar()).canvas[2] === across ? true : undefined,
          );
          menuAction("zoom-to-fit");
          await waitFor(`the tall artboard just above the bars at ${across}`, async () => {
            const [, y, , long] = await rectOf(two);
            const clear = (await bar()).bar[1] - (y + long);
            return clear >= 4 && clear <= 12 ? true : undefined;
          });
          await clipboard.write([new ClipboardItem({ "text/plain": "Only words" })]);
          contents.paste();
          const close = await waitFor(
            "the message",
            async () =>
              ((await contents.executeJavaScript(CLOSE_MESSAGE)) as number[] | null) ?? undefined,
          );
          await click(contents, close);
          await waitFor(`the message closed at ${across}`, async () =>
            (await contents.executeJavaScript(MESSAGE)) === null ? true : undefined,
          );
          assertEqual((await bar()).pressed, ["Move Tool"], "the tool, which was not pressed");
          /* oxlint-enable no-await-in-loop */
        }
      });
    } finally {
      if (previous.length === 0) clipboard.clear();
      else await clipboard.write(previous);
    }
    await undo();
    await drawn(running);
    menuAction("zoom-to-fit");
    await waitForCamera(running, "fitted again", closer);
  });

  await check("F draws a frame in the artboard it starts in, with the size drawn", async () => {
    menuAction("zoom-to-100");
    await waitForCamera(running, "at 100%", (state) => state.zoom === 1);
    const one = ids.One as string;
    const [x, y] = await rectOf(one);
    const at = (dx: number, dy: number) => ({
      x: Math.round(x + dx),
      y: Math.round(y + dy),
      button: "left" as const,
    });
    await key(contents, "F");
    assertEqual((await bar()).pressed, ["Frame Tool"], "the tool pressed");
    const [id] = await addedIn(one, async () => {
      await sendEvents(contents, [
        { type: "mouseMove", ...at(40, 40) },
        { type: "mouseDown", ...at(40, 40), clickCount: 1 },
      ]);
      await sendEvents(contents, [{ type: "mouseMove", ...at(160, 110) }]);
      await sendEvents(contents, [{ type: "mouseUp", ...at(160, 110), clickCount: 1 }]);
    });
    const box = await rectOf(id as string);
    assertEqual(box.slice(2).map(Math.round), [120, 70], "its size on the canvas");
    assertEqual((await bar()).pressed, ["Move Tool"], "the tool after");
    await undo();
    assertEqual(await children(one), [], "the artboard after one Undo");
  });

  await check("a PNG file dropped on the canvas is an Image of the library", async () => {
    const one = ids.One as string;
    const [x, y] = await rectOf(one);
    const drag = async (file: string) => {
      const data = { items: [], files: [file], dragOperationsMask: 1 };
      const at = { x: Math.round(x + 30), y: Math.round(y + 30) };
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        // oxlint-disable-next-line no-await-in-loop -- the steps of one drag
        await contents.debugger.sendCommand("Input.dispatchDragEvent", { type, ...at, data });
      }
    };
    contents.debugger.attach("1.3");
    try {
      const [id] = await addedIn(one, () => drag(photo));
      const node = (await doc()).nodes[id as string]!;
      assert(node.type === "Image", "it is not an Image", node);
      const hash = node.src.slice("asset://".length);
      const stored = await running.inside.readImage(hash);
      assert(stored !== null && Buffer.from(stored).equals(bytes), "not the file's bytes");
      const scale = Math.min(1, 240 / header.width);
      const size = [header.width, header.height].map((side) => Math.round(side * scale));
      assertEqual((await rectOf(id as string)).slice(2).map(Math.round), size, "its size");
      await undo();
      assertEqual(await children(one), [], "the artboard after one Undo");

      // A 5 × 3 photo that its EXIF orientation (6) shows on its side.
      const photograph = await readFile(join(dirname(photo), "image.jpg"));
      const exif =
        "ffe10022457869660000" + // APP1, its length, "Exif"
        "49492a00080000000100" + // TIFF, little-endian, one tag
        "120103000100000006000000" + // Orientation: 6
        "00000000";
      const turned = join(folder, "turned.jpg");
      const [start, rest] = [photograph.subarray(0, 2), photograph.subarray(2)];
      await writeFile(turned, Buffer.concat([start, Buffer.from(exif, "hex"), rest]));
      const [portrait] = await addedIn(one, () => drag(turned));
      const natural = await waitFor(
        "the photo",
        async () =>
          ((await contents.executeJavaScript(NATURAL(portrait as string))) as number[] | null) ??
          undefined,
      );
      assertEqual(natural, [3, 5], "the size Chromium shows the photo at");
      const { styles } = (await doc()).nodes[portrait as string]!;
      assertEqual([styles.width, styles.height], ["3px", "5px"], "its size");
      await undo();

      const text = join(folder, "notes.txt");
      await writeFile(text, "not an image");
      await drag(text);
      const message = await waitFor(
        "the refusal",
        async () => ((await contents.executeJavaScript(MESSAGE)) as string | null) ?? undefined,
      );
      assert(message.includes("notes.txt"), "the message does not name the file", message);
      const end = (await contents.executeJavaScript(MESSAGE_BOTTOM)) as number;
      const { bar: box } = await bar();
      assert(end <= box[1] - 4, "the message is not clear of the bar", { end, box });
      assertEqual(await children(one), [], "the artboard after a refused drop");
    } finally {
      contents.debugger.detach();
    }
  });

  await check("an image, SVG and HTML are pasted from the system's clipboard", async () => {
    const one = ids.One as string;
    const [x, y] = await rectOf(one);
    await click(contents, [x + 200, y + 150]);
    const previous = await copyClipboard();
    const paste = (formats: Record<string, string | Blob>) =>
      addedIn(one, async () => {
        await clipboard.write([new ClipboardItem(formats)]);
        // The artboard, selected again: what was pasted before is undone.
        await click(contents, [x + 200, y + 150]);
        contents.paste();
      });
    try {
      const png = new Blob([bytes], { type: "image/png" });
      const [image] = await paste({ "image/png": png });
      const pasted = (await doc()).nodes[image as string]!;
      assert(pasted.type === "Image", "it is not an Image", pasted);
      assertEqual(pasted.styles.width !== undefined, true, "it has a size");
      await undo();

      const markup = '<svg viewBox="0 0 8 8" width="8" height="8"><path d="M0 0h8v8z"/></svg>';
      const [svg] = await paste({ "text/plain": markup });
      assertEqual((await doc()).nodes[svg as string]!.type, "Svg", "the type of pasted markup");
      await undo();

      const [first] = await paste({
        "text/html": '<p style="color: rgb(255, 0, 0); float: left">Pasted</p>',
      });
      const text = (await doc()).nodes[first as string]!;
      assert(text.type === "Text" && text.text === "Pasted", "it is not the paragraph", text);
      const message = (await contents.executeJavaScript(MESSAGE)) as string | null;
      assert(message?.includes("float") === true, "the diagnostic is not shown", message);
      await undo();

      // A transform of its own shows the second elsewhere than its offsets say.
      const square = "position: absolute; width: 20px; height: 20px";
      const pair = await paste({
        "text/plain":
          `<div style="${square}; left: 10px; top: 10px"></div>` +
          `<div style="${square}; right: 50%; top: 60px; transform: translate(50%, 5px)"></div>`,
      });
      assertEqual(pair.length, 2, "the squares pasted");
      menuAction("align-left");
      const left = (await rectOf(pair[0] as string))[0];
      await waitFor("the squares aligned", async () =>
        Math.abs((await rectOf(pair[1] as string))[0] - left) < 0.01 ? true : undefined,
      );
      await undo();
      await undo();
    } finally {
      if (previous.length === 0) clipboard.clear();
      else await clipboard.write(previous);
    }
  });

  await check(
    "layers are copied, cut and pasted with the keys, in a design and in another",
    async () => {
      const one = ids.One as string;
      const mod = process.platform === "darwin" ? ("meta" as const) : ("control" as const);
      const previous = await copyClipboard();
      const other = join(folder, "tools-other.opendesign");
      let board = "";
      await writeDocument(other, (exec) => {
        const { pageId } = exec("createPage", { name: "Other" });
        const input = { pageId, name: "There", width: 240, height: 200 };
        board = exec("createArtboard", input).nodeId as string;
      });
      try {
        const stored = await running.inside.addImage(new Uint8Array(bytes));
        assert(stored.ok, "the library refused the photo", stored);
        const html =
          '<div data-od-name="Kit" style="width: 80px; height: 60px; background-color: rgb(0, 0, 255)">' +
          `<img data-od-name="Photo" alt="" src="${stored.src}" style="width: 20px; height: 20px"></div>`;
        const [kit] = await addedIn(one, async () => {
          await execute(running, "insertHtml", { parent: one, html });
        });
        const [x, y] = await rectOf(kit as string);
        const select = () => click(contents, [x + 60, y + 50], [mod]);
        await select();
        await clipboard.write([new ClipboardItem({ "text/plain": "before" })]);
        await key(contents, "C", [mod]);
        const { images } = (await wholeCopy()).layers;
        const [image] = images.values();
        assert(image !== undefined && "data" in image, "the image is not in the copy", image);
        assert(Buffer.from(image.data, "base64").equals(bytes), "they are not the file's bytes");

        const [second] = await addedIn(one, () => key(contents, "V", [mod]));
        assertEqual(await children(one), [kit, second], "the copy, beside what it is of");
        assertEqual((await doc()).nodes[second as string]!.name, "Kit", "its name");
        await undo();
        assertEqual(await children(one), [kit], "the artboard after one Undo");

        await select();
        await clipboard.write([new ClipboardItem({ "text/plain": "before" })]);
        await key(contents, "X", [mod]);
        await waitFor("the layers to go", async () =>
          (await children(one)).length === 0 ? true : undefined,
        );
        await wholeCopy();
        await undo();
        assertEqual(await children(one), [kit], "the artboard once the cut is undone");

        // In another design, whose page is another one: the clipboard is all it has.
        assert(await openFile(running, other), "open was refused");
        await drawn(running);
        const [bx, by] = await rectOf(board);
        await click(contents, [bx + 100, by + 100], [mod]);
        const [there] = await addedIn(board, () => key(contents, "V", [mod]));
        await waitFor("the picture there", async () => {
          const [photograph] = await children(there as string);
          return (await contents.executeJavaScript(NATURAL(photograph as string))) ?? undefined;
        });
        assertEqual(await contents.executeJavaScript(MESSAGE), null, "what is said of the paste");

        assert(await openFile(running, path), "open was refused");
        await drawn(running);
        const last = { nodeIds: [kit as string] };
        await execute(running, "deleteNodes", last);
        menuAction("zoom-to-fit");
        await waitForCamera(running, "fitted again");
      } finally {
        if (previous.length === 0) clipboard.clear();
        else await clipboard.write(previous);
      }
    },
  );

  await check("the bar's menu aligns two artboards, and opens above the bar", async () => {
    menuAction("zoom-to-fit");
    await waitForCamera(running, "fitted");
    menuAction("select-all");
    await press("Align and distribute");
    type Menu = { menu: Rect; option: number[] };
    const opened = await waitFor(
      "the menu",
      async () =>
        ((await contents.executeJavaScript(MENU("align-top"))) as Menu | null) ?? undefined,
    );
    const { bar: box } = await bar();
    assert(
      opened.menu[1] >= 0 && opened.menu[1] + opened.menu[3] <= box[1],
      "it is not above the bar",
      { opened, box },
    );
    await click(contents, opened.option);
    await waitFor("the artboards aligned", async () =>
      (await tops()).every((top) => top === 0) ? true : undefined,
    );
    await undo();
    assertEqual(await tops(), [0, 60], "their tops after one Undo");
    // The button let the focus go: Space is the canvas's.
    await sendEvents(contents, [{ type: "keyDown", keyCode: "Space" }]);
    assertEqual((await bar()).pressed, ["Hand Tool"], "the tool while Space is held");
    await sendEvents(contents, [{ type: "keyUp", keyCode: "Space" }]);
    assertEqual((await bar()).pressed, ["Move Tool"], "the tool after Space");
  });
}
