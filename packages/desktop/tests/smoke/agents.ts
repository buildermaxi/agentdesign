// The checks of what a person sees of agents in the smoke test (#172, #138): Settings → MCP, where an agent
// over HTTP and one through the stdio bridge, launched by the very command the app gives, are listed with
// their calls; connecting one from there and from Home; and a canvas that says who works on it, and no more.

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { clipboard, type WebContents } from "electron";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  menuAction,
  press,
  says,
  textOf,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { click, key } from "./input.ts";
import { connect, copyClipboard, failure, output } from "./mcp.ts";
import { CONNECT_DIALOG, MCP_SETTINGS, WORKING } from "./scripts.ts";

type Point = [number, number];
type Setup = { state: string; text: string } | null;

type Mcp = {
  server: string;
  agents: string[];
  calls: { state: string; text: string }[] | null;
  setup: Setup;
};

/** Whether the person is asked whose read of the design it is. */
const asks = (setup: Setup) => setup?.text.includes("Yes, it is") === true;

/** The window's own page: Home, Settings and their dialogs. */
const own = (running: RunningApp) => running.window.webContents;

const readMcp = async (running: RunningApp) =>
  (await own(running).executeJavaScript(MCP_SETTINGS)) as Mcp | null;

/** Waits for Settings → MCP to pass `test`. */
async function mcpShows(
  running: RunningApp,
  what: string,
  test: (shown: Mcp) => boolean = () => true,
): Promise<Mcp> {
  let last: Mcp | null = null;
  try {
    return await waitFor(what, async () => {
      last = await readMcp(running);
      return last !== null && test(last) ? last : undefined;
    });
  } catch {
    assert(false, `Settings → MCP never showed ${what}`, last);
  }
}

/** Shows Settings → MCP over what is in front. */
async function openMcp(running: RunningApp): Promise<Mcp> {
  if ((await textOf(own(running), ".od-settings")) === "") menuAction("settings");
  await says(own(running), ".od-settings", "Settings");
  await press(own(running), "MCP");
  return mcpShows(running, "the server", (shown) => shown.server !== "");
}

async function closeSettings(running: RunningApp): Promise<void> {
  if ((await textOf(own(running), ".od-settings")) === "") return;
  menuAction("settings");
  await waitFor("the Settings to close", async () =>
    (await textOf(own(running), ".od-settings")) === "" ? true : undefined,
  );
}

/** The dialog that connects one more. */
type Shown = {
  clients: { label: string; picked: boolean; center: Point }[];
  form: string;
  text: string;
  button: string;
  copy: Point;
  formList: Point;
  forms: Record<string, Point>;
  setup: Setup;
};

const readDialog = (page: WebContents) =>
  page.executeJavaScript(CONNECT_DIALOG) as Promise<Shown | null>;

/** The dialog that connects an agent, once it is as `test` says. */
async function dialogShows(
  page: WebContents,
  what: string,
  test: (dialog: Shown) => boolean = () => true,
): Promise<Shown> {
  return waitFor(what, async () => {
    const dialog = await readDialog(page);
    return dialog !== null && test(dialog) ? dialog : undefined;
  });
}

async function closeDialog(page: WebContents): Promise<void> {
  await key(page, "Escape");
  await waitFor("the dialog to close", async () =>
    (await readDialog(page)) === null ? true : undefined,
  );
}

/** Opens it from Settings → MCP or Home, whichever shows. */
async function openConnect(running: RunningApp): Promise<Shown> {
  await press(own(running), "Connect an agent…");
  return dialogShows(own(running), "the dialog");
}

/** Shows the snippet of `form`, picked in its list. */
async function pickForm(page: WebContents, form: string): Promise<Shown> {
  await click(page, (await dialogShows(page, "the dialog")).formList);
  const { forms } = await dialogShows(page, "the list", (d) => d.forms[form] !== undefined);
  await click(page, forms[form] as Point);
  return dialogShows(page, `the ${form} snippet`, (d) => d.form === form);
}

/** Does `body`, which copies, then puts back what the clipboard had. */
async function withClipboard(body: () => Promise<void>): Promise<void> {
  const previous = await copyClipboard();
  try {
    await body();
  } finally {
    if (previous.length === 0) clipboard.clear();
    else await clipboard.write(previous);
  }
}

/** A real click on the dialog's Copy, until the clipboard has the snippet shown. */
async function copySnippet(page: WebContents): Promise<void> {
  const { copy, text, form } = await dialogShows(page, "the snippet");
  await clipboard.writeText("");
  await click(page, copy);
  await waitFor(`the ${form} snippet in the clipboard`, async () =>
    (await clipboard.readText()) === text ? true : undefined,
  );
  await dialogShows(page, "Copied", ({ button }) => button === "Copied");
}

/** What the canvas shows, and what has the keys: neither moves for what an agent does. */
const VIEW = `(() => {
  const { width, x, y } = document.querySelector(".od-camera").getBoundingClientRect();
  return [width, x, y, document.activeElement?.className ?? null].join();
})()`;

/** Who works on the design that `page` shows, as it says it. */
const working = (page: WebContents) => page.executeJavaScript(WORKING) as Promise<string[]>;

export async function agentsChecks(running: RunningApp, folder: string): Promise<void> {
  const { server, tabs } = running;
  assert(server.running, "the MCP server is off");
  const inside = join(folder, "agents");
  await mkdir(inside);
  const [first, second] = [join(inside, "first.opendesign"), join(inside, "second.opendesign")];
  const window = own(running);
  let bridged: Client | undefined;
  const http = await connect(server.url, "smoke-http");
  let board = "";
  try {
    await check(
      "with an agent connected and none at work, the editor says nothing of agents",
      async () => {
        assert(await closeAll(running), "close was refused");
        for (const path of [first, second]) {
          // oxlint-disable-next-line no-await-in-loop -- in this order.
          await writeDocument(path, (exec) => {
            const { pageId } = exec("createPage", { name: "One" });
            const made = exec("createArtboard", { pageId, name: "Board", width: 100, height: 100 });
            if (path === first) board = made.nodeId as string;
          });
          // oxlint-disable-next-line no-await-in-loop -- as above.
          assert(await tabs.open(path), "open failed");
        }
        output(await http.call("list_files"));
        for (const page of [window, running.page]) {
          // oxlint-disable-next-line no-await-in-loop -- one page after the other
          const words = (await page.executeJavaScript(`document.body.innerText`)) as string;
          assert(!/smoke-http|working|MCP/i.test(words), "what the editor says of agents", words);
        }
        assertEqual(await working(running.page), [], "who works here");
      },
    );

    await check("Settings → MCP gives the address, and Copy each way to connect", async () => {
      const { server: said } = await openMcp(running);
      assert(said.includes(server.url), "the address is not given", said);
      const { port } = new URL(server.url);
      assert(port !== "7431", "the smoke test's port is the default one");
      await openConnect(running);
      await withClipboard(async () => {
        for (const form of ["http", "stdio"]) {
          // oxlint-disable-next-line no-await-in-loop -- one clipboard
          const { text } = await pickForm(window, form);
          assert(text.includes(`127.0.0.1:${port}/mcp`), "a snippet with another address", text);
          // oxlint-disable-next-line no-await-in-loop -- one clipboard
          await copySnippet(window);
        }
      });
      const words = await textOf(window, ".od-dialog");
      assert(words.includes("Node 24 or later"), "what the bridge needs is not said", words);
    });

    await check("the dialog closed over Settings stays closed over the design", async () => {
      await closeDialog(window);
      await mcpShows(running, "the wait", ({ setup }) => setup?.state === "waiting");
      // Left by the menu, then by the tab: neither is going on from Home.
      for (const leave of [() => closeSettings(running), () => press(window, "second")]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await leave();
        // oxlint-disable-next-line no-await-in-loop -- as above
        await waitFor("the design", async () => (tabs.active?.path === second ? true : undefined));
        // Nothing says that no dialog will come: one took some milliseconds.
        // oxlint-disable-next-line no-await-in-loop -- as above
        await new Promise((resolve) => setTimeout(resolve, 500));
        // oxlint-disable-next-line no-await-in-loop -- as above
        assertEqual(await readDialog(running.page), null, "the dialog over the design");
        // oxlint-disable-next-line no-await-in-loop -- as above
        await openMcp(running);
      }
      await openConnect(running);
      await pickForm(window, "stdio");
    });

    await check(
      "an agent over HTTP and one through the bridge are listed by name, their calls on demand",
      async () => {
        const { clients } = await dialogShows(window, "the dialog");
        const other = clients.find(({ label }) => label === "Other");
        assert(other !== undefined, "no client Other", clients);
        await click(window, other.center);
        // Run as a person would paste it.
        const { text: command } = await dialogShows(window, "the bare command", ({ text }) =>
          text.startsWith("node "),
        );
        await closeDialog(window);
        bridged = new Client(
          { name: "smoke-bridge", version: "1.0.0" },
          { versionNegotiation: { mode: "auto" } },
        );
        await bridged.connect(
          new StdioClientTransport({ command: "sh", args: ["-c", `exec ${command}`] }),
        );
        output(await http.call("create_page", { name: "From HTTP", file: first }));
        failure(await http.call("get_node", { nodeIds: ["nope"], file: first }));
        const read = await bridged.callTool({ name: "get_tree", arguments: { file: second } });
        assert(read.isError !== true, "the bridge's call failed", read.content);
        const listed = await mcpShows(
          running,
          "both agents",
          ({ agents }) =>
            agents.some((row) => row.includes("smoke-http")) &&
            agents.some((row) => row.includes("smoke-bridge")),
        );
        assertEqual(listed.calls, null, "the calls, before they are asked for");
        const row = (name: string) => listed.agents.find((each) => each.includes(name)) ?? "";
        assert(row("smoke-http").includes("just now"), "no last call", listed.agents);
        assert(row("smoke-http").includes("Last in first"), "not its document", listed.agents);
        assert(row("smoke-bridge").includes("just now"), "no last call", listed.agents);
        assert(row("smoke-bridge").includes("Last in second"), "not its document", listed.agents);
        assert(listed.agents[0]?.includes("smoke-bridge") === true, "not the last first", listed);
        await press(window, "Recent calls");
        const { calls } = await mcpShows(
          running,
          "the calls, ended",
          ({ calls: shown }) => shown?.every(({ state }) => state !== "running") === true,
        );
        const [newest, failed, done] = calls ?? [];
        assert(newest?.text.includes("get_tree") === true, "not the last call first", calls);
        assertEqual([newest.state, failed?.state, done?.state], ["ok", "failed", "ok"], "states");
        assert(failed?.text.includes("unknown-node") === true, "no reason", calls);
      },
    );

    await check(
      "the connection of the client whose snippet was copied ends at its first read of that design alone",
      async () => {
        // Copied above with `second` in front, and read since by the bridge: another agent's.
        await mcpShows(
          running,
          "whose read it is, asked",
          ({ setup }) => setup?.state === "waiting" && setup.text.includes("smoke-bridge"),
        );
        assertEqual(tabs.active?.path ?? second, second, "the design under the Settings");
        const claude = await connect(server.url, "claude-code");
        try {
          output(await claude.call("list_files"));
          failure(await claude.call("get_tree", { file: join(inside, "none.opendesign") }));
          output(await claude.call("get_tree", { file: first }));
          await mcpShows(running, "a read of the other design, and no end", ({ agents }) =>
            agents.some((row) => row.includes("claude-code") && row.includes("Last in first")),
          );
          assertEqual((await readMcp(running))?.setup?.state, "waiting", "the connection");
          output(await claude.call("get_document_info", { file: second }));
          const { setup } = await mcpShows(
            running,
            "its first read of the design",
            (shown) => shown.setup?.state === "done",
          );
          for (const word of ["claude-code", "This computer", "second"]) {
            assert(setup?.text.includes(word) === true, `the end does not say ${word}`, setup);
          }
        } finally {
          await claude.close();
        }
      },
    );

    await check("an agent that opens a file was last in it", async () => {
      output(await http.call("open_file", { path: second }));
      await mcpShows(running, "the file opened", ({ agents }) =>
        agents.some((row) => row.includes("smoke-http") && row.includes("Last in second")),
      );
      await closeSettings(running);
    });

    await check("work on a design shows on its own canvas alone, and goes with it", async () => {
      const [mine, other] = [tabs.at(first)?.page, tabs.at(second)?.page].map(
        (page) => page?.view.webContents,
      );
      assert(mine !== undefined && other !== undefined, "a design is not open");
      output(await http.call("start_working_on_nodes", { nodeIds: [board], file: first }));
      tabs.activate(tabs.at(first)?.id ?? null);
      await waitFor("the mark on the board", async () =>
        (await working(mine)).some((agent) => agent.includes("smoke-http")) ? true : undefined,
      );
      tabs.activate(tabs.at(second)?.id ?? null);
      assertEqual(await working(other), [], "who works on the other design");
      output(await http.call("finish_working_on_nodes"));
      tabs.activate(tabs.at(first)?.id ?? null);
      await waitFor("no mark", async () => ((await working(mine)).length === 0 ? true : undefined));
    });

    await check(
      "what an agent did in a tab behind is there on return, with nothing to review, and undo takes it back",
      async () => {
        const behind = running.page;
        const layers = () => textOf(behind, ".od-layers");
        await says(behind, ".od-layers", "Board");
        await behind.executeJavaScript(`document.querySelector(".od-viewport").focus()`);
        const before = await behind.executeJavaScript(VIEW);
        tabs.activate(tabs.at(second)?.id ?? null);
        await waitFor("the page to be behind", async () =>
          (await behind.executeJavaScript(`document.visibilityState === "hidden"`)) === true
            ? true
            : undefined,
        );
        output(await http.call("set_node_props", { nodeIds: [board], name: "Cart", file: first }));
        tabs.activate(tabs.at(first)?.id ?? null);
        await says(behind, ".od-layers", "Cart");
        assertEqual(await behind.executeJavaScript(VIEW), before, "the view and the keys");
        const words = (await behind.executeJavaScript(`document.body.innerText`)) as string;
        assert(
          !/review changes|smoke-http|working/i.test(words),
          "what is said of the change",
          words,
        );
        const { calls } = await openMcp(running);
        assertEqual(calls, null, "the calls, before they are asked for");
        await press(window, "Recent calls");
        await mcpShows(
          running,
          "the call",
          ({ calls: shown }) => shown?.[0]?.text.includes("set_node_props") === true,
        );
        await closeSettings(running);
        menuAction("undo");
        await waitFor("the name of before", async () =>
          (await layers()).includes("Board") ? true : undefined,
        );
      },
    );

    await check(
      "Home connects an agent with no design in front, then goes on over the one opened",
      async () => {
        tabs.activate(null);
        // The client picked before stays.
        const { clients } = await openConnect(running);
        assert(
          clients.some(({ label, picked }) => label === "Other" && picked),
          "the client picked before",
          clients,
        );
        await withClipboard(() => copySnippet(window));
        await says(window, ".od-dialog .od-setup", "Open the design it should read first");
        await press(window, "Choose a design");
        await waitFor("Home, the dialog gone", async () =>
          (await readDialog(window)) === null && (await textOf(window, ".od-home")) !== ""
            ? true
            : undefined,
        );
        tabs.activate(tabs.at(second)?.id ?? null);
        const page = running.page;
        await dialogShows(
          page,
          "the wait for a read of it",
          ({ setup }) => setup?.text.includes("second") === true,
        );
        output(await http.call("get_tree", { file: second }));
        await dialogShows(page, "whose read it is, asked", ({ setup }) => asks(setup));
        await press(page, "Yes, it is smoke-http");
        await dialogShows(page, "the end", ({ setup }) => setup?.state === "done");
        await press(page, "Dismiss");
        await closeDialog(page);
      },
    );
  } finally {
    await bridged?.close();
    await http.close();
    // Left open by a check that failed, they would be over what the groups after this one do.
    await closeSettings(running);
  }
}

/**
 * Connects an agent to the server elsewhere that the window is on; `read` has it read the design in
 * front. What it read as the snippet is copied is of before, and what it reads after is for the person to say.
 */
export async function firstReadElsewhere(
  running: RunningApp,
  { project, read }: { project: string; read(): Promise<void> },
): Promise<void> {
  const window = own(running);
  await openMcp(running);
  const { text } = await openConnect(running);
  assert(text.includes("AGENTDESIGN_TOKEN"), "no variable for the token", text);
  await withClipboard(async () => {
    await read();
    await copySnippet(window);
  });
  const waiting = await dialogShows(window, "the wait", ({ setup }) => setup?.state === "waiting");
  assert(!asks(waiting.setup), "a read of before the copy is offered", waiting.setup);
  await read();
  await dialogShows(window, "whose read it is, asked", ({ setup }) => asks(setup));
  await closeDialog(window);
  await mcpShows(running, "the same in the Settings", ({ setup }) => asks(setup));
  const yes = `document.querySelector(".od-setup-reads button").getAttribute("aria-label")`;
  await press(window, (await window.executeJavaScript(yes)) as string);
  const { setup } = await mcpShows(running, "the end", (shown) => shown.setup?.state === "done");
  assert(setup?.text.includes(project) === true, "the end does not say the project", setup);
  await closeSettings(running);
}

/** With the port taken: Settings → MCP says why, and gives nothing to copy. `why`: what the app says of its port. */
export async function agentsOffChecks(running: RunningApp, why: string): Promise<void> {
  await check("with the port taken, Settings → MCP says why, and offers no address", async () => {
    const { server } = await openMcp(running);
    assert(server.includes(why), "why is not said", server);
    assert(!server.includes("Copy") && !server.includes("Connect"), "what is offered", server);
    await closeSettings(running);
  });
}
