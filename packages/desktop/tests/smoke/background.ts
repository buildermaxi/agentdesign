// What the window shows is the person's to change (#94): an agent that opens or creates a file gives it
// a tab in the background, whatever is in front (a text being typed, a tab's name, Home, Settings), works
// there though its page was never shown, and the person finds it right the first time they go to it.

import { type Document, getChildren, getPages } from "@opendesign/core";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { WebContents } from "electron";
import { TO_RENDERER } from "../../src/channels.ts";
import type { DrivenTab, RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  assertSceneMatches,
  cameraState,
  check,
  closeAll,
  drawn,
  menuAction,
  openFile,
  resizeContent,
  restoringSize,
  snapshot,
  waitFor,
  waitForCamera,
  writeDocument,
} from "./harness.ts";
import { click, key, type Modifier, typeText } from "./input.ts";
import { connect, output } from "./mcp.ts";
import { focusRefused } from "./front.ts";
import { killRenderer } from "./kill-renderer.ts";
import { NODE_RECTS, TAB_BAR } from "./scripts.ts";

/** The platform modifier: ⌘ on a Mac, Ctrl elsewhere. It selects the deepest node. */
const PLATFORM: Modifier = process.platform === "darwin" ? "meta" : "control";

/** What a page has of the person's: the keys, the field or the text they are in, what is typed there. */
const HOLDS = `(() => {
  const field = document.activeElement;
  const selection = getSelection();
  return {
    focused: document.hasFocus(),
    field: field?.className ?? null,
    value: field?.value ?? field?.textContent ?? null,
    caret: [field?.selectionStart ?? selection.anchorOffset, field?.selectionEnd ?? selection.focusOffset],
  };
})()`;
const SHOWN = `(() => {
  const shown = (selector) => document.querySelector(selector)?.checkVisibility() === true;
  return { settings: shown(".od-settings"), home: shown(".od-home") };
})()`;
const HOME_CARDS = `Array.from(document.querySelectorAll(".od-home-card"), (card) => card.title)`;
/** Whether the card of `path` has its two pages and its thumbnail. */
const CARD_OF = (path: string) => `(() => {
  const card = Array.from(document.querySelectorAll(".od-home-card")).find(
    (one) => one.title === ${JSON.stringify(path)},
  );
  return card?.textContent.includes("2 pages") === true && card.querySelector("img") !== null;
})()`;
const CENTER = (selector: string) => `(() => {
  const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
  return [x + width / 2, y + height / 2];
})()`;

const board = (name: string) =>
  `<div style="width: 200px; height: 150px; background-color: #3b82f6"><p>${name}</p></div>`;

type Bar = { tabs: { name: string | null; active: boolean; agents: string | null }[] };

/** Kills the page `contents`, and waits until it is loaded again. */
export async function crashPage(contents: WebContents): Promise<void> {
  const killed = contents.getOSProcessId();
  killRenderer(contents);
  await waitFor("the page to be loaded again", async () => {
    const pid = contents.getOSProcessId();
    return pid > 0 && pid !== killed && !contents.isLoading() ? true : undefined;
  });
}

export async function backgroundChecks(running: RunningApp, folder: string): Promise<void> {
  const { tabs, server, window } = running;
  assert(server.running, "the MCP server is off");
  const inside = join(folder, "background");
  await mkdir(inside);
  const at = (name: string) => join(inside, `${name}.opendesign`);
  const bar: WebContents = window.webContents;
  const agent = await connect(server.url, "background-agent");

  let title = "";
  await writeDocument(at("mine"), (exec) => {
    const { pageId } = exec("createPage", { name: "Mine" });
    const { nodeId } = exec("createArtboard", { pageId, name: "Mine", width: 400, height: 300 });
    exec("insertHtml", {
      parent: nodeId,
      html: `<h1 style="margin: 40px; font-size: 28px">Title</h1>`,
    });
  });
  await writeDocument(at("theirs"), (exec) => void exec("createPage", { name: "Theirs" }));

  /** The tab an agent's file has, once its page shows the document. */
  const tabOf = async (name: string): Promise<DrivenTab> => {
    const tab = await waitFor(`a tab for ${name}`, async () => tabs.at(at(name)));
    await running.agree(tab);
    return tab;
  };
  const readBar = async () => (await bar.executeJavaScript(TAB_BAR)) as Bar;
  /** What the person has in front of them, which no agent may change. */
  const front = async (page: WebContents) => ({
    active: tabs.active?.path ?? null,
    title: window.getTitle(),
    shown: await bar.executeJavaScript(SHOWN),
    visible: tabs.list().flatMap((tab) => (tab.page.view.getVisible() ? [tab.path] : [])),
    camera: tabs.active === null ? null : await cameraState(running),
    selection: tabs.active === null ? null : await running.inside.selection(tabs.active.path),
    keys: page.isFocused(),
    holds: await page.executeJavaScript(HOLDS),
  });
  /** Runs `body`, an agent's work, `page` having the keys: nothing in front changes, even for a moment. */
  async function undisturbed(page: WebContents, body: () => Promise<void>): Promise<void> {
    const before = await front(page);
    assert(before.keys || focusRefused(), "the page has not the keys to begin with", before);
    let lost = 0;
    const onBlur = () => void lost++;
    page.on("blur", onBlur);
    try {
      await body();
      // Long enough for a focus asked late, as a page loads.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assertEqual(await front(page), before, "what is in front");
      assertEqual(lost, 0, "times the keys went elsewhere");
    } finally {
      page.off("blur", onBlur);
    }
  }

  try {
    await check("an agent's files open behind a text being typed, which goes on", async () => {
      assert(await openFile(running, at("mine")), "open failed");
      const { page } = running;
      const read = await running.controller.host.read();
      assert(read.ok, "the design does not answer", read);
      title = Object.keys(read.document.nodes).find((id) => read.document.nodes[id]?.tag === "h1")!;
      menuAction("zoom-in");
      const zoomed = await waitForCamera(running, "zoomed in", ({ zoom }) => zoom > 1);
      const rects = (await page.executeJavaScript(NODE_RECTS)) as Record<string, number[]>;
      const [x, y, width, height] = rects[title] as [number, number, number, number];
      await click(page, [x + Math.min(width / 2, 12), y + height / 2], [PLATFORM]);
      await key(page, "Enter");
      await typeText(page, "Half a ");
      await undisturbed(page, async () => {
        const made = output<{ path: string }>(await agent.call("create_file", { path: at("new") }));
        assertEqual(made.path, at("new"), "the path given");
        await tabOf("new");
        output(await agent.call("open_file", { path: at("theirs") }));
        await tabOf("theirs");
        // Each has its tab already.
        output(await agent.call("open_file", { path: at("new") }));
        output(await agent.call("open_file", { path: at("theirs") }));
        assertEqual(
          (await readBar()).tabs.map(({ name, active }) => [name, active]),
          [
            ["mine", true],
            ["new", false],
            ["theirs", false],
          ],
          "the bar",
        );
      });
      await typeText(page, "word");
      await key(page, "Escape");
      const after = await running.controller.host.read();
      const node = after.ok ? after.document.nodes[title] : undefined;
      assert(
        node?.type === "Text" && node.text.includes("Half a word"),
        "what was typed around the agent's opening",
        node,
      );
      assertEqual((await cameraState(running)).zoom, zoomed.zoom, "the zoom");
    });

    let drawnBehind: Document | undefined;
    await check("an agent writes, looks and lints in a tab never shown", async () => {
      await undisturbed(running.page, async () => {
        const file = at("new");
        const info = output<{ document: { path: string; pages: { id: string }[] } }>(
          await agent.call("get_document_info", { file }),
        );
        assertEqual(info.document.path, file, "the design read");
        const pageId = info.document.pages[0]?.id;
        const { nodeId } = output<{ nodeId: string }>(
          await agent.call("create_artboard", {
            file,
            pageId,
            name: "Behind",
            width: 900,
            height: 1200,
          }),
        );
        output(await agent.call("insert_html", { file, parent: nodeId, html: board("one") }));
        output(await agent.call("start_working_on_nodes", { nodeIds: [nodeId] }));
        const shot = output<{ width: number; height: number }>(
          await agent.call("screenshot", { file, nodeId }),
        );
        assertEqual([shot.width > 0, shot.height > 0], [true, true], "the screenshot's size");
        output(await agent.call("lint", { file, nodeId }));
        await waitFor("the agent's mark on its tab", async () =>
          (await readBar()).tabs.find(({ name }) => name === "new")?.agents ===
          "background-agent works here"
            ? true
            : undefined,
        );
        // Without `file`, it is the one the person looks at.
        const unnamed = output<{ document: { path: string } }>(
          await agent.call("get_document_info"),
        );
        assertEqual(unnamed.document.path, at("mine"), "the design read without `file`");
        assertEqual(output(await agent.call("get_selection")).file, at("mine"), "get_selection");
      });
      const read = await (await tabOf("new")).controller.host.read();
      assert(read.ok, "the design behind does not answer", read);
      drawnBehind = read.document;
    });

    await check(
      "gone to for the first time after a resize, it is as if just opened, then follows live",
      async () => {
        await restoringSize(running, async () => {
          await resizeContent(running, 1000, 640);
          const tab = await tabOf("new");
          // Hidden: it paints nothing, and the server is not told that the person looks at it.
          assertEqual(
            await tab.page.contents.executeJavaScript(`document.visibilityState`),
            "hidden",
            "the state of the page behind",
          );
          const doc = drawnBehind!;
          const pageId = getPages(doc)[0]!;
          tabs.activate(tab.id);
          await drawn(running);
          const first = await waitForCamera(running, "at rest");
          assertSceneMatches(doc, await snapshot(running), pageId);
          const [artboard] = getChildren(doc, pageId);
          const file = at("new");
          output(await agent.call("insert_html", { file, parent: artboard, html: board("two") }));
          const read = await tab.controller.host.read();
          assert(read.ok, "the design does not answer", read);
          assertSceneMatches(read.document, await snapshot(running), pageId);
          assertEqual(await cameraState(running), first, "the camera after the agent's change");
          // The camera of a design the person opens at this size.
          assert(await tabs.close(tab.id), "close was refused");
          assert(await tabs.open(file), "open failed");
          assertEqual(tabs.active?.path, file, "the person's own opening shows");
          await drawn(running);
          assertEqual(first, await waitForCamera(running, "at rest"), "the first camera");
        });
      },
    );

    await check("a tab's name goes on being typed in the bar", async () => {
      assert(await openFile(running, at("mine")), "open failed");
      menuAction("rename");
      await waitFor("the field of the name", async () =>
        ((await bar.executeJavaScript(HOLDS)) as { field: string }).field.includes("rename")
          ? true
          : undefined,
      );
      await typeText(bar, "Mine to na");
      await undisturbed(bar, async () => {
        output(await agent.call("create_file", { path: at("while-renaming") }));
        await tabOf("while-renaming");
      });
      await key(bar, "Escape");
    });

    await check("Home stays, its search and its keys too, and lists the new file", async () => {
      assert(await closeAll(running), "close was refused");
      // It comes with the list of the files.
      await waitFor("Home's search", async () =>
        (await bar.executeJavaScript(`document.querySelector(".od-home-search") !== null`)) === true
          ? true
          : undefined,
      );
      await click(bar, (await bar.executeJavaScript(CENTER(".od-home-search"))) as number[]);
      await typeText(bar, "from-ho");
      await undisturbed(bar, async () => {
        output(await agent.call("create_file", { path: at("from-home") }));
        output(await agent.call("open_file", { path: at("theirs") }));
        await tabOf("from-home");
        await tabOf("theirs");
        await waitFor("its card", async () =>
          ((await bar.executeJavaScript(HOME_CARDS)) as string[]).includes(at("from-home"))
            ? true
            : undefined,
        );
        // What it does there shows on the card, which was made with the empty file.
        const file = at("from-home");
        const { document } = output<{ document: { pages: { id: string }[] } }>(
          await agent.call("get_document_info", { file }),
        );
        const pageId = document.pages[0]?.id;
        const size = { width: 400, height: 300 };
        output(await agent.call("create_artboard", { file, pageId, name: "Seen", ...size }));
        output(await agent.call("create_page", { file, name: "Second" }));
        await waitFor("its work on the card", async () =>
          (await bar.executeJavaScript(CARD_OF(file))) === true ? true : undefined,
        );
      });
      await key(bar, "Backspace", [], 7);
    });

    await check("the first file of an empty Home leaves the keys on New file", async () => {
      assert(await closeAll(running), "close was refused");
      // Home as at a first launch: this app has files, which its next list brings back.
      const report = { folder: inside, home: folder, projects: [] };
      bar.send(TO_RENDERER, { type: "projects", report, message: null });
      const pressed = `document.activeElement?.textContent`;
      await waitFor("the empty Home", async () => {
        await bar.executeJavaScript(`document.querySelector(".od-home-first button")?.focus()`);
        return (await bar.executeJavaScript(pressed)) === "New file" ? true : undefined;
      });
      output(await agent.call("create_file", { path: at("first") }));
      await waitFor("the files", async () =>
        ((await bar.executeJavaScript(HOME_CARDS)) as string[]).length > 0 ? true : undefined,
      );
      assertEqual(await bar.executeJavaScript(pressed), "New file", "what has the keys");
      assert(bar.isFocused() || focusRefused(), "the window's page lost the keys");
    });

    await check("Settings stay, over Home and over a design, and give it back", async () => {
      for (const under of [null, at("mine")]) {
        /* oxlint-disable no-await-in-loop -- one after the other, in the same window. */
        assert(await closeAll(running), "close was refused");
        if (under !== null) assert(await openFile(running, under), "open failed");
        menuAction("settings");
        await waitFor("Settings, with the keys", async () =>
          ((await bar.executeJavaScript(HOLDS)) as { field: string }).field === "od-settings" &&
          bar.isFocused()
            ? true
            : undefined,
        );
        await undisturbed(bar, async () => {
          const name = under === null ? "over-home" : "over-design";
          output(await agent.call("create_file", { path: at(name) }));
          await tabOf(name);
          output(await agent.call("open_file", { path: at("theirs") }));
          await tabOf("theirs");
          if (under !== null) output(await agent.call("open_file", { path: under }));
        });
        await key(bar, "Escape");
        await waitFor("what was there before Settings", async () => {
          const { settings } = (await bar.executeJavaScript(SHOWN)) as { settings: boolean };
          return !settings && (tabs.active?.path ?? null) === under ? true : undefined;
        });
        /* oxlint-enable no-await-in-loop */
      }
      assert(await closeAll(running), "close was refused");
    });

    /** `crashPage` for the page of `tab`, until it shows its document. */
    const crash = async (tab: DrivenTab) => {
      await crashPage(tab.page.contents);
      await running.agree(tab);
    };

    await check("a design behind that crashes comes back with no key taken (#104)", async () => {
      assert(await openFile(running, at("theirs")), "open failed");
      const behind = await tabOf("theirs");
      const state = async () => [
        await behind.page.contents.executeJavaScript(`document.visibilityState`),
        behind.page.view.getVisible(),
        behind.page.view.getBounds(),
      ];
      tabs.activate(null);
      await click(bar, (await bar.executeJavaScript(CENTER(".od-home-search"))) as number[]);
      await typeText(bar, "from-ho");
      const before = await state();
      await undisturbed(bar, () => crash(behind));
      assertEqual(await state(), before, "the page behind Home");
      await key(bar, "Backspace", [], 7);

      assert(await tabs.open(at("mine")), "open failed");
      const { page } = running;
      await waitForCamera(running, "at rest");
      const rects = (await page.executeJavaScript(NODE_RECTS)) as Record<string, number[]>;
      const [x, y, width, height] = rects[title] as [number, number, number, number];
      await click(page, [x + Math.min(width / 2, 12), y + height / 2], [PLATFORM]);
      await key(page, "Enter");
      await typeText(page, "Not");
      await undisturbed(page, () => crash(behind));
      // The window's own page is behind too: it takes them as it loads, and they come back to the same text.
      const typing = await front(page);
      await crashPage(bar);
      await waitFor("the bar again", async () =>
        (await readBar()).tabs.length === 2 ? true : undefined,
      );
      assertEqual(await front(page), typing, "what is in front, the bar loaded again");
      await typeText(page, " lost");
      await key(page, "Escape");
      const after = await running.controller.host.read();
      const node = after.ok ? after.document.nodes[title] : undefined;
      assert(
        node?.type === "Text" && node.text.includes("Not lost"),
        "what was typed around the crash",
        node,
      );
      // It shows and takes the keys once gone to, as any other.
      tabs.activate(behind.id);
      await drawn(running);
      await waitFor("the keys in the design that crashed", async () =>
        (await behind.page.contents.executeJavaScript(`document.hasFocus()`)) === true
          ? true
          : undefined,
      );
    });

    await check("the design that shows has the keys again after its own crash", async () => {
      assert(await openFile(running, at("mine")), "open failed");
      const shown = await tabOf("mine");
      const { contents, view } = shown.page;
      const hasKeys = async () =>
        contents.isFocused() && (await contents.executeJavaScript(`document.hasFocus()`)) === true;
      assert((await hasKeys()) || focusRefused(), "the design has not the keys to begin with");
      await crash(shown);
      await drawn(running);
      await waitFor("the keys", async () =>
        (await hasKeys()) || focusRefused() ? true : undefined,
      );
      assert(view.getVisible(), "the design does not show");
      // Unless its name is being typed in the bar.
      menuAction("rename");
      await waitFor("the field of the name", async () =>
        ((await bar.executeJavaScript(HOLDS)) as { field: string }).field.includes("rename")
          ? true
          : undefined,
      );
      await typeText(bar, "Mine to na");
      await undisturbed(bar, async () => {
        await crash(shown);
        await drawn(running);
        await waitForCamera(running, "at rest");
      });
      await key(bar, "Escape");
      await waitFor("the keys after the name", async () =>
        (await hasKeys()) || focusRefused() ? true : undefined,
      );
      assert(await closeAll(running), "close was refused");
    });
  } finally {
    await agent.close();
  }
}
