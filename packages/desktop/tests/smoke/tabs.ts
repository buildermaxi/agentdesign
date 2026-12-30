// The tab checks of the smoke test (#167): three documents, each with its own undo, selection,
// camera and saves; an agent that keeps writing to a document the human no longer looks at; the
// bar itself, with real clicks and drags; and quitting while a tab behind cannot be saved.

import { type Document, getPages, serializeDocument, TAB_BAR_HEIGHT } from "@opendesign/core";
import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { Menu, webContents, WebContentsView, type WebContents } from "electron";
import { DOCUMENT_URL } from "../../src/renderer-protocol.ts";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  type CameraState,
  cameraState,
  check,
  closeAll,
  drawn,
  execute,
  menuAction,
  openedDocument,
  waitFor,
  waitForCamera,
  writeDocument,
  resizeContent,
  restoringSize,
} from "./harness.ts";
import { click, key, type Modifier, pressMacMenu, sendEvents } from "./input.ts";
import { killRenderer } from "./kill-renderer.ts";
import { connect, failure, output } from "./mcp.ts";
import { NODE_RECTS, STATUS, TAB_BAR } from "./scripts.ts";

/** The platform modifier: ⌘ on a Mac, Ctrl elsewhere. */
const PLATFORM: Modifier = process.platform === "darwin" ? "meta" : "control";

type Bar = {
  home: { active: boolean; center: [number, number] };
  tabs: {
    name: string;
    active: boolean;
    unsaved: boolean;
    agents: string | null;
    center: [number, number];
    close: [number, number];
  }[];
  /** Home, below the bar. */
  homeShown: boolean;
};

const enabled = (action: string) => Menu.getApplicationMenu()?.getMenuItemById(action)?.enabled;

/** Passes a bar with these tabs, in this order. */
const isOrder = (order: readonly string[]) => (shown: Bar) =>
  JSON.stringify(shown.tabs.map(({ name }) => name)) === JSON.stringify(order);

/** Passes a bar that shows the tab `name` as the active one (`null`: Home). */
const isActive = (name: string | null) => (shown: Bar) =>
  shown.home.active === (name === null) &&
  shown.tabs.every((entry) => entry.active === (entry.name === name));

const tabOf = (shown: Bar, name: string) => {
  const found = shown.tabs.find((entry) => entry.name === name);
  assert(found !== undefined, `no ${name} in the bar`, shown);
  return found;
};

/** Writes a document with one artboard named `name` holding one box, and gives the box's ID. */
async function writeBoxed(path: string, name: string): Promise<{ pageId: string; box: string }> {
  let made = { pageId: "", box: "" };
  await writeDocument(
    path,
    (exec) => {
      const pageId = exec("createPage", { name }).pageId as string;
      const board = exec("createArtboard", { pageId, name, width: 400, height: 300 }).nodeId;
      const { nodeIds } = exec("insertHtml", {
        parent: board,
        html: `<div style="width: 200px; height: 150px; background-color: #3b82f6"></div>`,
      }) as unknown as { nodeIds: string[] };
      made = { pageId, box: nodeIds[0] as string };
    },
    name,
  );
  return made;
}

export async function tabChecks(running: RunningApp, folder: string): Promise<void> {
  const { tabs, server } = running;
  assert(server.running, "the MCP server is off");
  const { url } = server;
  const bar: WebContents = running.window.webContents;
  const inside = join(folder, "tabs");
  await mkdir(inside);
  const names = ["alpha", "beta", "gamma"] as const;
  const paths = names.map((name) => join(inside, `${name}.opendesign`));
  const made: Awaited<ReturnType<typeof writeBoxed>>[] = [];
  for (const [i, path] of paths.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other: the IDs differ by time.
    made.push(await writeBoxed(path, names[i] as string));
  }
  const tab = (index: number) => {
    const found = tabs.at(paths[index] as string);
    assert(found !== undefined, `${names[index]} is not open`);
    return found;
  };
  const documentOf = async (index: number): Promise<Document> => {
    const read = await tab(index).controller.host.read();
    assert(read.ok, `${names[index]} does not answer`, read);
    return read.document;
  };
  const selectionOf = async (index: number) => {
    const selection = await tab(index).controller.host.selection();
    assert(selection.ok, `${names[index]} does not answer`, selection);
    return selection.nodeIds;
  };
  const readBar = async () => (await bar.executeJavaScript(TAB_BAR)) as Bar;
  /** Waits for the bar to pass `test`. */
  const barShows = async (what: string, test: (shown: Bar) => boolean): Promise<Bar> => {
    let last: Bar | undefined;
    try {
      return await waitFor(what, async () => {
        last = await readBar();
        return test(last) ? last : undefined;
      });
    } catch {
      assert(false, `the bar never showed ${what}`, last);
    }
  };

  await check("three files open in three tabs, each page below the bar, Home hidden", async () => {
    assert(await closeAll(running), "close was refused");
    const none = await barShows("Home alone", (shown) => shown.tabs.length === 0);
    assert(none.home.active && none.homeShown, "Home does not show", none);
    for (const path of paths) {
      // oxlint-disable-next-line no-await-in-loop -- in this order.
      const opened = await tabs.open(path);
      assert(opened, "open failed");
    }
    const shown = await barShows("the three tabs", isOrder(names));
    assert(isActive("gamma")(shown), "the last one opened is not shown", shown);
    assert(!shown.homeShown, "Home still shows behind the document", shown);
    const [width, height] = running.window.getContentSize() as [number, number];
    for (const [i] of paths.entries()) {
      assertEqual(
        tab(i).page.view.getBounds(),
        { x: 0, y: TAB_BAR_HEIGHT, width, height: height - TAB_BAR_HEIGHT },
        `where ${names[i]} is`,
      );
      assertEqual(tab(i).page.view.getVisible(), i === 2, `${names[i]} visible`);
    }
    // Resized while the page of a tab to come loads: it has the size of the window all the same.
    assert(await tabs.close(tab(2).id), "close was refused");
    await restoringSize(running, async () => {
      const opening = tabs.open(paths[2] as string);
      await resizeContent(running, 1000, 600);
      assert(await opening, "open failed");
      const resized = { x: 0, y: TAB_BAR_HEIGHT, width: 1000, height: 600 - TAB_BAR_HEIGHT };
      assertEqual(tab(2).page.view.getBounds(), resized, "the page resized as it loaded");
    });
    // The menu follows the tabs on each page, with no input there since they opened.
    for (const id of [tab(0).id, null]) {
      tabs.activate(id);
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      await waitFor("the menu's tabs", async () => {
        return enabled("next-tab") && enabled("tab-4") && enabled("tab-5") === false
          ? true
          : undefined;
      });
    }
    // Opening one that is open shows its tab.
    assert(await tabs.open(paths[0] as string), "open again failed");
    assertEqual(tabs.list().length, 3, "tabs after opening one again");
    await barShows("alpha active", isActive("alpha"));
  });

  await check(
    "each document keeps its undo, its selection and its camera across switches, and saves alone",
    async () => {
      const cameras: CameraState[] = [];
      const colors = ["#ff0000", "#00ff00", "#0000ff"];
      const colorOf = async (index: number) =>
        (await documentOf(index)).nodes[made[index]?.box as string]?.styles["background-color"];
      for (const [i, { box }] of made.entries()) {
        /* oxlint-disable no-await-in-loop -- a human goes from one tab to the next. */
        tabs.activate(tab(i).id);
        await drawn(running);
        const contents = tab(i).page.contents;
        const rects = (await contents.executeJavaScript(NODE_RECTS)) as Record<string, number[]>;
        const [x, y, width, height] = rects[box] as [number, number, number, number];
        // Two selected, one not: a selection that leaked from a tab to the next would show.
        if (i < 2) await click(contents, [x + width / 2, y + height / 2], [PLATFORM]);
        for (let press = 0; press <= i; press++) menuAction("zoom-in");
        cameras.push(
          await waitForCamera(
            running,
            `zoomed in ${names[i]}`,
            (state) => state.zoom !== cameras.at(-1)?.zoom && state.zoom > 1,
          ),
        );
        await execute(running, "setStyles", {
          nodeIds: [box],
          declarations: [{ property: "background-color", value: colors[i] as string }],
        });
        assert((await tab(i).controller.flush()).ok, `${names[i]} is not saved`);
        /* oxlint-enable no-await-in-loop */
      }
      assertEqual(new Set(cameras.map(({ zoom }) => zoom)).size, 3, "different zooms");
      const before = await Promise.all(paths.map((path) => readFile(path, "utf8")));

      for (const i of [0, 2, 1]) {
        /* oxlint-disable no-await-in-loop -- as above. */
        tabs.activate(tab(i).id);
        assertEqual(await cameraState(running), cameras[i], `the camera of ${names[i]}`);
        assertEqual(
          await selectionOf(i),
          i < 2 ? [made[i]?.box] : [],
          `the selection of ${names[i]}`,
        );
        /* oxlint-enable no-await-in-loop */
      }

      // Edit → Undo in beta, the one shown: alpha and gamma, changed before and after it, stay.
      menuAction("undo");
      await waitFor("the undo", async () => ((await colorOf(1)) === colors[1] ? undefined : true));
      assertEqual(await colorOf(0), colors[0], "alpha after the undo in beta");
      assertEqual(await colorOf(2), colors[2], "gamma after the undo in beta");
      await Promise.all(paths.map((_, i) => tab(i).controller.flush()));
      const after = await Promise.all(paths.map((path) => readFile(path, "utf8")));
      assertEqual(
        after.map((text, i) => text === before[i]),
        [true, false, true],
        "the files left as they were",
      );
      assertEqual(after[1], serializeDocument(await documentOf(1)), "beta on disk");
      menuAction("redo");
      await waitFor("the redo", async () => ((await colorOf(1)) === colors[1] ? true : undefined));
    },
  );

  await check(
    "an agent writing to a document keeps writing to it once the human looks at another",
    async () => {
      const agent = await connect(url, "tabs-agent");
      const [a, b] = made as [(typeof made)[0], (typeof made)[0]];
      try {
        tabs.activate(tab(0).id);
        const beta = serializeDocument(await documentOf(1));
        const paint = (value: string) =>
          agent.call("set_styles", {
            nodeIds: [a.box],
            declarations: [{ property: "background-color", value }],
          });
        // Named by its nodes alone: the output says which file it was.
        assertEqual(output(await paint("#111111")).file, paths[0], "the file of the first write");
        const writes = Array.from({ length: 20 }, (_, i) =>
          agent.call("insert_html", {
            parent: a.box,
            html: `<p>Line ${i}</p>`,
          }),
        );
        // The human goes to beta while they run.
        tabs.activate(tab(1).id);
        for (const result of await Promise.all(writes)) {
          assertEqual(output(result).file, paths[0], "the file of a write sent before the switch");
        }
        assertEqual(output(await paint("#222222")).file, paths[0], "the file of a write after it");
        const alpha = await documentOf(0);
        assertEqual(
          alpha.nodes[a.box]?.styles["background-color"],
          "#222222",
          "alpha, written behind",
        );
        assertEqual(
          Object.values(alpha.nodes).filter((node) => node.type === "Text").length,
          20,
          "the lines in alpha",
        );
        assertEqual(serializeDocument(await documentOf(1)), beta, "beta, shown meanwhile");
        assertEqual(tabs.active, tab(1), "the tab shown");
        assert((await tab(0).controller.flush()).ok, "alpha is not saved");
        assertEqual(
          await readFile(paths[0] as string, "utf8"),
          serializeDocument(alpha),
          "alpha on disk",
        );

        // An ID of alpha never writes into beta, even when the call names beta.
        const misplaced = await agent.call("set_styles", {
          file: paths[1],
          nodeIds: [a.box],
          declarations: [{ property: "opacity", value: "0.5" }],
        });
        assertEqual(failure(misplaced), "rejected", "an ID of alpha with beta's file");
        // The renderer's refusal carries the ID as data: the hint needs it (#198).
        const refusal = JSON.stringify(misplaced);
        assert(
          refusal.includes("An unknown ID was deleted") &&
            refusal.includes(`is in \`${paths[0]}\`, also open`),
          "the refusal does not say where the ID is",
          misplaced,
        );
        const both = await agent.call("set_styles", {
          nodeIds: [a.box, b.box],
          declarations: [{ property: "opacity", value: "0.5" }],
        });
        assertEqual(failure(both), "file-required", "the IDs of two documents");
        assertEqual(
          failure(await agent.call("create_page", { name: "Where?" })),
          "file-required",
          "a write that names no document",
        );
        assertEqual(serializeDocument(await documentOf(1)), beta, "beta after the refusals");
        assertEqual(serializeDocument(await documentOf(0)), serializeDocument(alpha), "alpha too");

        // The mark of where it works, in the bar; none on beta.
        output(await agent.call("start_working_on_nodes", { nodeIds: [a.box] }));
        const marked = await barShows("the agent's mark", (shown) =>
          shown.tabs.some(({ agents }) => agents !== null),
        );
        assertEqual(
          marked.tabs.map(({ agents }) => agents),
          ["tabs-agent works here", null, null],
          "the marks",
        );
        // What the human looks at.
        const info = output<{ openFiles?: unknown }>(await agent.call("get_document_info"));
        assert(
          JSON.stringify(info).includes(JSON.stringify(paths[1])),
          "get_document_info leaves beta out",
          info,
        );
        const selection = output(await agent.call("get_selection"));
        assertEqual(selection.file, paths[1], "the file of get_selection");
      } finally {
        await agent.close();
      }
    },
  );

  /** The pages of no tab. */
  const waiting = () => {
    const shown = new Set(tabs.list().map(({ page }) => page.contents));
    return webContents
      .getAllWebContents()
      .filter((page) => page.getURL() === DOCUMENT_URL && !shown.has(page));
  };
  const ready = () =>
    waitFor("a page that waits", async () =>
      waiting().find((page) => !page.isLoading() && !page.isCrashed()),
    );

  await check("clicks on the bar: another tab, Home, a drag, the middle button, ×", async () => {
    const start = await barShows("beta active", isActive("beta"));
    await click(bar, tabOf(start, "gamma").center);
    await barShows("gamma active", isActive("gamma"));
    assertEqual(tabs.active, tab(2), "the tab shown after the click");
    await click(bar, start.home.center);
    const home = await barShows("Home", (shown) => isActive(null)(shown) && shown.homeShown);
    assertEqual(tabs.active, null, "the tab shown on Home");
    assert(
      tabs.list().every(({ page }) => !page.view.getVisible()),
      "a document covers Home",
    );

    // Gamma dragged before alpha, one move at a time, as a hand does.
    const [fromX, y] = tabOf(home, "gamma").center;
    const toX = tabOf(home, "alpha").center[0] - 20;
    await sendEvents(bar, [
      { type: "mouseMove", x: fromX, y },
      { type: "mouseDown", x: fromX, y, button: "left", clickCount: 1 },
    ]);
    const held = { y, button: "left" as const, modifiers: ["leftbuttondown" as const] };
    await sendEvents(bar, [{ type: "mouseMove", x: fromX - 10, ...held }]);
    // Home just showed: the page of the next tab loads meanwhile, and the hand still holds this one (#9).
    await ready();
    await sendEvents(bar, [{ type: "mouseMove", x: toX, ...held }]);
    await barShows("gamma first while it is dragged", isOrder(["gamma", "alpha", "beta"]));
    assertEqual(tabs.list()[0], tab(0), "the order before the drop");
    await sendEvents(bar, [{ type: "mouseUp", x: toX, y, button: "left", clickCount: 1 }]);
    await waitFor("the drop", async () => (tabs.list()[0] === tab(2) ? true : undefined));
    const dropped = await barShows("the new order", isOrder(["gamma", "alpha", "beta"]));
    assert(isActive(null)(dropped), "the drop picked a tab", dropped);

    const [x, closeY] = tabOf(dropped, "gamma").center;
    await sendEvents(bar, [
      { type: "mouseMove", x, y: closeY },
      { type: "mouseDown", x, y: closeY, button: "middle", clickCount: 1 },
      { type: "mouseUp", x, y: closeY, button: "middle", clickCount: 1 },
    ]);
    const two = await barShows("gamma closed", isOrder(["alpha", "beta"]));
    await click(bar, tabOf(two, "alpha").close);
    await barShows("alpha closed", isOrder(["beta"]));
    assertEqual(
      tabs.list().map(({ path }) => path),
      [paths[1]],
      "the tabs left",
    );
  });

  await check(
    "the keys of the tabs, from a document and from Home, and those of the zoom",
    async () => {
      for (const path of paths) {
        // oxlint-disable-next-line no-await-in-loop -- in this order, after beta, open already.
        assert(await tabs.open(path), "open failed");
      }
      // Beta, alpha, gamma.
      const press = async (keyCode: string, modifiers: Modifier[], name: string | null) => {
        const contents = running.page;
        contents.focus();
        // The page may go behind before its `keyup`: a key down is what it acts on.
        if (!(await pressMacMenu(contents, keyCode, modifiers))) {
          contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
          contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
        }
        await barShows(`${name ?? "Home"} after ${modifiers.join("+")}+${keyCode}`, isActive(name));
      };
      await press("1", [PLATFORM], null);
      await press("2", [PLATFORM], "beta");
      await press("4", [PLATFORM], "gamma");
      await press("]", [PLATFORM, "shift"], null);
      await press("[", [PLATFORM, "shift"], "gamma");
      await press("[", [PLATFORM, "shift"], "alpha");
      // Shift+1 fits the page, in the document shown.
      const opened = await waitForCamera(running, "at rest");
      menuAction("zoom-in");
      const zoomed = await waitForCamera(
        running,
        "zoomed in",
        (state) => state.zoom !== opened.zoom,
      );
      await key(running.page, "1", ["shift"]);
      await waitForCamera(running, "fitted", (state) => state.zoom !== zoomed.zoom);
      await press("w", [PLATFORM], "gamma");
      await barShows("alpha closed", isOrder(["beta", "gamma"]));
    },
  );

  await check(
    "quitting with a tab behind that cannot be saved says so and quits nothing; saved, it may",
    async () => {
      const away = join(folder, "tabs-away");
      const beta = tab(1);
      tabs.activate(tab(2).id);
      await waitFor("gamma to answer", async () =>
        (await tab(2).controller.host.read()).ok ? true : undefined,
      );
      let closed = false;
      running.window.once("closed", () => (closed = true));
      await rename(inside, away);
      try {
        const created = await beta.controller.host.execute(
          "createPage",
          { name: "Behind" },
          { kind: "agent", id: "smoke" },
        );
        assert(created.ok, "the change failed", created);
        await barShows("beta not saved", (shown) =>
          shown.tabs.some(({ name, unsaved }) => name === "beta" && unsaved),
        );
        running.window.close();
        // The tab that keeps the app open shows, with what to do.
        await barShows("beta", isActive("beta"));
        // The design's own save failed too, and said so of beta just before (#102).
        let told: string | null = null;
        await waitFor("the message that says what to do", async () => {
          told = (await running.page.executeJavaScript(STATUS)) as string | null;
          return told?.includes("beta") === true && told.includes("Repeat the action")
            ? true
            : undefined;
        }).catch((error: unknown) => {
          throw new Error(`No message says what to do. The last one: ${told}`, { cause: error });
        });
        assert(!closed && !running.window.isDestroyed(), "the window closed");
        assertEqual(tabs.list().length, 2, "tabs after the refusal");
      } finally {
        await rename(away, inside);
      }
      assert((await beta.controller.flush()).ok, "the save still fails");
      const doc = await openedDocument(running);
      assert(
        getPages(doc).some((id) => doc.pages[id]?.name === "Behind"),
        "the change is gone",
      );
      assertEqual(
        await readFile(paths[1] as string, "utf8"),
        serializeDocument(doc),
        "beta on disk",
      );
      await barShows("beta saved", (shown) => shown.tabs.every(({ unsaved }) => !unsaved));
      assert(await closeAll(running), "close was refused");
    },
  );
  await check(
    "Home at rest has the page of the next tab ready: the design opened there shows in it, and it goes with Home (#9)",
    async () => {
      const page = await ready();
      /** The keys go to the page the window shows, and stay there. */
      const hasKeys = async (what: string) => {
        const focused = () => running.page.executeJavaScript("document.hasFocus()");
        await waitFor(`the keys ${what}`, async () => ((await focused()) ? true : undefined));
        assertEqual(webContents.getFocusedWebContents()?.id, running.page.id, `the keys ${what}`);
      };
      await hasKeys("on Home, once a page waits");
      // One more view there would send Home a move of the mouse, which ends a drag made of a test's events.
      const views = running.window.contentView.children;
      assert(
        !views.some((view) => view instanceof WebContentsView && view.webContents === page),
        "the page that waits is in the window",
      );
      // An agent's file has a page of its own, behind Home: the one that waits is for the person.
      const theirs = join(inside, "from-an-agent.opendesign");
      const agent = await connect(url, "opening-agent");
      try {
        output(await agent.call("create_file", { path: theirs }));
        await waitFor("a tab for the agent's file", async () => tabs.at(theirs));
      } finally {
        await agent.close();
      }
      assertEqual(tabs.active, null, "the tab shown after the agent's opening");
      assertEqual(
        waiting().map(({ id }) => id),
        [page.id],
        "the pages that wait after the agent's opening",
      );
      await restoringSize(running, async () => {
        // It began to load in a window of another size.
        await resizeContent(running, 1000, 600);
        assert(await tabs.open(paths[0] as string), "open failed");
        assertEqual(tabs.active?.page.contents.id, page.id, "the page of the tab");
        const size = { x: 0, y: TAB_BAR_HEIGHT, width: 1000, height: 600 - TAB_BAR_HEIGHT };
        assertEqual(tabs.active?.page.view.getBounds(), size, "where the page is");
        await waitForCamera(running, "at rest");
      });
      assertEqual(waiting().length, 0, "pages that wait behind a document");
      tabs.activate(null);
      await ready();
      assertEqual(waiting().length, 1, "pages that wait on Home");
      tabs.activate(tab(0).id);
      await waitFor("the page to go", async () => (waiting().length === 0 ? true : undefined));
      // No page waits behind a document: this one starts to load as its file is opened.
      assert(await tabs.open(paths[1] as string), "open failed");
      await hasKeys("in a design opened from another");
      assert(await closeAll(running), "close was refused");
      const crashed = await ready();
      killRenderer(crashed);
      await waitFor("the page to crash", async () => (crashed.isCrashed() ? true : undefined));
      await hasKeys("on Home, once that page crashed");
      assert(await tabs.open(paths[0] as string), "open failed");
      assert(tabs.active?.page.contents.id !== crashed.id, "the tab has the page that crashed");
      await waitForCamera(running, "at rest");
      await hasKeys("in the page that replaced it");
      assertEqual(waiting().length, 0, "pages left by the crash");
      assert(await closeAll(running), "close was refused");
    },
  );
}
