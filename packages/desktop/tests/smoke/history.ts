// Back and Forward (#111): what the window showed, another design, Home or Settings, from the menu, the
// keyboard and a trackpad's swipe, each as a click on its tab. What nobody went to is no step: an agent's
// file, a page loaded again, a tab closed since.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type BrowserWindow, Menu, systemPreferences, type WebContents } from "electron";
import type { RunningApp } from "../driver.ts";
import { crashPage } from "./background.ts";
import { focusRefused } from "./front.ts";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  drawn,
  menuAction,
  waitFor,
  waitForCamera,
  writeDocument,
} from "./harness.ts";
import { click, key, type Modifier, sendEvents, typeText } from "./input.ts";
import { connect, output } from "./mcp.ts";
import { NODE_RECTS } from "./scripts.ts";

type Rect = [x: number, y: number, width: number, height: number];
const IS_MAC = process.platform === "darwin";
const PLATFORM: Modifier = IS_MAC ? "meta" : "control";
const KEYS: Record<"back" | "forward", [string, Modifier[]]> = IS_MAC
  ? { back: ["[", ["meta"]], forward: ["]", ["meta"]] }
  : { back: ["Left", ["alt"]], forward: ["Right", ["alt"]] };

const SHOWN = `(() => {
  const shown = (selector) => document.querySelector(selector)?.checkVisibility() === true;
  return shown(".od-settings") ? "settings" : shown(".od-home") ? "home" : null;
})()`;
const CENTER = (selector: string) => `(() => {
  const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
  return [x + width / 2, y + height / 2];
})()`;
const enabled = () =>
  ["back", "forward"].map((id) => Menu.getApplicationMenu()?.getMenuItemById(id)?.enabled);

const rectOf = async (contents: WebContents, id: string) =>
  ((await contents.executeJavaScript(NODE_RECTS)) as Record<string, number[]>)[id] as Rect;
/** What Electron tells of three fingers: no test can move them. */
const swipe = (window: BrowserWindow, direction: string) => window.emit("swipe", {}, direction);

export async function historyChecks(running: RunningApp, folder: string): Promise<void> {
  const { tabs, server, window } = running;
  assert(server.running, "the MCP server is off");
  const inside = join(folder, "history");
  await mkdir(inside);
  const at = (name: string) => join(inside, `${name}.opendesign`);
  const bar: WebContents = window.webContents;
  await writeDocument(at("one"), (exec) => {
    const { pageId } = exec("createPage", { name: "One" });
    const { nodeId } = exec("createArtboard", { pageId, name: "One", width: 400, height: 300 });
    exec("insertHtml", {
      parent: nodeId,
      html:
        `<h1 style="margin: 40px; font-size: 28px">Title</h1>` +
        `<div style="position: absolute; left: 40px; top: 160px; width: 80px; height: 60px; background-color: #3b82f6"></div>`,
    });
  });
  for (const name of ["two", "three", "agents"]) {
    // oxlint-disable-next-line no-await-in-loop -- one file after the other
    await writeDocument(at(name), (exec) => void exec("createPage", { name }));
  }

  /** What the window shows: the name of a design, `home` or `settings`. */
  const shown = async (): Promise<string> => {
    const { active } = tabs;
    if (active !== null) return active.path.slice(inside.length + 1, -".opendesign".length);
    return String(await bar.executeJavaScript(SHOWN));
  };
  /** Waits until it shows `expected`, the menu's Back and Forward as told, and the keys there. */
  async function showsNow(expected: string, back: boolean, forward: boolean): Promise<void> {
    let last: unknown;
    await waitFor(`${expected} to show`, async () => {
      const keys = running.page.isFocused() || focusRefused();
      last = [await shown(), ...enabled(), keys];
      return JSON.stringify(last) === JSON.stringify([expected, back, forward, true])
        ? true
        : undefined;
    }).catch(() =>
      assertEqual(last, [expected, back, forward, true], "shown, Back, Forward, keys"),
    );
    const visible = tabs.list().filter((tab) => tab.page.view.getVisible());
    assertEqual(
      visible.map(({ path }) => path),
      tabs.active === null ? [] : [tabs.active.path],
      "the designs that show",
    );
  }
  const goTo = (name: string) => {
    const tab = tabs.at(at(name));
    assert(tab !== undefined, `${name} is not open`);
    tabs.activate(tab.id);
  };

  const open = async (name: string) => (await tabs.open(at(name))) && (await drawn(running));

  /** Home, one, Settings over it, two: from here, Back has these three steps at least. */
  async function visitAll(): Promise<void> {
    // Out of Settings, where the check before may have left it.
    menuAction("home");
    assert(await closeAll(running), "close was refused");
    assert(await open("one"), "open failed");
    menuAction("settings");
    await waitFor("Settings", async () => ((await shown()) === "settings" ? true : undefined));
    assert(await open("two"), "open failed");
  }

  await check(
    "Back and Forward between two designs, Home and Settings, from the menu",
    async () => {
      await visitAll();
      await showsNow("two", true, false);
      /* oxlint-disable no-await-in-loop -- one step after the other */
      for (const step of ["settings", "one", "home"]) {
        menuAction("back");
        const isFirst = step === "home";
        if (!isFirst) await showsNow(step, true, true);
        else await waitFor("Home", async () => ((await shown()) === "home" ? true : undefined));
      }
      for (const step of ["one", "settings", "two"]) {
        menuAction("forward");
        await showsNow(step, true, step !== "two");
      }
      /* oxlint-enable no-await-in-loop */
      // Nowhere to go: nothing moves.
      menuAction("forward");
      await showsNow("two", true, false);
      menuAction("back");
      menuAction("back");
      await showsNow("one", true, true);
      // Somewhere new: what was forward is gone. What shows already adds nothing.
      goTo("one");
      await showsNow("one", true, true);
      menuAction("home");
      await showsNow("home", true, false);
      menuAction("back");
      await showsNow("one", true, true);
    },
  );

  await check("Escape in Settings gone back to leaves them for what showed", async () => {
    await visitAll();
    menuAction("back");
    await showsNow("settings", true, true);
    await key(bar, "Escape");
    await showsNow("two", true, false);
    menuAction("back");
    await showsNow("settings", true, true);
  });

  await check(
    "a closed tab is skipped, an agent's file and a page loaded again are not steps",
    async () => {
      await visitAll();
      assert(await open("three"), "open failed");
      assert(await tabs.close(tabs.at(at("two"))!.id), "close was refused");
      await showsNow("three", true, false);
      const agent = await connect(server.running ? server.url : "", "history-agent");
      try {
        output(await agent.call("open_file", { path: at("agents") }));
        output(await agent.call("create_file", { path: at("made") }));
        const behind = await waitFor("the agent's tabs", async () =>
          tabs.at(at("made")) === undefined ? undefined : tabs.at(at("agents")),
        );
        await running.agree(behind);
        await crashPage(behind.page.contents);
        await running.agree(behind);
        await crashPage(running.page);
        await running.agree();
        await showsNow("three", true, false);
        menuAction("back");
        await showsNow("settings", true, true);
        menuAction("back");
        await showsNow("one", true, true);
      } finally {
        await agent.close();
      }
    },
  );

  await check(
    "a text being typed and a drag end as with a click on a tab, nothing lost",
    async () => {
      await visitAll();
      menuAction("back");
      menuAction("back");
      await showsNow("one", true, true);
      const { page, controller } = running;
      const read = await controller.host.read();
      assert(read.ok, "the design does not answer", read);
      const nodes = Object.entries(read.document.nodes);
      const title = nodes.find(([, { tag }]) => tag === "h1")![0];
      const box = nodes.find(([, { styles }]) => styles["position"] === "absolute")![0];
      await waitForCamera(running, "at rest");
      const [x, y, width, height] = await rectOf(page, title);
      await click(page, [x + Math.min(width / 2, 12), y + height / 2], [PLATFORM]);
      await key(page, "Enter");
      await typeText(page, "Kept");
      // The keyboard's own, while the text has the keys.
      await key(page, ...KEYS.back);
      await waitFor("Home", async () => ((await shown()) === "home" ? true : undefined));
      const inOne = async (id: string) => {
        const tab = tabs.at(at("one"))!;
        await running.agree(tab);
        const now = await tab.controller.host.read();
        assert(now.ok, "the design behind does not answer", now);
        return now.document.nodes[id]!;
      };
      const text = await inOne(title);
      assert(text.type === "Text" && text.text.includes("Kept"), "what was typed", text);

      await key(bar, ...KEYS.forward);
      await showsNow("one", true, true);
      await drawn(running);
      const [left, top, w, h] = await rectOf(page, box);
      const from = { x: Math.round(left + w / 2), y: Math.round(top + h / 2) };
      await click(page, [from.x, from.y], [PLATFORM]);
      const press = { button: "left", clickCount: 1 } as const;
      await sendEvents(page, [{ type: "mouseDown", ...from, ...press }]);
      for (const by of [10, 20, 30]) {
        // oxlint-disable-next-line no-await-in-loop -- one move after the other
        await sendEvents(page, [
          { type: "mouseMove", x: from.x + by, y: from.y, modifiers: ["leftbuttondown", PLATFORM] },
        ]);
      }
      menuAction("back");
      await waitFor("Home", async () => ((await shown()) === "home" ? true : undefined));
      const moved = await inOne(box);
      assert(moved.styles["left"] !== "40px", "the drag is not in the design", moved.styles);
      menuAction("forward");
      await showsNow("one", true, true);
      await sendEvents(page, [{ type: "mouseUp", ...from, ...press }]);
      assertEqual(
        (await inOne(box)).styles["left"],
        moved.styles["left"],
        "the drag, once released",
      );
    },
  );

  await check("three fingers go back and forward, two on Home and Settings of a Mac", async () => {
    await visitAll();
    await showsNow("two", true, false);
    swipe(window, "up");
    swipe(window, "left");
    await showsNow("settings", true, true);
    swipe(window, "right");
    await showsNow("two", true, false);
    swipe(window, "left");
    await showsNow("settings", true, true);

    const two = (deltaX: number) => {
      const [x, y] = middle as [number, number];
      for (let i = 0; i < 6; i++) {
        const precise = { hasPreciseScrollingDeltas: true, canScroll: true };
        bar.sendInputEvent({ type: "mouseWheel", x, y, deltaX, deltaY: 0, ...precise });
      }
    };
    const middle = (await bar.executeJavaScript(CENTER(".od-settings"))) as number[];
    const goes = IS_MAC && systemPreferences.isSwipeTrackingFromScrollEventsEnabled();
    // Electron's `deltaX` is what the content moves by: to the right, as a swipe back.
    two(40);
    if (goes) await showsNow("one", true, true);
    else {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await showsNow("settings", true, true);
    }
  });

  await check("a tab's name being typed is given to the file, and Back goes", async () => {
    await visitAll();
    menuAction("rename");
    await waitFor("the field of the name", async () =>
      (await bar.executeJavaScript(`document.activeElement?.className.includes("rename")`)) === true
        ? true
        : undefined,
    );
    await bar.executeJavaScript(`document.activeElement.select()`);
    await typeText(bar, "named");
    menuAction("back");
    menuAction("back");
    await showsNow("one", true, true);
    await waitFor("the new name", async () => tabs.at(at("named")));
    menuAction("forward");
    menuAction("forward");
    await showsNow("named", true, false);
    menuAction("home");
    assert(await closeAll(running), "close was refused");
  });
}
