// The window that goes from a project of a server elsewhere to this machine and back, run at the end of
// the second run of `remote.ts`, then a third one that starts with no command line, where it was left.

import { connectAgent } from "@opendesign/mcp/testing";
import { app, type WebContents } from "electron";
import { chmod, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { assert, assertEqual, check, menuAction, openedDocument, waitFor } from "./harness.ts";
import { output } from "./mcp.ts";
import { STATUS } from "./scripts.ts";

/** The server, as these checks need it. */
export type Shop = {
  origin: string;
  project: string;
  /** A design there. */
  path: string;
  /** Renames the page of the design shown, with the keys. */
  rename(page: WebContents, name: string): Promise<void>;
  /** Waits until the design on the server has a page of this name. */
  saved(name: string): Promise<unknown>;
  /** What the proxy in front of it wants. */
  pass: { id: string; secret: string } | null;
  /** The link of an invitation of Ann, whose code works once. */
  invite(): string;
  /** Takes back what the app was given with one. */
  endAccess(): void;
};

const hostOf = ({ origin }: Shop) => new URL(origin).host;

/** Presses what is named `label` in the window's own page, or its dialog, once it may be. */
const press = (page: WebContents, label: string) =>
  waitFor(`“${label}”`, async () =>
    (await page.executeJavaScript(`(() => {
      const root = document.querySelector(".od-dialog") ?? document;
      const found = [...root.querySelectorAll("button, .od-option")].find(
        (one) =>
          (one.getAttribute("aria-label") ?? one.textContent) === ${JSON.stringify(label)} &&
          one.checkVisibility() && !one.disabled,
      );
      found?.click();
      return found !== undefined;
    })()`)) === true
      ? true
      : undefined,
  );

const textOf = (page: WebContents, selector: string) =>
  page.executeJavaScript(
    `(() => {
      const found = document.querySelector(${JSON.stringify(selector)});
      return found !== null && found.checkVisibility() ? found.textContent : "";
    })()`,
  ) as Promise<string>;

const says = (page: WebContents, selector: string, text: string) =>
  waitFor(`“${text}” in ${selector}`, async () => {
    const said = await textOf(page, selector);
    return said.includes(text) ? said : undefined;
  });

const kept = async (name: string): Promise<string> =>
  readFile(join(app.getPath("userData"), name), "utf8").catch(() => "");
const lastPlace = async () => (JSON.parse(await kept("places.json")) as { last: unknown }).last;

/** Shows the servers of the Settings. */
async function openServers(page: WebContents): Promise<void> {
  if ((await textOf(page, ".od-settings")) === "") menuAction("settings");
  await says(page, ".od-settings", "Settings");
  await press(page, "Servers");
}

const onIt = (running: RunningApp, remote: boolean) =>
  waitFor(remote ? "the server elsewhere" : "a server of this machine", async () =>
    running.link.remote === remote && running.link.now !== null ? true : undefined,
  );

/** Leaves the window on the project, everything kept for the next start. */
export async function switchPlaces(running: RunningApp, shop: Shop, own: string): Promise<void> {
  const page = running.window.webContents;
  const { path } = shop;
  const designs = join(own, "projects");

  await check("the window goes to this machine, what was typed saved where it was", async () => {
    await shop.rename(running.page, "Before leaving");
    // At once: the server may not have it yet.
    menuAction("home");
    await press(page, `Place: ${hostOf(shop)}`);
    await press(page, `This ${process.platform === "darwin" ? "Mac" : "computer"}`);
    await onIt(running, false);
    await shop.saved("Before leaving");
    assertEqual(running.tabs.list().length, 0, "the tabs open");
    const home = await says(page, ".od-home", "Projects");
    assert(!home.includes("Ann"), "whose Home it is", home);
    assertEqual(await lastPlace(), null, "where the app starts next");
  });

  let local = "";
  await check("there, it has its own files, and agents reach it", async () => {
    const agents = running.link.now?.agents;
    assert(agents?.on === true, "the MCP server is off", agents);
    const agent = await connectAgent(agents.url, "claude", {});
    const made = output<{ path: string }>(await agent.call("create_file", { name: "here" }));
    await agent.close();
    local = made.path;
    assertEqual((await readdir(designs)).includes("here.opendesign"), true, "the design here");
    assertEqual(await running.openPath(path), false, "a design of the server left");
  });

  await check("a design that cannot be written keeps the window there, and is named", async () => {
    assert(await running.openPath(local), "open was refused");
    await openedDocument(running);
    await chmod(designs, 0o555);
    try {
      await shop.rename(running.page, "Not on the disk");
      await openServers(page);
      await says(page, ".od-settings-content", "Connected · Signed in as Ann");
      await press(page, `Open Shop, on ${hostOf(shop)}`);
      const asked = await says(page, ".od-dialog", "Open Shop here?");
      assert(asked.includes("here closes in this window"), "what closes", asked);
      assert(asked.includes("Agents connected to"), "what stops", asked);
      await press(page, "Open Shop");
      await waitFor("why, on the design", async () => {
        const said = (await running.page.executeJavaScript(STATUS)) as string | null;
        return said?.includes("Could not save here.opendesign") === true ? said : undefined;
      });
    } finally {
      await chmod(designs, 0o755);
    }
    assertEqual([running.link.remote, running.tabs.list().length], [false, 1], "where it is");
  });

  await check("back on the project, this machine's server ends", async () => {
    const agents = running.link.now?.agents;
    assert(agents?.on === true, "the MCP server is off", agents);
    await openServers(page);
    await press(page, `Open Shop, on ${hostOf(shop)}`);
    await press(page, "Open Shop");
    await onIt(running, true);
    await says(page, ".od-home", "Signed in as Ann");
    // The disk took it this time: asking again discards only what still cannot be saved.
    assert((await readFile(local, "utf8")).includes("Not on the disk"), "what was typed is lost");
    assertEqual(
      await fetch(agents.url, { signal: AbortSignal.timeout(5000) }).then(
        () => "answers",
        () => "gone",
      ),
      "gone",
      "the server of this machine",
    );
    assertEqual(
      await lastPlace(),
      { origin: shop.origin, project: shop.project },
      "the last place",
    );
    assert(await running.openPath(path), "the design did not open");
  });

  if (shop.pass !== null) await giveAccess(page, shop, shop.pass);
}

/** Types in the fields of the dialog shown, by their names. */
async function fill(page: WebContents, values: Record<string, string>): Promise<void> {
  const missing = await page.executeJavaScript(`(() => {
    const labels = [...document.querySelectorAll(".od-dialog label")];
    return Object.entries(${JSON.stringify(values)}).flatMap(([name, value]) => {
      const field = labels.find((one) => one.textContent === name)?.querySelector("input");
      if (!field) return [name];
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return [];
    });
  })()`);
  assertEqual(missing, [], "the fields of the dialog");
}

const dialogGone = (page: WebContents) =>
  waitFor("the dialog to go", async () =>
    (await textOf(page, ".od-dialog")) === "" ? true : undefined,
  );

/** No file of the app, nor its page, has a code of these links, or the secret of the proxy. */
async function nothingTold(page: WebContents, shop: Shop, links: readonly string[]): Promise<void> {
  const codes = links.map((link) => link.slice(link.indexOf("#code=") + "#code=".length));
  const secrets = [...codes, ...codes.map((code) => code.replaceAll("-", ""))];
  if (shop.pass !== null) secrets.push(shop.pass.secret);
  const html = (await page.executeJavaScript("document.documentElement.outerHTML")) as string;
  const folder = app.getPath("userData");
  const files = await readdir(folder, { recursive: true, withFileTypes: true });
  const texts = await Promise.all(
    files
      .filter((file) => file.isFile())
      .map((file) => readFile(join(file.parentPath, file.name), "latin1").catch(() => "")),
  );
  assert(texts.length > 0, "no file of the app was read");
  for (const secret of secrets) {
    assert(!html.includes(secret), "a secret is still in the page");
    assert(!texts.some((text) => text.includes(secret)), "a secret is on the disk");
  }
}

/** A server is added with the link its owner gave, on an app that knows none. */
async function addServer(running: RunningApp, shop: Shop): Promise<void> {
  const page = running.window.webContents;
  const link = shop.invite();
  const { pass } = shop;

  await check("a server is added with its link, which says who it is for first", async () => {
    await openServers(page);
    await press(page, "Add server");
    await fill(page, { Address: link });
    if (pass !== null) {
      await says(page, ".od-dialog", "Cloudflare Access is in front of this server");
      await fill(page, { "Client ID": pass.id, "Client secret": "not-the-secret" });
      await press(page, "Add server");
      await says(page, ".od-dialog", "did not let this app in with them");
      assertEqual(
        [await kept("servers.json"), await kept("server-headers.json")],
        ["", ""],
        "what is kept of a refused one",
      );
      await fill(page, { "Client ID": pass.id, "Client secret": pass.secret });
      await page.executeJavaScript(
        `document.activeElement.dispatchEvent(new Event("change", { bubbles: true }))`,
      );
    }
    await says(page, ".od-dialog", "as Ann, to edit Shop.");
    await press(page, "Add server");
    await dialogGone(page);
    await says(page, ".od-settings-content", "Connected · Signed in as Ann");
    await nothingTold(page, shop, [link]);
  });

  await check("a code used already adds nothing, and the address stays", async () => {
    await press(page, "Add server");
    await fill(page, { Address: link });
    await says(page, '.od-dialog [data-part="code"]', "used");
    const address = await page.executeJavaScript(
      `document.querySelector(".od-dialog input").value`,
    );
    assertEqual(address, link.slice(0, link.indexOf("#")), "the address");
    await press(page, "Cancel");
    await dialogGone(page);
  });

  await check("the project of a server added opens and is edited", async () => {
    await press(page, `Open Shop, on ${hostOf(shop)}`);
    // Asked first only when something of this machine ends.
    await press(page, "Open Shop");
    await onIt(running, true);
    await says(page, ".od-home", "Signed in as Ann");
    assert(await running.openPath(shop.path), "the design did not open");
    await shop.rename(running.page, "On a server added");
    await shop.saved("On a server added");
  });
}

/** The fourth run: the server was added in Settings, and never named on a command line. */
export async function startOnAdded(running: RunningApp, shop: Shop): Promise<void> {
  const page = running.window.webContents;

  await check("the app starts on the project of the server that was added", async () => {
    await onIt(running, true);
    await says(page, ".od-home", "Signed in as Ann");
    assert(await running.openPath(shop.path), "the design did not open");
    await shop.rename(running.page, "Added, and back");
    await shop.saved("Added, and back");
  });

  await check("an access that ended is had again with a new code, from Settings", async () => {
    menuAction("home");
    await press(page, `Place: ${hostOf(shop)}`);
    await press(page, `This ${process.platform === "darwin" ? "Mac" : "computer"}`);
    await onIt(running, false);
    shop.endAccess();
    await openServers(page);
    await says(page, ".od-settings-content", "Your access ended.");
    await press(page, `Sign in to ${hostOf(shop)}`);
    const link = shop.invite();
    await fill(page, { Code: link });
    await says(page, ".od-dialog", "as Ann, to edit Shop.");
    await press(page, "Sign in");
    await dialogGone(page);
    await says(page, ".od-settings-content", "Connected · Signed in as Ann");
    await press(page, `Open Shop, on ${hostOf(shop)}`);
    await press(page, "Open Shop");
    await onIt(running, true);
    assert(await running.openPath(shop.path), "the design did not open");
    await shop.rename(running.page, "With a new code");
    await shop.saved("With a new code");
    await nothingTold(page, shop, [link]);
  });
}

/** What `--join-headers` lent for one start is given for good. */
async function giveAccess(
  page: WebContents,
  shop: Shop,
  pass: { id: string; secret: string },
): Promise<void> {
  await check("the service token is tried, and kept only once it passes", async () => {
    await openServers(page);
    const save = async (id: string, secret: string) => {
      await fill(page, { "Client ID": id, "Client secret": secret });
      await press(page, "Save");
    };
    await press(page, `Actions on ${hostOf(shop)}`);
    await press(page, "Cloudflare Access…");
    await says(page, ".od-dialog", "service token");
    await save("an-id", "not-the-secret");
    await says(page, ".od-dialog", "did not let this app in with them");
    assertEqual(await kept("server-headers.json"), "", "what is kept of a refused one");
    await save(pass.id, pass.secret);
    await dialogGone(page);
    const file = await kept("server-headers.json");
    assert(file.includes(shop.origin) && !file.includes(pass.secret), "what is kept", file);
    const html = (await page.executeJavaScript("document.documentElement.outerHTML")) as string;
    assert(!html.includes(pass.secret), "the secret is still in the page");
  });
}

/** The third run: no address was given. */
export async function startOnLast(running: RunningApp, shop: Shop, own: string): Promise<void> {
  const page = running.window.webContents;

  await check("the app starts on the project it was left on, signed in", async () => {
    await onIt(running, true);
    const home = await says(page, ".od-home", "Signed in as Ann");
    assert(home.includes("Shop"), "whose Home it is", home);
    assert(await running.openPath(shop.path), "the design did not open");
    await shop.rename(running.page, "Back again");
    await shop.saved("Back again");
  });

  await check("removing the server takes the window back, and leaves nothing of it", async () => {
    await mkdir(own, { recursive: true });
    await openServers(page);
    await press(page, `Actions on ${hostOf(shop)}`);
    await press(page, "Remove server…");
    await says(page, ".od-dialog", `Remove ${hostOf(shop)}?`);
    await press(page, "Remove server");
    await onIt(running, false);
    await says(page, ".od-settings-content", "No server yet");
    assertEqual(
      [await kept("servers.json"), await kept("server-headers.json")],
      ["", ""],
      "secrets",
    );
    assertEqual(JSON.parse(await kept("places.json")), { servers: [], last: null }, "places");
    menuAction("settings");
    const home = await says(page, ".od-home", "here");
    assert(!home.includes("Ann"), "whose Home it is", home);
  });

  await addServer(running, shop);
}
