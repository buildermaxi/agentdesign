// The MCP checks of the smoke test: an SDK client on the running app's own HTTP server, the same
// tool sequence as the MCP's end-to-end test, then what the window, the file and Edit → Undo show.

import {
  BUILD_VERSION,
  type CopiedLayers,
  createDocument,
  getPages,
  isBeingRead,
  readCopiedLayers,
  serializeDocument,
  validateDocument,
} from "@opendesign/core";
import {
  buildWalletCard,
  connectAgent as connect,
  toolInventory,
  type ToolResult,
} from "@opendesign/mcp/testing";
import { clipboard, ClipboardItem, Menu, type MenuItem } from "electron";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { COPY_MCP_URL_ITEM } from "../../src/app.ts";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  assertSceneMatches,
  check,
  closeAll,
  closeOthers,
  goTo,
  live,
  newFile,
  openedDocument,
  openFile,
  type Snapshot,
  snapshot,
  waitFor,
} from "./harness.ts";
import { killRenderer } from "./kill-renderer.ts";

type TreeEntry = { id: string; name: string; children?: TreeEntry[] };

/** The structured output of a successful call. */
export function output<T = Record<string, unknown>>(result: ToolResult): T {
  assert(result.isError !== true, "the tool call failed", result.content);
  assert(result.structuredContent !== undefined, "no structured content", result);
  return result.structuredContent as T;
}

/** The `reason` of a failed call. */
export function failure(result: ToolResult): string {
  assert(result.isError === true, "the tool call succeeded", result.structuredContent);
  const error = (result.structuredContent as { error?: { reason?: unknown } } | undefined)?.error;
  assert(typeof error?.reason === "string", "no structured error", result);
  return error.reason;
}

/** The SDK's client, connected to the app's MCP server as an agent. */
export { connect };

/** The status of a bare `tools/list` POST to `url` with `headers` added. */
function rawPost(url: string, headers: Record<string, string>): Promise<number> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  });
}

/** True when `port` of 127.0.0.1 can be listened on. */
export function isPortFree(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function menuItem(menu: string, label: string): MenuItem {
  const item = Menu.getApplicationMenu()
    ?.items.find((entry) => entry.label === menu)
    ?.submenu?.items.find((entry) => entry.label === label);
  assert(item !== undefined, `no ${menu} → ${label} menu item`);
  return item;
}

/** The layers on the clipboard once their images are read, and the clipboard's HTML as it is written. */
export function wholeCopy(): Promise<{ layers: CopiedLayers; written: string }> {
  return waitFor("a whole copy of layers on the clipboard", async () => {
    const [item] = await clipboard.read();
    if (item?.types.includes("text/html") !== true) return undefined;
    const html = await item.getType("text/html");
    const text = html instanceof Blob ? await html.text() : String(html);
    const layers = readCopiedLayers(text);
    if (typeof layers === "string" || isBeingRead(layers)) return undefined;
    return { layers, written: decodeURIComponent(text) };
  });
}

/**
 * The clipboard's contents, every format of every entry, as new items: Electron refuses to write
 * back the items `clipboard.read` returns. A format that cannot be read is left out, and so is an
 * entry with none left.
 */
export async function copyClipboard(): Promise<ClipboardItem[]> {
  const items = await clipboard.read();
  const copies = await Promise.all(
    items.map(async (item) => {
      const formats = await Promise.all(
        item.types.map(async (type) => {
          try {
            return [[type, await item.getType(type)] as const];
          } catch {
            return [];
          }
        }),
      );
      const entries = formats.flat();
      return entries.length === 0 ? [] : [new ClipboardItem(Object.fromEntries(entries))];
    }),
  );
  return copies.flat();
}

/**
 * Makes the renderer stop answering: a script that never ends. Only killing the renderer process
 * ends it, after which the app loads the window again.
 */
async function hangRenderer(running: RunningApp): Promise<void> {
  // The page logs a mark, then loops: the log reaches main even from a renderer that loops, and
  // once it is there, a request sent after cannot be answered first. Without it, a request sent
  // right after the script could reach the page before it and be answered, and the renderer then
  // hung for good, every check after failing.
  const contents = live(() => running.page);
  const mark = `opendesign-smoke-hang-${Date.now()}`;
  let listener: ((details: { message: string }) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        listener = (details) => {
          if (details.message === mark) resolve();
        };
        contents.on("console-message", listener);
        contents.executeJavaScript(`console.log("${mark}"); for (;;) {}`).catch(() => {});
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out waiting for the renderer to hang.")),
          10_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (listener !== undefined) contents.off("console-message", listener);
  }
}

/** Kills the hung renderer, then waits for the reloaded window to have the document open again. */
async function recover(running: RunningApp): Promise<void> {
  killRenderer(running.page);
  await openedDocument(running);
}

/** The most an agent may wait beside a page that hangs: far under what is given to a page. */
const HUNG_ANSWER_MS = 2_000;

export async function mcpChecks(running: RunningApp, folder: string): Promise<void> {
  const { server } = running;
  const controller = live(() => running.controller);
  const contents = live(() => running.page);
  const url = server.running ? server.url : "";
  const empty = serializeDocument(createDocument());
  /** What the agent built: the saved file's text and the scene that showed it. */
  let built: { text: string; scene: Snapshot } | undefined;

  await check("the MCP server runs, and the menu shows its URL and copies it", async () => {
    assert(server.running, "the MCP server is off", server);
    const item = Menu.getApplicationMenu()?.getMenuItemById(COPY_MCP_URL_ITEM);
    assert(item?.enabled === true, "the menu item is not enabled", item?.label);
    assert(item.label.includes(url), "the menu item does not show the URL", item.label);
    // The developer's clipboard, in all its formats, is put back after.
    const previous = await copyClipboard();
    try {
      await clipboard.writeText("");
      item.click();
      // Electron's clipboard is asynchronous: the click starts the copy.
      await waitFor("the URL in the clipboard", async () =>
        (await clipboard.readText()) === url ? true : undefined,
      );
    } finally {
      if (previous.length === 0) clipboard.clear();
      else await clipboard.write(previous);
    }
  });

  await check(
    "an agent's tool calls change the scene with no reload, and the file is the document",
    async () => {
      const path = join(folder, "agent.opendesign");
      assert(await newFile(running, path), "create failed");
      assertEqual(serializeDocument(await openedDocument(running)), empty, "the new document");
      let loads = 0;
      const countLoad = () => loads++;
      contents.on("did-start-loading", countLoad);
      const agent = await connect(url, "e2e-agent");
      try {
        const { call } = agent;
        const { tools } = await agent.client.listTools();
        // The app has every service, so it serves the whole registry.
        assertEqual(
          tools.map((tool) => tool.name),
          toolInventory().map((tool) => tool.name),
          "the tools served",
        );
        await buildWalletCard(async (tool, args) => {
          const reply = output(await call(tool, args));
          // One document is open: each write says it was in this one.
          if (tool === "delete_nodes") assertEqual(reply.file, path, "the file written");
          return reply;
        });
      } finally {
        await agent.close();
        contents.off("did-start-loading", countLoad);
      }
      assertEqual(loads, 0, "window loads during the tool calls");

      const doc = await openedDocument(running);
      const valid = validateDocument(doc);
      assertEqual(valid.ok ? [] : valid.errors, [], "document errors");
      const [page] = getPages(doc);
      assert(page !== undefined, "no page");
      const scene = await snapshot(running);
      assertSceneMatches(doc, scene, page);
      assertEqual(scene.pages, [{ name: "Wallet", current: true }], "page list");
      const flushed = await controller.flush();
      assert(flushed.ok, "the save failed", flushed);
      const text = await readFile(path, "utf8");
      assertEqual(text, serializeDocument(doc), "file on disk");
      built = { text, scene };
    },
  );

  await check(
    "Edit → Undo, repeated, takes the agent's work out of the document, the scene and the file",
    async () => {
      const path = controller.path;
      assert(path !== null && built !== undefined, "the agent built nothing");
      const undo = menuItem("Edit", "Undo");
      /** Clicks Undo, waits for the document to change, and repeats until it is empty. */
      const undoAll = async (steps: number): Promise<void> => {
        const before = serializeDocument(await openedDocument(running));
        if (before === empty) return;
        assert(steps < 50, "undo never reaches the empty document", before);
        undo.click();
        await waitFor("the undo to change the document", async () => {
          const after = serializeDocument(await openedDocument(running));
          return after === before ? undefined : true;
        });
        await undoAll(steps + 1);
      };
      await undoAll(0);
      const scene = await snapshot(running);
      assertEqual([scene.nodes, scene.pages], [[], []], "scene after undo");
      const flushed = await controller.flush();
      assert(flushed.ok, "the save failed", flushed);
      assertEqual(await readFile(path, "utf8"), empty, "file on disk after undo");
    },
  );

  await check(
    "undo_my_changes takes back one agent's work in the app, keeps the other's, and Edit → Undo takes the undo back",
    async () => {
      const path = controller.path;
      assert(path !== null, "no document open");
      const mine = await connect(url, "smoke-mine");
      const other = await connect(url, "smoke-other");
      const names = async () =>
        Object.values((await openedDocument(running)).pages).map((page) => page.name);
      try {
        output(await mine.call("create_page", { name: "Mine" }));
        output(await other.call("create_page", { name: "Theirs" }));
        // At once after the page: the checkpoint still comes between the two (#201).
        const { checkpointId } = output<{ checkpointId: string }>(
          await mine.call("checkpoint", { name: "One page" }),
        );
        output(await mine.call("create_page", { name: "Tried" }));
        const back = output<{ entries: number }>(
          await mine.call("undo_my_changes", { to: checkpointId }),
        );
        assertEqual(back.entries, 1, "entries undone back to the checkpoint");
        assertEqual(await names(), ["Mine", "Theirs"], "pages back at the checkpoint");
        const undone = output<{ entries: number }>(await mine.call("undo_my_changes"));
        assertEqual(undone.entries, 1, "entries undone");
      } finally {
        await mine.close();
        await other.close();
      }
      assertEqual(await names(), ["Theirs"], "pages after undo_my_changes");
      assertEqual(
        (await snapshot(running)).pages,
        [{ name: "Theirs", current: true }],
        "page list",
      );
      const flushed = await controller.flush();
      assert(flushed.ok, "the save failed", flushed);
      assertEqual(
        await readFile(path, "utf8"),
        serializeDocument(await openedDocument(running)),
        "file on disk",
      );
      menuItem("Edit", "Undo").click();
      await waitFor("the undo of the undo", async () =>
        (await names()).length === 2 ? true : undefined,
      );
      assertEqual((await names()).toSorted(), ["Mine", "Theirs"], "pages after Edit → Undo");
    },
  );

  await check(
    "a transaction leaves the window, the file and the history alone until its commit, one Edit → Undo",
    async () => {
      const path = controller.path;
      assert(path !== null, "no document open");
      const flushedBefore = await controller.flush();
      assert(flushedBefore.ok, "the save failed", flushedBefore);
      const before = serializeDocument(await openedDocument(running));
      const fileBefore = await readFile(path, "utf8");
      const names = async () =>
        Object.values((await openedDocument(running)).pages)
          .map((page) => page.name)
          .toSorted();
      const agent = await connect(url, "smoke-transaction");
      try {
        const { transactionId } = output<{ transactionId: string }>(
          await agent.call("begin_transaction"),
        );
        output(await agent.call("create_page", { name: "Staged", transactionId }));
        output(await agent.call("create_page", { name: "Staged too", transactionId }));
        const staged = output<{ pages: { name: string }[] }>(
          await agent.call("get_tree", { depth: 0, transactionId }),
        );
        assert(
          staged.pages.some((page) => page.name === "Staged"),
          "the copy has the staged page",
          staged,
        );
        assertEqual(serializeDocument(await openedDocument(running)), before, "staged: document");
        const flushed = await controller.flush();
        assert(flushed.ok, "the save failed", flushed);
        assertEqual(await readFile(path, "utf8"), fileBefore, "staged: file on disk");

        output(await agent.call("commit_transaction", { transactionId }));
        const committed = await names();
        assert(committed.includes("Staged") && committed.includes("Staged too"), "committed");
        await waitFor("the scene to show the committed pages", async () =>
          (await snapshot(running)).pages.length === committed.length ? true : undefined,
        );
        // One Edit → Undo takes the whole block back.
        menuItem("Edit", "Undo").click();
        await waitFor("the undo of the block", async () =>
          serializeDocument(await openedDocument(running)) === before ? true : undefined,
        );

        // A rollback leaves everything as it was.
        const second = output<{ transactionId: string }>(await agent.call("begin_transaction"));
        output(
          await agent.call("create_page", { name: "Dropped", transactionId: second.transactionId }),
        );
        output(await agent.call("rollback_transaction", { transactionId: second.transactionId }));
        assertEqual(serializeDocument(await openedDocument(running)), before, "after rollback");
      } finally {
        await agent.close();
      }
      const flushed = await controller.flush();
      assert(flushed.ok, "the save failed", flushed);
      assertEqual(await readFile(path, "utf8"), before, "file on disk at the end");
    },
  );

  await check("the agent's saved file, opened in the app, shows the same scene", async () => {
    assert(built !== undefined, "the agent built nothing");
    // The same text as the file before Undo, which emptied that file.
    const path = join(folder, "reopened.opendesign");
    await writeFile(path, built.text);
    assert(await openFile(running, path), "open was refused");
    assertEqual(serializeDocument(await openedDocument(running)), built.text, "document");
    assertEqual(await snapshot(running), built.scene, "scene");
  });

  await check(
    "writes of two agents at the same moment are separate Edit → Undo steps: authors are kept",
    async () => {
      const before = serializeDocument(await openedDocument(running));
      const alice = await connect(url, "alice");
      const bob = await connect(url, "bob");
      try {
        // At once: a server that is not slowed has both within the merge window, where one author's two
        // writes would be one entry, one Undo, both gone. `session.test.ts` of `core` has the window itself,
        // on a clock of its own.
        await Promise.all([
          alice.call("create_page", { name: "Alice" }).then(output),
          bob.call("create_page", { name: "Bob" }).then(output),
        ]);
      } finally {
        await Promise.all([alice.close(), bob.close()]);
      }
      const names = async () => {
        const doc = await openedDocument(running);
        return getPages(doc).map((id) => doc.pages[id]?.name);
      };
      const both = await names();
      assert(both.includes("Alice") && both.includes("Bob"), "a page is missing", both);
      const undo = menuItem("Edit", "Undo");
      undo.click();
      const left = await waitFor("the undo", async () => {
        const now = await names();
        return now.length < both.length ? now : undefined;
      });
      assertEqual(left.length, both.length - 1, "pages left after one Undo");
      undo.click();
      await waitFor("the second undo", async () =>
        serializeDocument(await openedDocument(running)) === before ? true : undefined,
      );
      // The next check reads this file from disk: the undo is in memory before it is saved (#229).
      const flushed = await controller.flush();
      assert(flushed.ok, "the save failed", flushed);
    },
  );

  await check(
    "create_file, then writes sent at once reach it; open_file of another file, then back: from disk",
    async () => {
      // In folders that do not exist yet (#199).
      const created = join(folder, "made", "by-agent", "agent-created.opendesign");
      const other = join(folder, "reopened.opendesign");
      const agent = await connect(url, "file-agent");
      try {
        const { call } = agent;
        const { path, pageId } = output<{ path: string; pageId: string }>(
          await call("create_file", { path: created }),
        );
        assertEqual(path, created, "create");
        const written = JSON.parse(await readFile(created, "utf8")) as { pages: object };
        assertEqual(Object.keys(written.pages), [pageId], "the new file's pages");
        // Sent as soon as create_file answered: the new document is open, its page empty.
        const { nodeId } = output<{ nodeId: string }>(
          await call("create_artboard", { pageId, name: "Board", width: 200, height: 100 }),
        );
        output(await call("insert_html", { parent: nodeId, html: "<p>Made by an agent</p>" }));
        const info = output<{ appVersion: string; document: Record<string, unknown> }>(
          await call("get_document_info", { file: created }),
        );
        assertEqual(
          { ...info.document, lastSave: null },
          {
            name: "agent-created.opendesign",
            path: created,
            schema: createDocument().schema,
            notesLength: 0,
            pageCount: 1,
            pages: [
              {
                id: pageId,
                name: "Page 1",
                artboardCount: 1,
                artboards: [{ id: nodeId, name: "Board", x: 0, y: 0, width: 200, height: 100 }],
              },
            ],
            fontCount: 0,
            fonts: [],
            tokenCount: 0,
            tokens: { types: {}, modeCount: 1, modes: ["default"] },
            nodeCount: 2,
            lastSave: null,
          },
          "document info",
        );
        assertEqual(info.appVersion, BUILD_VERSION, "the app's version, not Electron's");
        await goTo(running, created);
        const made = serializeDocument(await openedDocument(running));

        assertEqual(output(await call("open_file", { path: other })), { path: other }, "open");
        await goTo(running, other);
        assertEqual(
          serializeDocument(await openedDocument(running)),
          await readFile(other, "utf8"),
          "other",
        );
        // The first file stays open in its tab, saved as it changes.
        assert((await running.tabs.at(created)?.controller.flush())?.ok === true, "no save");
        assertEqual(await readFile(created, "utf8"), made, "the created file on disk");
        // Two are open: a call that names none of their nodes says which.
        assertEqual(failure(await call("get_tree")), "file-required", "no file given");
        assertEqual(output(await call("open_file", { path: created })), { path: created }, "back");
        await goTo(running, created);
        const { pages } = output<{ pages: TreeEntry[] }>(
          await call("get_tree", { depth: 3, file: created }),
        );
        assertEqual(
          pages.map((page) => page.name),
          ["Page 1"],
          "the pages read back",
        );
        assertEqual(serializeDocument(await openedDocument(running)), made, "the document");

        // Never over an existing file; never a relative path.
        assertEqual(
          failure(await call("create_file", { path: other })),
          "already-exists",
          "exists",
        );
        assertEqual(
          failure(await call("open_file", { path: "reopened.opendesign" })),
          "invalid-path",
          "relative",
        );
        assertEqual(controller.path, created, "the open file after the refusals");
      } finally {
        await agent.close();
      }
    },
  );

  await check(
    "an ID kept from a file created before another is refused there, never applied (#114)",
    async () => {
      const first = join(folder, "ids-first.opendesign");
      const second = join(folder, "ids-second.opendesign");
      const agent = await connect(url, "ids-agent");
      try {
        const { call } = agent;
        /** A page and an artboard in the new file at `path`: their IDs. */
        const build = async (path: string) => {
          const { pageId } = output<{ pageId: string }>(await call("create_file", { path }));
          await goTo(running, path);
          assert(await closeOthers(running), "close was refused");
          const { nodeId } = output<{ nodeId: string }>(
            await call("create_artboard", { pageId, name: "Board", width: 100, height: 100 }),
          );
          return [pageId, nodeId] as const;
        };
        const [, staleId] = await build(first);
        const inSecond = await build(second);
        assert(!inSecond.includes(staleId), "the second file reuses an ID", inSecond);
        const before = serializeDocument(await openedDocument(running));
        assertEqual(
          failure(
            await call("set_styles", {
              nodeIds: [staleId],
              declarations: [{ property: "opacity", value: "0.5" }],
            }),
          ),
          "rejected",
          "the stale ID",
        );
        assertEqual(serializeDocument(await openedDocument(running)), before, "the second file");
        assertEqual(controller.path, second, "the open file");
      } finally {
        await agent.close();
      }
    },
  );

  await check(
    "an agent's open while a document's save fails leaves it open and unsaved, discarding nothing",
    async () => {
      const inside = join(folder, "unwritable");
      const away = join(folder, "unwritable-away");
      const path = join(inside, "unwritable.opendesign");
      await mkdir(inside);
      await writeFile(path, empty);
      assert(await openFile(running, path), "open was refused");
      await openedDocument(running);
      const agent = await connect(url, "file-agent");
      try {
        // Its folder gone, the next save fails, whoever runs the test.
        await rename(inside, away);
        output(await agent.call("create_page", { name: "Unsaved" }));
        await waitFor("the save to fail", async () =>
          (await controller.flush()).ok ? undefined : true,
        );
        const other = join(folder, "reopened.opendesign");
        await writeFile(other, empty);
        output(await agent.call("open_file", { path: other }));
        assert(running.tabs.at(other) !== undefined, "the other file has no tab");
        assertEqual(controller.path, path, "the file shown");
        const info = output<{ document: { lastSave: unknown } }>(
          await agent.call("get_document_info", { file: path }),
        );
        assert(
          (info.document.lastSave as { ok?: unknown } | null)?.ok === false,
          "the failed save is not reported",
          info,
        );
        output(await agent.call("open_file", { path }));
        const doc = await openedDocument(running);
        assert(
          getPages(doc).some((id) => doc.pages[id]?.name === "Unsaved"),
          "the unsaved change is gone",
        );
      } finally {
        await rename(away, inside);
        await agent.close();
      }
      // Back in place: the change reaches the disk and the file can go.
      assert((await controller.flush()).ok, "the save still fails");
    },
  );

  await check("with no document open, a tool call returns no-document-open", async () => {
    assert(await closeAll(running), "close was refused");
    const agent = await connect(url, "e2e-agent");
    try {
      assertEqual(failure(await agent.call("get_tree")), "no-document-open", "read");
      assertEqual(
        failure(await agent.call("create_page", { name: "Nowhere" })),
        "no-document-open",
        "write",
      );
      // The file tools need no document.
      assertEqual(
        output<{ document: unknown }>(await agent.call("get_document_info")).document,
        null,
        "document info",
      );
      const path = join(folder, "reopened.opendesign");
      assertEqual(output(await agent.call("open_file", { path })), { path }, "open_file");
      output(await agent.call("get_tree"));
      assert(await closeAll(running), "close was refused");
    } finally {
      await agent.close();
    }
  });

  await check(
    "a page that hangs keeps no agent waiting; killed, it comes back with what agents did",
    async () => {
      assert(await openFile(running, join(folder, "reopened.opendesign")), "open was refused");
      await openedDocument(running);
      const agent = await connect(url, "e2e-agent");
      try {
        await hangRenderer(running);
        const started = Date.now();
        output(await agent.call("create_page", { name: "While it hung" }));
        output(await agent.call("get_tree"));
        // clock: 12 ms alone, while the page never answers: two processes, whose CPU time says nothing of a wait.
        assert(Date.now() - started < HUNG_ANSWER_MS, "the agent waited for the page");
        await recover(running);
        const { pages } = await snapshot(running);
        assert(
          pages.some(({ name }) => name === "While it hung"),
          "the page came back without what the agent did",
          pages,
        );
        // The hung page is the only one that went: the agent goes on.
        output(await agent.call("get_tree"));
      } finally {
        await agent.close();
      }
    },
  );

  await check("a request with a wrong Host or any Origin is refused by the app", async () => {
    const { port } = new URL(url);
    assertEqual(await rawPost(url, { host: `evil.example:${port}` }), 403, "wrong Host");
    assertEqual(await rawPost(url, { host: "127.0.0.1:1" }), 403, "wrong port in Host");
    assertEqual(await rawPost(url, { origin: "http://evil.example" }), 403, "an Origin");
    assertEqual(await rawPost(url, { origin: "null" }), 403, "Origin null");
    const allowed = await rawPost(url, { host: `localhost:${port}` });
    assert(allowed !== 403, "a request with a good Host is refused too", allowed);
  });
}
