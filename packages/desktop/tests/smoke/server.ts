// The checks of the app and its server (#268): one that dies is started again, writes that fail stop
// a quit, a design goes to another server and back, and no page reaches more than the app gives it.
// In runs of their own (`main.ts`): a server that was there is joined and outlives the window, one of
// another version is not.

import { getPages, openDocument } from "@opendesign/core";
import { createHostClient, type HostClient, type HostIdentity } from "@opendesign/server";
import { app, Menu } from "electron";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { startServer } from "./browser.ts";
import {
  DOCUMENT_URL,
  assert,
  assertEqual,
  check,
  closeAll,
  drawn,
  execute,
  live,
  menuAction,
  newFile,
  openedDocument,
  snapshot,
  typed,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { key } from "./input.ts";
import { connect, failure, output } from "./mcp.ts";
import { SCENE_IMAGES } from "./scripts.ts";

/** The names of the pages of the design at `path`, as it is on the disk. */
async function pagesOnDisk(path: string): Promise<(string | undefined)[]> {
  const opened = openDocument(await readFile(path, "utf8"));
  assert(opened.ok, `${path} is no design`, opened);
  return getPages(opened.document).map((id) => opened.document.pages[id]?.name);
}
const pagesShown = async (running: RunningApp) =>
  (await snapshot(running)).pages.map(({ name }) => name);

/** The server the window reaches: there is one. */
function clientOf(running: RunningApp): HostClient {
  assert(running.link.now !== null, "the window has no server");
  return running.link.now.client;
}

/** A page's new name, typed and left in its field. */
async function typePageName(running: RunningApp, name: string): Promise<void> {
  await drawn(running);
  await waitFor("the page name field", async () =>
    (await running.page.executeJavaScript(`(() => {
      const field = document.querySelector('[aria-label="Page name"]');
      field?.focus();
      field?.select();
      return field !== null && document.activeElement === field && field.value !== "";
    })()`)) === true
      ? true
      : undefined,
  );
  await typed(running.page, name);
}

/** What a page gets when it asks for more than its own origin gives, then goes elsewhere. */
const REACHES = (server: string) => `(async () => {
  const reach = (url, init) => fetch(url, init).then((answer) => answer.status, () => "refused");
  const got = {
    server: await reach(${JSON.stringify(`${server}/sync/host`)}),
    host: await reach("/sync/host"),
    action: await reach("/sync/actions/trash", { method: "POST", body: "{}" }),
    files: await reach("/sync/files"),
  };
  location.href = ${JSON.stringify(server)};
  return got;
})()`;

export async function serverChecks(
  running: RunningApp,
  folder: string,
  dirs: { distDir: string; assetsDir: string; fontsDir: string },
  photoPath: string,
): Promise<void> {
  const contents = live(() => running.page);
  const own = join(folder, "server");
  await mkdir(own);

  await check("a page reads its own origin alone, and never becomes a server's page", async () => {
    assert(await newFile(running, join(own, "alone.opendesign")), "create failed");
    const { address } = clientOf(running);
    assertEqual(
      await contents.executeJavaScript(REACHES(address)),
      { server: "refused", host: 404, action: 404, files: 200 },
      "what the page reaches",
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assertEqual(contents.getURL(), DOCUMENT_URL, "the page's URL");
    await execute(running, "createPage", { name: "Still there" });
  });

  await check(
    "a quit whose writes fail is cancelled, says of which file, and goes on",
    async () => {
      const [path, away] = [join(own, "sub", "kept.opendesign"), join(folder, "server-away")];
      await mkdir(join(own, "sub"));
      assert(await newFile(running, path), "create failed");
      await openedDocument(running);
      // Its folder gone, no write can succeed.
      await rename(join(own, "sub"), away);
      await execute(running, "createPage", { name: "Not saved" });
      assertEqual(await running.tabs.prepareToQuit(), false, "the quit");
      await waitFor("why, in the window", async () =>
        (await snapshot(running)).status?.includes("Could not save kept.opendesign") === true
          ? true
          : undefined,
      );
      await rename(away, join(own, "sub"));
      await execute(running, "createPage", { name: "Saved again" });
      assert((await running.controller.flush()).ok, "the save still fails");
      assertEqual((await pagesOnDisk(path)).slice(-2), ["Not saved", "Saved again"], "the file");
    },
  );

  await check(
    "its server killed, another is started: each tab opens its file again, and agents go on",
    async () => {
      const [first, second] = [join(own, "first.opendesign"), join(own, "second.opendesign")];
      for (const [path, name] of [
        [first, "One"],
        [second, "Two"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- in this order
        await writeDocument(path, (exec) => void exec("createPage", { name }));
        // oxlint-disable-next-line no-await-in-loop -- in this order
        assert(await running.tabs.open(path), "open failed");
      }
      await execute(running, "createPage", { name: "Before" });
      assert((await running.controller.flush()).ok, "the save failed");
      const { process: killed } = running;
      const { environment } = running.link.now ?? {};
      assert(killed.pid !== undefined && environment !== undefined, "no server to kill");
      process.kill(killed.pid, "SIGKILL");
      await waitFor("another server", async () => {
        const { now } = running.link;
        return now !== null && now.environment !== environment ? true : undefined;
      });
      // Each tab asks for its file again: the server refuses, in words, what an agent asks before.
      await waitFor("both files on it", () =>
        Promise.all([first, second].map((path) => running.inside.revision(path))).then(
          () => true,
          () => undefined,
        ),
      );
      const pages = await waitFor("the document in the window again", async () => {
        const shown = await pagesShown(running);
        const { status } = await snapshot(running);
        return shown.length === 2 && status?.includes("was started again") ? shown : undefined;
      });
      assertEqual(pages, ["Two", "Before"], "the pages shown");
      assertEqual(
        running.tabs.list().map(({ path }) => path),
        [join(own, "sub", "kept.opendesign"), first, second],
        "the tabs",
      );
      assert(running.server.running, "agents cannot reach it");
      const agent = await connect(running.server.url, "after-the-crash");
      try {
        output(await agent.call("create_page", { name: "After", file: first }));
        output(await agent.call("create_page", { name: "After", file: second }));
      } finally {
        await agent.close();
      }
      await waitFor("the agent's page in the window", async () =>
        (await pagesShown(running)).includes("After") ? true : undefined,
      );
      const { status } = await snapshot(running);
      assert(status?.includes("was started again") === true, "it is no longer said", status);
      await execute(running, "createPage", { name: "And the person's" });
      assert((await running.controller.flush()).ok, "the save failed");
      assertEqual(
        await pagesOnDisk(second),
        ["Two", "Before", "After", "And the person's"],
        "the file",
      );
      assert(await closeAll(running), "close was refused");
      assertEqual(await pagesOnDisk(first), ["One", "After"], "the file behind");
    },
  );

  await check(
    "a design goes to agentdesign serve and back: one writes it at a time, and nothing is lost",
    async () => {
      const added = await running.inside.addImage(new Uint8Array(await readFile(photoPath)));
      assert(added.ok, "the photo was not added", added);
      const served = join(own, "served");
      await mkdir(served);
      const path = join(served, "moved.opendesign");
      await writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "In the app" });
        const board = exec("createArtboard", { pageId, name: "Board", width: 300, height: 200 });
        exec("insertHtml", { parent: board.nodeId, html: `<img src="${added.src}">` });
      });
      assert(await running.tabs.open(path), "open failed");
      const here = clientOf(running);
      assert(running.server.running, "the MCP server is off");
      const server = await startServer(dirs.distDir, served, dirs);
      const there = createHostClient(server.url.origin);
      const [mine, theirs] = await Promise.all([
        connect(running.server.url, "in-the-app"),
        connect(`${server.url.origin}/mcp`, "elsewhere"),
      ]);
      try {
        await typePageName(running, "Typed in the app");
        const released = await here.act("release", { path });
        assert(released?.ok === true, "the app did not let go of it", released);
        const { manifest } = released;
        assertEqual(manifest.images, [added.src.slice("asset://".length)], "its images");
        // Told over the private channel, which the answer above may overtake.
        await waitFor("its tab to close", async () =>
          running.tabs.at(path) === undefined ? true : undefined,
        );
        const text = await readFile(path, "utf8");
        assertEqual(await readFile(manifest.copy, "utf8"), text, "the copy of the design");

        const taken = await there.act("take", { manifest });
        assert(taken?.ok === true, "agentdesign serve did not take it", taken);
        output(await theirs.call("create_page", { name: "Elsewhere", file: path }));
        // The app writes it no more, whoever asks.
        assertEqual(failure(await mine.call("open_file", { path })), "read-failed", "an agent");
        assertEqual(await running.tabs.open(path), false, "the person");

        const back = await there.act("release", { path });
        assert(back?.ok === true, "agentdesign serve did not let go of it", back);
        assertEqual(
          failure(await theirs.call("create_page", { name: "Late", file: path })),
          "file-not-open",
          "an agent of the other",
        );
        const again = await here.act("take", { manifest: back.manifest });
        assert(again?.ok === true, "the app did not take it back", again);
        assert(await running.tabs.open(path), "it does not open in the app again");
        assertEqual(
          await pagesShown(running),
          ["Typed in the app", "Elsewhere"],
          "the pages shown",
        );
        const images = await waitFor("its image", async () => {
          const found = (await contents.executeJavaScript(SCENE_IMAGES)) as { loaded: boolean }[];
          return found.length > 0 ? found : undefined;
        });
        assertEqual(
          images.map(({ loaded }) => loaded),
          [true],
          "the images shown",
        );
        await execute(running, "createPage", { name: "Home again" });
        assert((await running.controller.flush()).ok, "the save failed");
        assertEqual(
          await pagesOnDisk(path),
          ["Typed in the app", "Elsewhere", "Home again"],
          "the file",
        );
      } finally {
        await Promise.all([mine.close(), theirs.close()]);
        assertEqual(await server.stop(), 0, "how agentdesign serve ended");
      }
    },
  );
}

/**
 * The window on the `agentdesign serve` of `folder` that was there before it (`scripts/smoke.ts`
 * started it), which it joined on `answers`: the person was asked. It ends with the window closed.
 */
export async function joinedChecks(
  running: RunningApp,
  folder: string,
  { asked, fixture }: { asked: HostIdentity[]; fixture: string },
): Promise<void> {
  const contents = live(() => running.page);
  const path = join(folder, "joined.opendesign");
  const { now } = running.link;
  assert(now !== null, "the window has no server");

  await check(
    "a server that was there is joined once the person says so, and shown as one",
    async () => {
      assertEqual(
        asked.map(({ kind, folder: served }) => [kind, served]),
        [["folder", folder]],
        "what the person was asked about",
      );
      assertEqual(now.owned, false, "the server is the window's own");
      const notice = await waitFor(
        "the notice",
        async () => (await snapshot(running)).notice ?? undefined,
      );
      assert(notice.includes("goes on once the window closes"), "the notice", notice);
      await copyFile(fixture, path);
      assert(await running.openPath(path), "open failed");
      await waitFor("the design in the window", async () =>
        (await snapshot(running)).nodes.length > 0 ? true : undefined,
      );
      // Home showed first, though nobody asked for it (#111).
      await waitFor("Back, to Home", async () =>
        Menu.getApplicationMenu()?.getMenuItemById("back")?.enabled === true ? true : undefined,
      );
      // Only its folder is served: a file elsewhere is refused in words, not opened by the window.
      assertEqual(await running.openPath(fixture), false, "a file out of its folder");
    },
  );

  await check("the images a person places on it show at once", async () => {
    const before = (await contents.executeJavaScript(SCENE_IMAGES)) as { loaded: boolean }[];
    for (const count of [1, 2]) {
      menuAction("place-image");
      // oxlint-disable-next-line no-await-in-loop -- one after the other: the second is what failed
      const images = await waitFor(`image ${count}`, async () => {
        const found = (await contents.executeJavaScript(SCENE_IMAGES)) as typeof before;
        return found.length === before.length + count ? found : undefined;
      });
      assert(
        images.every(({ loaded }) => loaded),
        "an image is shown as missing",
        images,
      );
    }
    // The last one is selected: the page's own properties show again.
    await key(running.page, "Escape");
  });

  await check(
    "with the window hidden, an agent has the design the person last had in front (#149)",
    async () => {
      const { tabs, window } = running;
      const beside = join(folder, "beside.opendesign");
      await copyFile(fixture, beside);
      assert(await running.openPath(beside), "open failed");
      const agent = await connect(`${now.client.address}/mcp`, "asks-of-this");
      /** The design the agent is told of, or why none. */
      const told = async () => {
        const answer = await agent.call("get_selection");
        return answer.isError === true ? failure(answer) : output(answer).file;
      };
      const tells = (what: string, wanted: string) =>
        waitFor(what, async () => ((await told()) === wanted ? true : undefined));
      try {
        await tells("the design in front, the window shown", beside);
        window.hide();
        await waitFor("the page to be hidden", async () =>
          (await contents.executeJavaScript(`document.visibilityState`)) === "hidden"
            ? true
            : undefined,
        );
        // Said by the page after that it is hidden: once the server has it, it has both.
        await contents.executeJavaScript(`(() => {
          const field = document.querySelector('[aria-label="Page name"]');
          field.focus();
          field.value = "Hidden";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        })()`);
        await waitFor("what the page said last", async () =>
          (await pagesOnDisk(beside)).includes("Hidden") ? true : undefined,
        );
        assertEqual(await told(), beside, "the design in front, the window hidden");

        const [first, second] = tabs.list();
        assert(first !== undefined && second !== undefined, "two designs are not open");
        tabs.activate(first.id);
        await tells("the other tab, shown meanwhile", path);
        tabs.activate(null);
        await tells("Home, shown meanwhile", "no-document-open");
        tabs.activate(second.id);
        await tells("a design again, after Home", beside);
        assert(await tabs.close(second.id), "close was refused");
        await tells("the design left in front by one closed meanwhile", path);
      } finally {
        await agent.close();
        window.show();
      }
    },
  );

  await check(
    "that server stopped is waited for, and no longer said to be once it is back",
    async () => {
      const status = async () => (await snapshot(running)).status ?? "";
      await writeFile(join(folder, "stop"), "");
      await waitFor("that it stopped, in the window", async () =>
        (await status()).includes("stopped: waiting for it") ? true : undefined,
      );
      await writeFile(join(folder, "start"), "");
      await waitFor("the window on it again", async () => running.link.now ?? undefined);
      await waitFor("the message to go", async () =>
        (await status()).includes("waiting for it") ? undefined : true,
      );
      const agent = await connect(`${now.client.address}/mcp`, "on-it-again");
      try {
        output(await agent.call("open_file", { path }));
        output(await agent.call("create_page", { name: "An agent's", file: path }));
      } finally {
        await agent.close();
      }
      await waitFor("the agent's page: the window follows it again", async () =>
        (await pagesShown(running)).includes("An agent's") ? true : undefined,
      );
      await typePageName(running, "It is back");
      await key(running.page, "Enter");
      await waitFor("a change on it", async () =>
        (await pagesOnDisk(path)).includes("It is back") ? true : undefined,
      );
    },
  );

  await check(
    "the window closed, that server and the work of its agents go on, with what was typed last",
    async () => {
      const agent = await connect(`${now.client.address}/mcp`, "goes-on");
      const other = await connect(`${now.client.address}/mcp`, "beside-it");
      const { transactionId } = output<{ transactionId: string }>(
        await agent.call("begin_transaction", { file: path }),
      );
      output(await agent.call("create_page", { name: "Staged", file: path, transactionId }));
      await typePageName(running, "Typed on close");
      app.once("will-quit", (event) => event.preventDefault());
      const closed = new Promise<void>((resolve) => running.window.once("closed", () => resolve()));
      running.window.close();
      await closed;
      assert((await pagesOnDisk(path)).includes("Typed on close"), "what was typed is not there");
      try {
        assert((await now.client.identity()).ok, "the server went with the window");
        output(await other.call("create_page", { name: "Alone", file: path }));
        const committed = await agent.call("commit_transaction", { transactionId });
        // Written beside it since: the server says so itself, as ever.
        assertEqual(failure(committed), "changed-since-begin", "the transaction");
        output(await agent.call("rollback_transaction", { transactionId }));
        assert((await pagesOnDisk(path)).includes("Alone"), "the agent's page is not there");
      } finally {
        await Promise.all([agent.close(), other.close()]);
      }
    },
  );
}
