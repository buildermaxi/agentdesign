// The checks of a document's file in the smoke test (#168): New in one click with no dialog, the
// name edited in the tab bar with real input, a rename while an agent writes, and Move to… and
// Save a Copy… with a stand-in for the save dialog.

import { getPages, openDocument, serializeDocument } from "@opendesign/core";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  goTo,
  menuAction,
  openedDocument,
  typed,
  waitFor,
} from "./harness.ts";
import { click, doubleClick, key } from "./input.ts";
import { connect, failure, output } from "./mcp.ts";
import { HOME_SHOWN, STATUS, TAB_BAR } from "./scripts.ts";

/** What the save dialog answers next, and what it was asked. */
const dialog: { answer: string | null; asked: string[] } = { answer: null, asked: [] };

/** The save dialog of Move to… and Save a Copy…, for `startApp`. */
export async function pickPath(suggested: string): Promise<string | null> {
  dialog.asked.push(suggested);
  return dialog.answer;
}

type Bar = {
  home: { center: [number, number] };
  tabs: { name: string; active: boolean; center: [number, number] }[];
};

/** Where the button of the bar that makes a new file is. */
const PLUS = `(() => {
  const box = document.querySelector(".od-tab-new").getBoundingClientRect();
  return [box.left + box.width / 2, box.top + box.height / 2];
})()`;

const NEW_ON_HOME = `(() => {
  const buttons = [...document.querySelectorAll(".od-home button")];
  buttons.find((button) => button.textContent === "New file").click();
})()`;

/** The names on Home's cards. */
const CARDS = `[...document.querySelectorAll(".od-home-name")].map((name) => name.textContent)`;

/** Whether the bar's field has the keys. */
const FIELD_FOCUSED = `document.hasFocus() &&
  document.activeElement?.closest(".od-tab-rename") !== null`;

export async function fileChecks(running: RunningApp, folder: string): Promise<void> {
  const { tabs, server, inside: host } = running;
  assert(server.running, "the MCP server is off");
  const { url } = server;
  const bar = running.window.webContents;
  const inside = join(folder, "new-files");
  await mkdir(inside);
  const at = (name: string) => join(inside, `${name}.opendesign`);
  const folderBefore = await host.projectsFolder();
  await host.setProjectsFolder(inside);
  assert(await closeAll(running), "close was refused");

  const readBar = async () => (await bar.executeJavaScript(TAB_BAR)) as Bar;
  const shows = async (path: string) => {
    await waitFor(`${path} in front`, async () => (tabs.active?.path === path ? true : undefined));
    await running.agree();
  };
  const status = async () => (await running.page.executeJavaScript(STATUS)) as string | null;
  /** Double-clicks the active tab's name, and waits for its field to have the keys. */
  const editName = async () => {
    const tab = await waitFor("the active tab", async () =>
      (await readBar()).tabs.find(({ active }) => active),
    );
    await doubleClick(bar, tab.center);
    await waitFor("the field to have the keys", async () =>
      (await bar.executeJavaScript(FIELD_FOCUSED)) ? true : undefined,
    );
  };

  await check(
    "New, from the menu, Home and the bar: a file at once, opened, no dialog",
    async () => {
      menuAction("new");
      await shows(at("Untitled"));
      await click(bar, (await bar.executeJavaScript(PLUS)) as [number, number]);
      await shows(at("Untitled 2"));
      tabs.activate(null);
      await waitFor("Home", async () =>
        (await bar.executeJavaScript(HOME_SHOWN)) === true ? true : undefined,
      );
      await bar.executeJavaScript(NEW_ON_HOME);
      await shows(at("Untitled 3"));
      assertEqual(
        (await readdir(inside)).toSorted(),
        ["Untitled 2.opendesign", "Untitled 3.opendesign", "Untitled.opendesign"],
        "the files",
      );
      for (const name of ["Untitled", "Untitled 2", "Untitled 3"]) {
        // oxlint-disable-next-line no-await-in-loop -- one file after the other
        const read = openDocument(await readFile(at(name), "utf8"));
        assert(read.ok, "not a document", read);
        const { document } = read;
        const names = getPages(document).map((id) => document.pages[id]?.name);
        assertEqual(names, ["Page 1"], `the pages of ${name}`);
      }
      assertEqual(dialog.asked, [], "the save dialogs");
    },
  );

  await check(
    "a file renamed in its tab while an agent writes: no write lost, none refused, nothing at the old path, no reload",
    async () => {
      const tab = tabs.active;
      assert(tab !== null && tab.path === at("Untitled 3"), "Untitled 3 is not in front");
      const agent = await connect(url, "rename-agent");
      try {
        const doc = await openedDocument(running);
        const { nodeId: board } = output<{ nodeId: string }>(
          await agent.call("create_artboard", {
            file: tab.path,
            pageId: getPages(doc)[0],
            name: "Board",
            width: 400,
            height: 300,
          }),
        );
        await tab.page.contents.executeJavaScript("window.__odKept = true");
        const file = tab.path;
        let wrote = 0;
        const agentWrites = { on: true };
        const writer = (async () => {
          while (agentWrites.on) {
            // oxlint-disable-next-line no-await-in-loop -- an agent writes one call after the other
            const result = await agent.call("insert_html", {
              file,
              parent: board,
              html: `<p>Line ${wrote}</p>`,
            });
            output(result);
            wrote++;
          }
        })();
        // Awaited at the end: a write refused meanwhile fails the check there.
        writer.catch(() => undefined);
        const names = ["Landing", "Landing page", "Landing page 2"];
        for (const name of names) {
          // oxlint-disable-next-line no-await-in-loop -- a human renames it three times
          await editName();
          // oxlint-disable-next-line no-await-in-loop -- as above
          await typed(bar, name);
          const before = wrote;
          // oxlint-disable-next-line no-await-in-loop -- as above
          await key(bar, "Enter");
          // oxlint-disable-next-line no-await-in-loop -- as above
          await waitFor(`the file to be ${name}`, async () =>
            tab.path === at(name) && wrote > before + 2 ? true : undefined,
          );
        }
        agentWrites.on = false;
        await writer;
        assert(wrote > 10, "the agent hardly wrote", wrote);
        assert((await tab.controller.flush()).ok, "not saved");
        const after = await openedDocument(running);
        const lines = Object.values(after.nodes).filter((node) => node.type === "Text").length;
        assertEqual(lines, wrote, "the agent's lines in the document");
        const path = at("Landing page 2");
        assertEqual(await readFile(path, "utf8"), serializeDocument(after), "the file");
        assertEqual(
          (await readdir(inside)).toSorted(),
          ["Landing page 2.opendesign", "Untitled 2.opendesign", "Untitled.opendesign"],
          "the files",
        );
        assertEqual(tabs.active, tab, "the tab shown");
        assertEqual(
          await tab.page.contents.executeJavaScript("window.__odKept"),
          true,
          "the page was loaded again",
        );
        assertEqual(running.window.getTitle(), "Landing page 2.opendesign — agentdesign", "title");
        // The path the agent has still reaches it, and it learns the new one.
        const info = output<{ document: { path: string } }>(
          await agent.call("get_document_info", { file }),
        );
        assertEqual(info.document.path, path, "the path given by the old one");
        // So New leaves the old name alone while the agent may use it.
        const created = output<{ path: string }>(await agent.call("create_file"));
        assertEqual(created.path, at("Untitled 4"), "created");
        assertEqual(
          failure(await agent.call("create_file", { name: "Landing page 2" })),
          "already-exists",
          "a name taken",
        );
        assertEqual(tabs.active, tab, "the tab shown once the agent created one");
        assert(await tabs.close(tabs.at(created.path)?.id ?? 0), "close was refused");
      } finally {
        await agent.close();
      }
    },
  );

  await check(
    "the field over a tab's name: Rename in the menu, a name taken refused, Escape, the keys back",
    async () => {
      tabs.activate(tabs.list().find(({ path }) => path === at("Landing page 2"))?.id ?? null);
      const tab = tabs.active;
      assert(tab !== null, "Landing page 2 is not open");
      await waitFor("the page to have the keys", async () =>
        (await tab.page.contents.executeJavaScript("document.hasFocus()")) ? true : undefined,
      );
      menuAction("rename");
      await waitFor("the field to have the keys", async () =>
        (await bar.executeJavaScript(FIELD_FOCUSED)) ? true : undefined,
      );
      // An agent's file opening meanwhile does not take the keys from the field.
      assert(await tabs.open(at("Untitled")), "open failed");
      assert(await bar.executeJavaScript(FIELD_FOCUSED), "the field lost the keys");
      tabs.activate(tab.id);
      await typed(bar, "Untitled 2");
      await key(bar, "Enter");
      const told = await waitFor("the refusal", async () => (await status()) ?? undefined);
      assertEqual(
        told,
        "Could not rename Landing page 2.opendesign: Untitled 2.opendesign is open in a tab.",
        "the message",
      );
      assertEqual(tab.path, at("Landing page 2"), "the path");
      await waitFor("the document to have the keys again", async () =>
        (await tab.page.contents.executeJavaScript("document.hasFocus()")) ? true : undefined,
      );
      await editName();
      await typed(bar, "Never");
      await key(bar, "Escape");
      await waitFor("the name back", async () =>
        (await readBar()).tabs.some(({ name }) => name === "Landing page 2") ? true : undefined,
      );
      assertEqual(tab.path, at("Landing page 2"), "the path after Escape");

      // The palette opens over the document, never in the window's page hidden behind it.
      const palette = `document.querySelector(".od-palette") !== null`;
      const { contents } = tab.page;
      await editName();
      menuAction("command-palette");
      await waitFor("the palette to have the keys", async () =>
        (await contents.executeJavaScript(`document.hasFocus() && ${palette}`)) ? true : undefined,
      );
      assert(!(await bar.executeJavaScript(palette)), "a palette opened behind the document");
      await key(contents, "Escape");
      await waitFor("the palette to close", async () =>
        (await contents.executeJavaScript(palette)) ? undefined : true,
      );

      // Left for Home: its cards show the new name, then the old one again.
      for (const name of ["Left for Home", "Landing page 2"]) {
        tabs.activate(tab.id);
        // oxlint-disable-next-line no-await-in-loop -- one rename after the other
        await editName();
        // oxlint-disable-next-line no-await-in-loop -- as above
        await typed(bar, name);
        // oxlint-disable-next-line no-await-in-loop -- as above
        await click(bar, (await readBar()).home.center);
        // The card is of the server's list, the tab's path of its page: either may be first.
        // oxlint-disable-next-line no-await-in-loop -- as above
        await waitFor(`the card of ${name}, and its tab`, async () => {
          const cards = (await bar.executeJavaScript(CARDS)) as string[];
          const both = cards.includes(name) && tab.path === at(name);
          return tabs.active === null && both ? true : undefined;
        });
      }
      tabs.activate(tab.id);
    },
  );

  await check("Move to… moves the open file, Save a Copy… copies it and stays on it", async () => {
    const tab = tabs.active;
    assert(tab !== null, "no document is in front");
    const elsewhere = join(inside, "elsewhere");
    await mkdir(elsewhere);
    const moved = join(elsewhere, "Moved.opendesign");
    await writeFile(moved, "the dialog asked before this is replaced");
    const text = await readFile(tab.path, "utf8");
    dialog.answer = moved;
    menuAction("move-to");
    await waitFor("the move", async () => (tab.path === moved ? true : undefined));
    assertEqual(await readFile(moved, "utf8"), text, "the file moved");
    assert(!(await readdir(inside)).includes("Landing page 2.opendesign"), "the old file stays");
    // The refusal shown before goes with the next success.
    await waitFor("the message to go", async () => ((await status()) === null ? true : undefined));

    const copy = join(elsewhere, "Copy.opendesign");
    dialog.answer = copy;
    menuAction("save-copy");
    await waitFor("the copy", async () =>
      (await readdir(elsewhere)).includes("Copy.opendesign") ? true : undefined,
    );
    await waitFor("the copy's text", async () =>
      (await readFile(copy, "utf8")) === text ? true : undefined,
    );
    assertEqual(tab.path, moved, "the document's path after the copy");
    assertEqual(
      dialog.asked,
      [at("Landing page 2"), join(elsewhere, "Moved copy.opendesign")],
      "what the dialogs suggested",
    );
    assert(await closeAll(running), "close was refused");
  });

  await check(
    "an agent told of a file by get_selection alone keeps reaching it once renamed, New or not",
    async () => {
      menuAction("new");
      const first = at("Untitled 3");
      await shows(first);
      const tab = tabs.active;
      const agent = await connect(url, "selection-agent");
      try {
        const { file } = output<{ file: string }>(await agent.call("get_selection"));
        assertEqual(file, first, "the file of the selection");
        await editName();
        await typed(bar, "Chosen");
        await key(bar, "Enter");
        await waitFor("the new name", async () => (tab?.path === at("Chosen") ? true : undefined));
        menuAction("new");
        await shows(at("Untitled 5"));
        output(await agent.call("create_page", { file, name: "By its old path" }));
        assertEqual(
          output(await agent.call("open_file", { path: at("Chosen") })),
          { path: at("Chosen") },
          "the path of the file opened again",
        );
        await goTo(running, at("Chosen"));
        const pages = Object.values((await openedDocument(running)).pages).map(({ name }) => name);
        assertEqual(pages, ["Page 1", "By its old path"], "the pages of the file renamed");
      } finally {
        await agent.close();
      }
      assert(await closeAll(running), "close was refused");
    },
  );
  await host.setProjectsFolder(folderBefore);
}
