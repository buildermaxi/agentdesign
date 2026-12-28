// The command palette's checks of the smoke test (#77): every item of the application menu is an
// action of the registry, the menu enables its items from what the renderer says may run, and
// opening the palette, typing part of an action's name and pressing Enter runs it.

import { ACTIONS } from "@opendesign/core";
import { Menu, type MenuItem } from "electron";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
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
import { key, typeText } from "./input.ts";

/** The platform modifier: ⌘ on a Mac, Ctrl elsewhere. */
const PLATFORM = process.platform === "darwin" ? "meta" : "control";
const IDS: ReadonlySet<string> = new Set(ACTIONS.map((action) => action.id));

const PALETTE_INPUT = `document.activeElement?.classList.contains("od-palette-input") === true`;

function item(id: string): MenuItem {
  const found = Menu.getApplicationMenu()?.getMenuItemById(id);
  assert(found !== null && found !== undefined, `no menu item ${id}`);
  return found;
}

export async function paletteChecks(running: RunningApp, folder: string): Promise<void> {
  const contents = live(() => running.page);
  await check("every item of the application menu is an action of the registry", async () => {
    const menu = Menu.getApplicationMenu();
    assert(menu !== null, "no application menu");
    for (const top of menu.items) {
      // The Mac's app menu is Electron's own. A built menu names its role in lower case.
      if (top.role?.toLowerCase() === "appmenu") continue;
      for (const entry of top.submenu?.items ?? []) {
        if (entry.type === "separator") continue;
        assert(
          IDS.has(entry.id),
          `the menu item ${top.label} → ${entry.label} is no action`,
          entry.id,
        );
      }
    }
  });

  await check(
    "the palette, opened by its shortcut, runs an action typed in part with Enter",
    async () => {
      const path = join(folder, "palette.opendesign");
      await writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "Palette" });
        exec("createArtboard", { pageId, name: "Board", width: 200, height: 200 });
      });
      assert(await openFile(running, path), "open was refused");
      await openedDocument(running);
      // Nothing selected: Duplicate is off in the menu too.
      await waitFor("Duplicate disabled", async () =>
        item("duplicate").enabled ? undefined : true,
      );
      menuAction("select-all");
      await waitFor("Duplicate enabled", async () =>
        item("duplicate").enabled ? true : undefined,
      );

      await key(contents, "K", [PLATFORM]);
      await waitFor("the palette's field focused", async () =>
        (await contents.executeJavaScript(PALETTE_INPUT)) === true ? true : undefined,
      );
      // While it is open, the canvas's items are off.
      await waitFor("Duplicate disabled under the palette", async () =>
        item("duplicate").enabled ? undefined : true,
      );
      await typeText(contents, "dupl");
      await key(contents, "Return");
      const doc = await waitFor("the artboard duplicated", async () => {
        const read = await running.controller.host.read();
        if (!read.ok) return undefined;
        const boards = Object.values(read.document.nodes).filter((node) => node.name === "Board");
        return boards.length === 2 ? read.document : undefined;
      });
      assertEqual(
        await contents.executeJavaScript(`document.querySelector(".od-palette-input") === null`),
        true,
        "the palette closed",
      );
      assert(Object.keys(doc.nodes).length === 2, "only the artboard was copied", doc.nodes);
    },
  );

  await check("with no document open, Undo in the palette's field is the field's", async () => {
    assert(await closeAll(running), "close was refused");
    await key(contents, "K", [PLATFORM]);
    await waitFor("the palette's field focused", async () =>
      (await contents.executeJavaScript(PALETTE_INPUT)) === true ? true : undefined,
    );
    await waitFor("Undo enabled for the field", async () =>
      item("undo").enabled ? true : undefined,
    );
    await typeText(contents, "zo");
    await key(contents, "Z", [PLATFORM]);
    await waitFor("the typing undone", async () =>
      (await contents.executeJavaScript(`document.activeElement.value`)) === "zo"
        ? undefined
        : true,
    );
    await key(contents, "Escape");
    assertEqual(
      await contents.executeJavaScript(`document.querySelector(".od-palette-input") === null`),
      true,
      "the palette closed",
    );
  });
}
