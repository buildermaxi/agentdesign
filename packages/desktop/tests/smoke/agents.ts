// The Agents panel's checks of the smoke test (#172): an agent over HTTP and one through the stdio
// bridge, launched by the very command the panel gives, both listed with their last call.

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createDocument, serializeDocument } from "@opendesign/core";
import { clipboard, type WebContents } from "electron";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { assert, assertEqual, check, closeAll, waitFor } from "./harness.ts";
import { click, enter, key } from "./input.ts";
import { connect, copyClipboard, failure, output } from "./mcp.ts";
import { AGENTS_ITEM, AGENTS_PANEL, CONNECT_DIALOG } from "./scripts.ts";

type Point = [number, number];

type Item = {
  text: string;
  title: string;
  open: boolean;
  dot: string;
  center: [number, number];
};
type Panel = {
  server: string;
  focused: boolean;
  connect: Point | null;
  agents: string[];
  calls: { state: string; text: string }[];
  setup: { state: string; text: string } | null;
  review: { label: string; text: string; checks: number }[];
};

/** Whether an agent has a working mark in `first`. */
const marked = (panel: Panel) => panel.agents.some((row) => row.includes("Editing first"));

/** Whether the changes of `smoke-http` on the board "Reviewed" are told as `test` says. */
const reviewed = (test: (group: Panel["review"][number]) => boolean) => (panel: Panel) =>
  panel.review.some((group) => group.label === "smoke-http, Reviewed" && test(group));

/** Whether the person is asked whose read of the design it is. */
const asks = ({ setup }: Panel) => setup?.text.includes("Yes, it is") === true;

const readItem = async (running: RunningApp) =>
  (await running.window.webContents.executeJavaScript(AGENTS_ITEM)) as Item | null;

/** The panel in the page in front, or `null` while it is closed. */
const readPanel = async (contents: WebContents) =>
  (await contents.executeJavaScript(AGENTS_PANEL)) as Panel | null;

/** Waits for the panel of the page in front to pass `test`. */
async function panelShows(
  running: RunningApp,
  what: string,
  test: (panel: Panel) => boolean = () => true,
): Promise<Panel> {
  let last: Panel | null = null;
  try {
    return await waitFor(what, async () => {
      last = await readPanel(running.page);
      return last !== null && test(last) ? last : undefined;
    });
  } catch {
    assert(false, `the Agents panel never showed ${what}`, last);
  }
}

/**
 * Waits for the panel to go from `page`, the one in front if not given. Each page is told on its
 * own: one that is left may hear of it after the next has the panel.
 */
async function panelGone(running: RunningApp, page = running.page): Promise<void> {
  await waitFor("the Agents panel to close", async () =>
    (await readPanel(page)) === null ? true : undefined,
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
};

const readDialog = (running: RunningApp) =>
  running.page.executeJavaScript(CONNECT_DIALOG) as Promise<Shown | null>;

/** The dialog that connects an agent, once it is as `test` says. */
async function dialogShows(
  running: RunningApp,
  what: string,
  test: (dialog: Shown) => boolean = () => true,
): Promise<Shown> {
  return waitFor(what, async () => {
    const dialog = await readDialog(running);
    return dialog !== null && test(dialog) ? dialog : undefined;
  });
}

async function dialogGone(running: RunningApp): Promise<void> {
  await waitFor("the dialog to close", async () =>
    (await readDialog(running)) === null ? true : undefined,
  );
}

/** A real click on what opens it, in the Agents panel. */
async function openConnect(running: RunningApp): Promise<void> {
  const { connect: button } = await panelShows(running, "the panel");
  assert(button !== null, "the panel has nothing to connect with");
  await click(running.page, button);
  await dialogShows(running, "the dialog");
}

/** Shows the snippet of `form`, picked in its list. */
async function pickForm(running: RunningApp, form: string): Promise<Shown> {
  await click(running.page, (await dialogShows(running, "the dialog")).formList);
  const { forms } = await dialogShows(running, "the list", (d) => d.forms[form] !== undefined);
  await click(running.page, forms[form] as Point);
  return dialogShows(running, `the ${form} snippet`, (d) => d.form === form);
}

/** A real click on the bar's Agents item. */
async function clickItem(running: RunningApp): Promise<void> {
  const item = await readItem(running);
  assert(item !== null, "no Agents item in the bar");
  await click(running.window.webContents, item.center);
}

export async function agentsChecks(running: RunningApp, folder: string): Promise<void> {
  const { server, tabs } = running;
  assert(server.running, "the MCP server is off");
  const inside = join(folder, "agents");
  await mkdir(inside);
  const [first, second] = [join(inside, "first.opendesign"), join(inside, "second.opendesign")];
  let bridged: Client | undefined;
  const http = await connect(server.url, "smoke-http");
  try {
    await check("the bar's Agents item opens the panel, with the server's address", async () => {
      assert(await closeAll(running), "close was refused");
      for (const path of [first, second]) {
        // oxlint-disable-next-line no-await-in-loop -- in this order.
        await writeFile(path, serializeDocument(createDocument()));
        // oxlint-disable-next-line no-await-in-loop -- as above.
        assert(await tabs.open(path), "open failed");
      }
      const item = await readItem(running);
      assert(item !== null, "no Agents item in the bar");
      assertEqual([item.text, item.dot, item.open], ["Agents", "on", false], "the item");
      assert(item.title.includes(server.url), "the item does not give the address", item);
      await clickItem(running);
      const panel = await panelShows(running, "the panel");
      assert(panel.server.includes(server.url), "the panel does not give the address", panel);
      await waitFor("the panel to get the keys", async () =>
        (await readPanel(running.page))?.focused === true ? true : undefined,
      );
      assert((await readItem(running))?.open === true, "the item does not say it is open");
    });

    await check("each way to connect has the server's port, and Copy copies it", async () => {
      const { port } = new URL(server.url);
      assert(port !== "7431", "the smoke test's port is the default one");
      await openConnect(running);
      const previous = await copyClipboard();
      try {
        for (const form of ["http", "stdio"] as const) {
          // oxlint-disable-next-line no-await-in-loop -- one clipboard
          const { text, copy } = await pickForm(running, form);
          assert(text.includes(`127.0.0.1:${port}/mcp`), "a snippet with another address", text);
          // oxlint-disable-next-line no-await-in-loop -- one clipboard
          await clipboard.writeText("");
          // oxlint-disable-next-line no-await-in-loop -- one clipboard
          await click(running.page, copy);
          // oxlint-disable-next-line no-await-in-loop -- one clipboard
          await waitFor(`the ${form} snippet in the clipboard`, async () =>
            (await clipboard.readText()) === text ? true : undefined,
          );
          // oxlint-disable-next-line no-await-in-loop -- one clipboard
          await dialogShows(running, "Copied", ({ button }) => button === "Copied");
        }
      } finally {
        if (previous.length === 0) clipboard.clear();
        else await clipboard.write(previous);
      }
    });

    await check(
      "an agent over HTTP and one through the bridge are listed by name, with their last call",
      async () => {
        const { clients } = await dialogShows(running, "the dialog");
        const other = clients.find(({ label }) => label === "Other");
        assert(other !== undefined, "no client Other", clients);
        await click(running.page, other.center);
        // Run as a person would paste it.
        const { text: command } = await dialogShows(running, "the bare command", ({ text }) =>
          text.startsWith("node "),
        );
        await key(running.page, "Escape");
        await dialogGone(running);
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
        const panel = await panelShows(
          running,
          "both agents, their calls ended",
          ({ agents, calls }) =>
            agents.some((row) => row.includes("smoke-http")) &&
            agents.some((row) => row.includes("smoke-bridge")) &&
            calls.every(({ state }) => state !== "running"),
        );
        const row = (name: string) => panel.agents.find((each) => each.includes(name)) ?? "";
        assert(row("smoke-http").includes("just now"), "no last call", panel.agents);
        assert(row("smoke-http").includes("Last in first"), "not its document", panel.agents);
        assert(row("smoke-bridge").includes("just now"), "no last call", panel.agents);
        assert(row("smoke-bridge").includes("Last in second"), "not its document", panel.agents);
        assert(panel.agents[0]?.includes("smoke-bridge") === true, "not the last first", panel);
        const [newest, failed, done] = panel.calls;
        assert(newest?.text.includes("get_tree") === true, "not the last call first", panel.calls);
        assertEqual([newest.state, failed?.state, done?.state], ["ok", "failed", "ok"], "states");
        assert(failed?.text.includes("unknown-node") === true, "no reason", panel.calls);
      },
    );

    await check(
      "the connection of the client whose snippet was copied ends at its first read of that design alone",
      async () => {
        // Copied above with `second` in front, and read since by the bridge: another agent's.
        await panelShows(
          running,
          "whose read it is, asked",
          ({ setup }) => setup?.state === "waiting" && setup.text.includes("smoke-bridge"),
        );
        const camera = `((camera) => [camera.width, camera.x, camera.y].join())(
          document.querySelector(".od-camera").getBoundingClientRect())`;
        const before = await running.page.executeJavaScript(camera);
        assertEqual(tabs.active?.path, second, "the design shown");
        const claude = await connect(server.url, "claude-code");
        try {
          output(await claude.call("list_files"));
          failure(await claude.call("get_tree", { file: join(inside, "none.opendesign") }));
          output(await claude.call("get_tree", { file: first }));
          await panelShows(running, "a read of the other design, and no end", ({ agents }) =>
            agents.some((row) => row.includes("claude-code") && row.includes("Last in first")),
          );
          assertEqual((await readPanel(running.page))?.setup?.state, "waiting", "the connection");
          output(await claude.call("get_document_info", { file: second }));
          const { setup } = await panelShows(
            running,
            "its first read of the design",
            (panel) => panel.setup?.state === "done",
          );
          for (const word of ["claude-code", "This computer", "second"]) {
            assert(setup?.text.includes(word) === true, `the end does not say ${word}`, setup);
          }
          const after = await running.page.executeJavaScript(camera);
          assertEqual(after, before, "what the canvas shows");
        } finally {
          await claude.close();
        }
      },
    );

    await check("an agent that opens a file was last in it", async () => {
      output(await http.call("open_file", { path: second }));
      await panelShows(running, "the file opened", ({ agents }) =>
        agents.some((row) => row.includes("smoke-http") && row.includes("Last in second")),
      );
    });

    await check("a working mark shows on its agent, and goes with it", async () => {
      const { pageId } = output<{ pageId: string }>(
        await http.call("create_page", { name: "Marked", file: first }),
      );
      const { nodeId } = output<{ nodeId: string }>(
        await http.call("create_artboard", {
          pageId,
          name: "Board",
          width: 100,
          height: 100,
          file: first,
        }),
      );
      output(await http.call("start_working_on_nodes", { nodeIds: [nodeId], file: first }));
      await panelShows(running, "the mark", marked);
      output(await http.call("finish_working_on_nodes"));
      await panelShows(running, "no mark", (p) => !marked(p));
    });

    await check(
      "what an agent changed shows by board with its check; Show change goes there and back by keyboard",
      async () => {
        const id = tabs.at(first)?.id ?? null;
        tabs.activate(id);
        const page = running.page;
        const { pageId } = output<{ pageId: string }>(
          await http.call("create_page", { name: "Far", file: first }),
        );
        const size = { width: 100, height: 100, file: first };
        const { nodeId } = output<{ nodeId: string }>(
          await http.call("create_artboard", { pageId, name: "Reviewed", ...size }),
        );
        await panelShows(
          running,
          "the change, saved and not checked",
          reviewed(({ text }) => text.includes("Saved") && text.includes("Not checked")),
        );
        output(await http.call("screenshot", { nodeId, file: first }));
        await panelShows(
          running,
          "its check",
          reviewed(({ checks }) => checks === 1),
        );
        // What is said aloud alone is in the panel's own scroll: outside, the page would scroll.
        const scrolls = `document.documentElement.scrollHeight > innerHeight`;
        assertEqual(await page.executeJavaScript(scrolls), false, "the page scrolls");
        /** The page shown, and the button's words once it has the keys. */
        const view = async () =>
          (await page.executeJavaScript(`(() => {
            const shown = document.querySelector('.od-canvas [data-od-id="${nodeId}"]') !== null;
            return [shown, document.activeElement?.textContent ?? ""];
          })()`)) as [boolean, string];
        assertEqual(
          (await view())[0],
          false,
          "the board's page is in front before it is asked for",
        );
        await page.executeJavaScript(`[...document.querySelectorAll(".od-review-group")]
          .find((group) => group.getAttribute("aria-label") === "smoke-http, Reviewed")
          .querySelector(".od-review-actions button").focus()`);
        for (const [asked, shown, next] of [
          ["the change", true, "Back to my view"],
          ["the view before", false, "Show change"],
        ] as const) {
          // oxlint-disable-next-line no-await-in-loop -- one after the other
          await enter(page);
          // oxlint-disable-next-line no-await-in-loop -- as above
          await waitFor(`${asked} to show, the keys kept`, async () => {
            const [on, words] = await view();
            return on === shown && words === next ? true : undefined;
          });
        }
        // A change there ends the check.
        output(await http.call("set_styles", { nodeIds: [nodeId], style: "color: red" }));
        await panelShows(
          running,
          "no check since the last change",
          reviewed(({ checks }) => checks === 0),
        );
        // What was done while the panel was closed is there to be read, not said as if it came now.
        await clickItem(running);
        await panelGone(running);
        output(await http.call("create_artboard", { pageId, name: "Meanwhile", ...size }));
        // A save that ends once the panel is open is news, and is said (#91).
        const flushed = await tabs.at(first)?.controller.flush();
        assert(flushed?.ok === true, "the save failed", flushed);
        await clickItem(running);
        await panelShows(running, "what was done meanwhile", ({ review }) =>
          review.some(({ label }) => label === "smoke-http, Meanwhile"),
        );
        const said = `document.querySelector('.od-review > [role="status"]').textContent`;
        assertEqual(await page.executeJavaScript(said), "", "what is said as the panel opens");
      },
    );

    await check(
      "what an agent did in a tab behind is said once it is back, and gone through in the panel",
      async () => {
        await clickItem(running);
        await panelGone(running);
        // What the checks before did behind this tab is a summary of its own, which this one would go on from.
        tabs.activate(tabs.at(first)?.id ?? null);
        const behind = running.page;
        const dismiss = () =>
          behind.executeJavaScript(
            `document.querySelector('.od-away button[aria-label="Dismiss"]')?.click()`,
          );
        const becomes = (what: string, script: string) =>
          waitFor(what, async () => ((await behind.executeJavaScript(script)) ? true : undefined));
        await becomes(
          "the summary of the checks before",
          `document.querySelector(".od-away") !== null`,
        );
        await dismiss();
        await becomes("it to go", `document.querySelector(".od-away") === null`);
        tabs.activate(tabs.at(second)?.id ?? null);
        // A page hears that it is behind a moment after: until then, it shows what comes.
        await becomes("the page to be behind", `document.visibilityState === "hidden"`);
        const { pageId } = output<{ pageId: string }>(
          await http.call("create_page", { name: "Behind", file: first }),
        );
        const { nodeId } = output<{ nodeId: string }>(
          await http.call("create_artboard", {
            pageId,
            name: "Behind",
            width: 100,
            height: 100,
            file: first,
          }),
        );
        tabs.activate(tabs.at(first)?.id ?? null);
        const page = running.page;
        const read = (selector: string) =>
          page.executeJavaScript(
            `document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`,
          ) as Promise<string | null>;
        const says = (selector: string, words: string) =>
          waitFor(`"${words}" in ${selector}`, async () =>
            (await read(selector))?.includes(words) === true ? true : undefined,
          );
        const isShown = `document.querySelector('.od-canvas [data-od-id="${nodeId}"]') !== null`;
        const press = (words: string) =>
          page.executeJavaScript(`[...document.querySelectorAll(".od-away button")]
            .find((button) => button.textContent === ${JSON.stringify(words)}).click()`);
        await says(".od-away-card", "smoke-http changed 1 board");
        assertEqual(
          await page.executeJavaScript(isShown),
          false,
          "the board, before it is asked for",
        );
        assertEqual(await readPanel(page), null, "the panel, before it is asked for");
        await press("Review changes");
        await panelShows(running, "the panel, opened for the review");
        await says(".od-away-section", "1 of 2");
        await waitFor("the board, and the keys on the next one", async () =>
          (await page.executeJavaScript(
            `${isShown} && document.activeElement?.textContent === "Next"`,
          ))
            ? true
            : undefined,
        );
        assertEqual(await read(".od-away-card"), null, "the card, once in the panel");
        await press("Next");
        await says(".od-away-section", "Pages, tokens and notes");
        await press("Back to my view");
        await waitFor("the page they were on", async () =>
          (await page.executeJavaScript(isShown)) ? undefined : true,
        );
        await dismiss();
        await waitFor("the summary to go", async () =>
          (await read(".od-away")) === null ? true : undefined,
        );
      },
    );

    await check("one panel follows the tab shown, Home too; Escape closes it", async () => {
      const left = running.page;
      tabs.activate(null);
      await panelShows(running, "the panel on Home");
      await panelGone(running, left);
      // The client picked stays.
      await openConnect(running);
      await dialogShows(running, "the client picked before", ({ clients }) =>
        clients.some(({ label, picked }) => label === "Other" && picked),
      );
      await key(running.page, "Escape");
      await dialogGone(running);
      // Closed there with the keys in it: Home has them again.
      await clickItem(running);
      await panelGone(running);
      await clickItem(running);
      await panelShows(running, "the keys on Home", (p) => p.focused);
      await key(running.page, "Escape");
      await panelGone(running);
      assertEqual(
        await running.page.executeJavaScript(`document.activeElement.className`),
        "od-home",
        "the keys after the panel",
      );
      await clickItem(running);
      await panelShows(running, "the panel again");
      tabs.activate(tabs.at(first)?.id ?? null);
      await panelShows(running, "the panel on the first tab");
      await panelGone(running, running.window.webContents);
      // Closed and opened again: it gets the keys.
      await clickItem(running);
      await panelGone(running);
      assert((await readItem(running))?.open === false, "the item says it is open");
      await clickItem(running);
      await panelShows(running, "the keys", (p) => p.focused);
      await key(running.page, "Escape");
      await panelGone(running);
    });
  } finally {
    await bridged?.close();
    await http.close();
    // Left open by a check that failed, it would be over every page of the groups after this one.
    if ((await readItem(running))?.open === true) {
      await check("the Agents panel a failed check left open closes", async () => {
        await clickItem(running);
        await panelGone(running);
      });
    }
  }
}

/** With the port taken: the bar says so, the panel says why and gives nothing to copy. */
/** `why`: what the app says of its port. */
/**
 * Connects an agent to the server elsewhere that the window is on; `read` has it read the design in
 * front. What it read as the snippet is copied is of before, and what it reads after is for the person to say.
 */
export async function firstReadElsewhere(
  running: RunningApp,
  { project, read }: { project: string; read(): Promise<void> },
): Promise<void> {
  await clickItem(running);
  await openConnect(running);
  const previous = await copyClipboard();
  try {
    const { copy, text } = await dialogShows(running, "the snippet");
    assert(text.includes("AGENTDESIGN_TOKEN"), "no variable for the token", text);
    await read();
    await click(running.page, copy);
    await dialogShows(running, "Copied", ({ button }) => button === "Copied");
  } finally {
    if (previous.length === 0) clipboard.clear();
    else await clipboard.write(previous);
  }
  await key(running.page, "Escape");
  await dialogGone(running);
  const waiting = await panelShows(running, "the wait", ({ setup }) => setup?.state === "waiting");
  assert(!asks(waiting), "a read of before the copy is offered", waiting.setup);
  await read();
  await panelShows(running, "whose read it is, asked", asks);
  const button = `(({ x, y, width, height }) => [x + width / 2, y + height / 2])(
    document.querySelector(".od-setup-reads button").getBoundingClientRect())`;
  await click(running.page, (await running.page.executeJavaScript(button)) as Point);
  const { setup } = await panelShows(running, "the end", (panel) => panel.setup?.state === "done");
  assert(setup?.text.includes(project) === true, "the end does not say the project", setup);
  await clickItem(running);
  await panelGone(running);
}

export async function agentsOffChecks(running: RunningApp, why: string): Promise<void> {
  await check("with the port taken, the bar says so and the Agents panel explains it", async () => {
    const item = await waitFor(
      "the Agents item",
      async () => (await readItem(running)) ?? undefined,
    );
    assertEqual([item.dot, item.text.includes("port taken")], ["off", true], "the item");
    await clickItem(running);
    const panel = await panelShows(running, "the panel");
    assert(panel.server.includes(why), "the panel does not say why", panel);
    assertEqual(panel.connect, null, "a way to connect with no server");
    await clickItem(running);
    await panelGone(running);
  });
}
