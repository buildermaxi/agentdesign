// The checks of the Settings screen, run by `main.ts`: it takes the place of Home or of a document,
// whose page the main process hides, and what is set there is the app's alone and kept.

import { app, Menu, nativeTheme, type WebContents } from "electron";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  menuAction,
  openedDocument,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { click, key } from "./input.ts";

/** What the window's own page shows. */
const WINDOW = `(() => {
  const shown = (selector) => {
    const element = document.querySelector(selector);
    return element !== null && element.checkVisibility();
  };
  return {
    settings: shown(".od-settings"),
    home: shown(".od-home"),
    active: document.querySelector('.od-tabs [data-active="true"]')?.textContent ?? null,
    gear: document.querySelector(".od-settings-item")?.getAttribute("aria-pressed") ?? null,
  };
})()`;
type Shown = { settings: boolean; home: boolean; active: string | null; gear: string | null };

const CENTER = (selector: string) => `(() => {
  const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
  return [x + width / 2, y + height / 2];
})()`;
const PRESS = (label: string) =>
  `document.querySelector('.od-settings [aria-label=${JSON.stringify(label)}]').click()`;
const SURFACE = (selector: string) =>
  `getComputedStyle(document.querySelector(${JSON.stringify(selector)})).backgroundColor`;

/** What the app keeps of what was set. */
const kept = async (): Promise<unknown> =>
  JSON.parse(await readFile(join(app.getPath("userData"), "settings.json"), "utf8"));

export async function settingsChecks(running: RunningApp, folder: string): Promise<void> {
  const { tabs, window } = running;
  const page: WebContents = window.webContents;
  const shows = async (what: string, test: (shown: Shown) => boolean): Promise<void> => {
    let last: Shown | undefined;
    await waitFor(what, async () => {
      last = (await page.executeJavaScript(WINDOW)) as Shown;
      return test(last) ? true : undefined;
    }).catch(() => assert(false, `the window never showed ${what}`, last));
  };
  const settings = (what: string) =>
    shows(what, (s) => s.settings && !s.home && s.active === null && s.gear === "true");
  const home = (what: string) =>
    shows(what, (s) => !s.settings && s.home && s.active === "Home" && s.gear === "false");
  const press = async (selector: string) =>
    click(page, (await page.executeJavaScript(CENTER(selector))) as number[]);

  const inside = join(folder, "settings");
  await mkdir(inside);
  const path = join(inside, "shown.opendesign");
  await writeDocument(path, (exec) => void exec("createPage", { name: "One" }));
  /** Whether the document's page is what the window shows. */
  const visible = () => tabs.at(path)?.page.view.getVisible() ?? false;

  await check("Settings take Home's place, from the gear, and Escape gives it back", async () => {
    assert(await closeAll(running), "close was refused");
    await home("Home first");
    await press(".od-settings-item");
    await settings("Settings");
    await key(page, "Escape");
    await home("Home after Escape");
    menuAction("settings");
    await settings("Settings from the menu");
    await press(".od-tab-home");
    await home("Home from its tab");
  });

  await check("over a document, Settings hide its page and give it back", async () => {
    assert(await running.openPath(path), "open was refused");
    await openedDocument(running);
    assert(visible(), "the document does not show");
    menuAction("settings");
    await settings("Settings over the document");
    assert(!visible(), "the document hides Settings");
    await key(page, "Escape");
    await shows("the document again", (s) => !s.settings && s.active === "shown");
    assert(visible(), "the document is still hidden");

    // Any tab leaves Settings for what it shows, Home included.
    menuAction("settings");
    await settings("Settings again");
    // A click of a test runs a disabled item too, which a person cannot.
    await waitFor("Home to be possible from Settings", async () =>
      Menu.getApplicationMenu()?.getMenuItemById("home")?.enabled === true ? true : null,
    );
    menuAction("home");
    await home("Home, not the document Settings were over");
    menuAction("settings");
    await settings("Settings over Home");
    menuAction("tab-2");
    await shows("the document from Settings", (s) => !s.settings && s.active === "shown");
    assert(visible(), "the document does not show from Settings");
  });

  await check("the appearance changes the app at once, never the design, and is kept", async () => {
    const document = tabs.at(path)?.page.contents;
    assert(document !== undefined, "the document is not open");
    const before = await readFile(path, "utf8");
    menuAction("settings");
    await settings("Settings");
    const light = await page.executeJavaScript(SURFACE(".od-settings-card"));
    try {
      await page.executeJavaScript(PRESS("Appearance: Dark"));
      const dark = await waitFor("the dark appearance", async () => {
        const now = (await page.executeJavaScript(SURFACE(".od-settings-card"))) as string;
        return now === light ? undefined : now;
      });
      assertEqual(nativeTheme.themeSource, "dark", "what the pages follow");
      assertEqual(await kept(), { appearance: "dark" }, "what is kept");
      await waitFor("the document's page dark too", async () =>
        (await document.executeJavaScript(SURFACE(".od-panel"))) === dark ? true : undefined,
      );
      assertEqual(await readFile(path, "utf8"), before, "the design's file");
      await page.executeJavaScript(PRESS("Appearance: Light"));
      await waitFor("the light appearance", async () =>
        (await page.executeJavaScript(SURFACE(".od-settings-card"))) === light ? true : undefined,
      );
      assertEqual(await kept(), { appearance: "light" }, "what is kept then");
    } finally {
      nativeTheme.themeSource = "light";
    }
  });

  await check("the shortcuts open over Settings, whose Escape is theirs first", async () => {
    await page.executeJavaScript(
      `[...document.querySelectorAll(".od-settings button")].find((b) => b.textContent === "Show").click()`,
    );
    const listed = async () =>
      (await page.executeJavaScript(`document.querySelector(".od-palette") !== null`)) as boolean;
    await waitFor("the list", async () => ((await listed()) ? true : undefined));
    await key(page, "Escape");
    await waitFor("no list", async () => ((await listed()) ? undefined : true));
    await settings("Settings still");
    await key(page, "Escape");
    await shows("the document at the end", (s) => !s.settings && s.active === "shown");
    assert(await closeAll(running), "close was refused");
  });
}
