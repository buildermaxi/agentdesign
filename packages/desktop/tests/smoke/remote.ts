// The app on a project of a server of another machine (#270): the built `serve.mjs --remote` at the
// address of a proxy of `scripts/smoke.ts`, reached by the window and by a page of it in Chromium, one
// person at both. Two runs of Electron, as a person who leaves and returns: in the first both views
// close and an agent goes on; the second starts before the server does and finds what the agent left.

import { commentsInOrder, openDocument } from "@opendesign/core";
import { connectAgent, workingIn } from "@opendesign/mcp/testing";
import { app, Menu, powerMonitor, BrowserWindow, type WebContents } from "electron";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppOptions } from "../../src/app.ts";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  check,
  drawn,
  menuAction,
  type Snapshot,
  typed,
  waitFor,
} from "./harness.ts";
import { firstReadElsewhere } from "./agents.ts";
import { click, enter, key } from "./input.ts";
import { output } from "./mcp.ts";
import { placesTogether, type Shop, startOnAdded, startOnLast } from "./places.ts";
import { NEXT_FRAMES, NODE_RECTS, SCENE_IMAGES, SNAPSHOT, STATUS } from "./scripts.ts";

/** What the first run leaves for the second. */
type Left = { project: string; path: string; personalId: string };
export type RemotePlace = {
  distDir: string;
  folder: string;
  port: number;
  /** What it is reached at: a proxy's address, or its own. */
  origin: string;
};

const hostOf = ({ origin }: RemotePlace) => new URL(origin).host;
const shopOf = (folder: string) => join(folder, "shop");
const leftIn = (folder: string) => join(folder, "left.json");

/** Hides nothing: the system's keeper of secrets needs a session this test may not have. */
export const TEST_VAULT: NonNullable<AppOptions["vault"]> = {
  safe: true,
  encryptString: (text) => Buffer.from([...text].toReversed().join("")),
  decryptString: (bytes) => [...bytes.toString()].toReversed().join(""),
};

const serviceTokensIn = (folder: string) => join(folder, "app", "server-headers.json");
/** Writes what the app of 0.2.0 kept of a service token of Cloudflare Access for this server. */
export function keepServiceToken({ folder, origin }: RemotePlace): void {
  const headers = "cf-access-client-id: an-id.access\ncf-access-client-secret: a-secret";
  const kept = { [origin]: TEST_VAULT.encryptString(headers).toString("base64") };
  writeFileSync(serviceTokensIn(folder), JSON.stringify(kept), { mode: 0o600 });
}

/** `agentdesign access`, in a process of its own: what it says. */
export function access(
  { distDir, folder }: Pick<RemotePlace, "distDir" | "folder">,
  ...args: string[]
): string {
  const asked = [join(distDir, "access.mjs"), join(folder, "data"), ...args];
  const { stdout, stderr, status } = spawnSync("node", asked, { encoding: "utf8" });
  assertEqual(status, 0, `agentdesign access ${args[0]}: ${stderr}`);
  return stdout;
}
/** A token of `name`, and what it is known by. */
export function tokenOf(
  place: Pick<RemotePlace, "distDir" | "folder">,
  name: string,
): { token: string; id: string } {
  const [token = "", said = ""] = access(place, "token", name).split("\n");
  const id = /The token ([0-9a-f]{16})/.exec(said)?.[1];
  assert(id !== undefined, "no token was given", said);
  return { token, id };
}

/** The link of an invitation of Ann to the project: its code works once. */
function invite(place: RemotePlace): string {
  const said = access(place, "invite", "Ann", "Shop", "--url", place.origin);
  const link = said.split(/\s+/).find((word) => word.includes("#code="));
  assert(link !== undefined, "no link was given", said);
  return link;
}

export async function startRemote({
  distDir,
  folder,
  port,
  origin,
}: Pick<RemotePlace, "distDir" | "folder" | "port" | "origin">) {
  const asked = ["--remote", join(folder, "data"), "--url", origin];
  const child = spawn("node", [join(distDir, "serve.mjs"), ...asked, "--port", String(port)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  // A run that fails midway leaves none behind.
  process.once("exit", () => child.kill());
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  let line = "";
  for await (const chunk of child.stdout) {
    line += String(chunk);
    if (line.includes("\n")) break;
  }
  assert(line.startsWith("Serving"), "the remote server did not start", line);
  return {
    /** What it said once it was up: its address. */
    line,
    async stop() {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

/** The project, by its ID, and who may reach it. Synchronous: the app starts before it is ready. */
export function prepareRemote(place: RemotePlace): string {
  const { folder } = place;
  mkdirSync(shopOf(folder), { recursive: true });
  const said = access(place, "project", "add", "Shop", shopOf(folder));
  const project = /\(([0-9a-f]{16})\)/.exec(said)?.[1];
  assert(project !== undefined, "no project was added", said);
  access(place, "agent", "add", "claude");
  access(place, "person", "add", "Ann");
  access(place, "grant", "claude", "Shop", "write");
  access(place, "grant", "Ann", "Shop", "write");
  return project;
}

const agentOf = async (place: RemotePlace, project: string, name = "claude") =>
  workingIn(
    await connectAgent(`${place.origin}/mcp`, name, {
      authorization: `Bearer ${tokenOf(place, name).token}`,
    }),
    project,
  );

/** A page of Chromium on the server, with a cookie jar that outlives the window. */
async function openPage(running: RunningApp) {
  const [width, height] = running.window.getContentSize() as [number, number];
  const other = new BrowserWindow({
    show: false,
    width,
    height,
    webPreferences: { offscreen: true, sandbox: true, partition: "persist:remote-page" },
  });
  const problems: string[] = [];
  other.webContents.on("console-message", ({ level, message }) => {
    if (level === "error" || level === "warning") problems.push(message);
  });
  return { page: other.webContents, problems, close: () => other.destroy() };
}

const gateOf = (page: WebContents) =>
  page.executeJavaScript(`document.querySelector(".od-gate")?.textContent ?? null`) as Promise<
    string | null
  >;

/** Types `secret`, a token or a code, where `page` asks for one, on `place`. */
async function signIn(page: WebContents, place: string, secret: string): Promise<void> {
  const asked = await waitFor("the sign-in", async () => (await gateOf(page)) ?? undefined);
  assert(/Sign in (again )?to /.test(asked) && asked.includes(place), "what is asked", asked);
  await waitFor("its field", async () =>
    (await page.executeJavaScript(
      `document.activeElement?.classList.contains("od-gate-field")`,
    )) === true
      ? true
      : undefined,
  );
  await page.insertText(secret);
  await page.executeJavaScript(NEXT_FRAMES);
  await enter(page);
  await waitFor("the sign-in to go", async () =>
    (await gateOf(page)) === null ? true : undefined,
  );
}

/** The scene, each image by its reference: its address is the view's. */
async function sceneOf(page: WebContents): Promise<Snapshot> {
  const shot = JSON.stringify(await page.executeJavaScript(SNAPSHOT));
  return JSON.parse(
    shot.replaceAll(
      /(?:\/projects\/[0-9a-f]+)?\/sync\/documents\/[^"\\]+\/images\/([0-9a-f]{64})\?view=[\w-]+/g,
      "asset://$1",
    ),
  ) as Snapshot;
}
const showing = (page: WebContents, text: string) =>
  waitFor(`“${text}” on the canvas`, async () =>
    (await sceneOf(page)).nodes.some((node) => node.text === text) ? true : undefined,
  );

const nameShown = (page: WebContents, name: string) =>
  waitFor(`the page “${name}”`, async () =>
    (await sceneOf(page)).pages.some((one) => one.name === name) ? true : undefined,
  );

const pinsOf = (page: WebContents) =>
  page.executeJavaScript(
    `[...document.querySelectorAll("[data-od-comment]")].map((pin) => pin.dataset.odComment)`,
  ) as Promise<string[]>;

/** Presses the button that says `label`, once it may be. */
async function press(page: WebContents, label: string): Promise<void> {
  await waitFor(`“${label}”`, async () =>
    (await page.executeJavaScript(`(() => {
      const found = [...document.querySelectorAll("button")].find(
        (button) =>
          button.textContent === ${JSON.stringify(label)} && button.checkVisibility() && !button.disabled,
      );
      found?.click();
      return found !== undefined;
    })()`)) === true
      ? true
      : undefined,
  );
}

/** Takes the design over, and waits for the server's answer: until then, `page` refuses to write. */
async function editHere(page: WebContents): Promise<void> {
  await press(page, "Edit here");
  await waitFor("the design to be edited here", async () =>
    (await page.executeJavaScript(
      `![...document.querySelectorAll("button")].some((one) => one.textContent === "Edit here")`,
    )) === true
      ? true
      : undefined,
  );
}

async function renamePage(page: WebContents, name: string): Promise<void> {
  await waitFor("the page name field", async () =>
    (await page.executeJavaScript(`(() => {
      const field = document.querySelector('[aria-label="Page name"]');
      field?.focus();
      field?.select();
      return field !== null && document.activeElement === field && field.value !== "";
    })()`)) === true
      ? true
      : undefined,
  );
  await typed(page, name);
  await key(page, "Return");
}

/**
 * No design of this machine, and no image: what the window would have made, had something gone astray. Its
 * server is there, on a library that stays empty.
 */
async function nothingHere(own: string): Promise<void> {
  const made = existsSync(own) ? await readdir(own, { recursive: true }) : [];
  assertEqual(
    made.filter((name) =>
      /\.opendesign$|projects\.json$|^assets\/(?!(index|usage)\.json$)/.test(name),
    ),
    [],
    "what was written on this machine",
  );
}

async function designOf(folder: string) {
  return designAt(join(shopOf(folder), "card.opendesign"));
}
async function designAt(file: string) {
  const opened = openDocument(await readFile(file, "utf8"));
  assert(opened.ok, "the design on the server does not open", opened);
  return opened.document;
}

/** Waits until the design on the server has a page called `name`. */
const savedPage = (folder: string, name: string) =>
  waitFor(`the page “${name}” on the server`, async () =>
    Object.values((await designOf(folder)).pages).some((page) => page.name === name)
      ? true
      : undefined,
  );

export async function leaveRemote(
  running: RunningApp,
  place: RemotePlace,
  project: string,
  own: string,
): Promise<void> {
  const { folder } = place;
  const server = await startRemote(place);
  const agent = await agentOf(place, project);
  const call = async (tool: string, given: Record<string, unknown>) =>
    output<Record<string, string>>(await agent.call(tool, given));
  const { token, id: personalId } = tokenOf(place, "Ann");
  let path = "";
  let board = "";
  const web = await openPage(running);
  const { page } = web;

  await check("the window asks who signs in, and has the project of the server alone", async () => {
    const made = await call("create_file", { name: "card" });
    path = made.path ?? "";
    const size = { width: 400, height: 300 };
    board =
      (await call("create_artboard", { pageId: made.pageId, name: "Board", ...size })).nodeId ?? "";
    await call("insert_html", {
      parent: board,
      html: `<p style="margin: 0; font: 20px monospace">From an agent</p>`,
    });
    const contents = running.window.webContents;
    await signIn(contents, hostOf(place), token);
    const home = await waitFor("Home, with the design", async () => {
      const text = (await contents.executeJavaScript(
        `document.querySelector(".od-empty").textContent`,
      )) as string;
      return text.includes("card") ? text : undefined;
    });
    assert(home.includes("Ann") && home.includes("Shop"), "whose Home it is", home);
    assert(await running.openPath(path), "the design did not open");
    await showing(running.page, "From an agent");
    // It was opened from Home, which showed once signed in (#111).
    await waitFor("Back, to Home", async () =>
      Menu.getApplicationMenu()?.getMenuItemById("back")?.enabled === true ? true : undefined,
    );
    assertEqual(
      await running.openPath(join(folder, "left.json.opendesign")),
      false,
      "a local file",
    );
    await nothingHere(own);
  });

  await check("an agent's first read is one made after the copy, and the person says whose", () =>
    firstReadElsewhere(running, {
      project: `Shop, on ${hostOf(place)}`,
      read: async () => void (await call("get_tree", { file: path })),
    }),
  );

  await check("a browser signs in too, edits and comments, and the window takes over", async () => {
    await page.loadURL(`${place.origin}/projects/${project}#${encodeURIComponent(path)}`);
    await signIn(page, hostOf(place), token);
    await showing(page, "From an agent");
    // The window was first: it is the one that edits until the page asks.
    await editHere(page);
    await renamePage(page, "From the web");
    await nameShown(running.page, "From the web");

    await page.executeJavaScript(NEXT_FRAMES);
    const rects = (await page.executeJavaScript(NODE_RECTS)) as Record<
      string,
      [number, number, number, number]
    >;
    const rect = rects[board];
    assert(rect !== undefined, "the artboard is not on the page", rects);
    // The canvas has the keys, not the field.
    await page.executeJavaScript("document.activeElement.blur()");
    await key(page, "C");
    await click(page, [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2]);
    await waitFor("the comment's field", async () =>
      (await page.executeJavaScript(
        `document.activeElement?.classList.contains("od-comment-field") === true`,
      )) === true
        ? true
        : undefined,
    );
    await typed(page, "Warmer, please");
    await key(page, "Return");
    await waitFor("the comment in the window", async () =>
      (await pinsOf(running.page)).length === 1 ? true : undefined,
    );

    await editHere(running.page);
    await drawn(running);
    menuAction("place-image");
    await waitFor("the image in the window", async () => {
      const images = (await running.page.executeJavaScript(SCENE_IMAGES)) as { loaded: boolean }[];
      return images.length === 1 && images[0]?.loaded === true ? true : undefined;
    });
    // It is selected: the page's own properties show again.
    await key(running.page, "Escape");
    await renamePage(running.page, "From the app");
    await nameShown(page, "From the app");
    await waitFor("the image on the page", async () => {
      const images = (await page.executeJavaScript(SCENE_IMAGES)) as { loaded: boolean }[];
      return images.length === 1 && images[0]?.loaded === true ? true : undefined;
    });
    await nothingHere(own);
  });

  await check("both closed, an agent goes on in the design, and sees it", async () => {
    web.close();
    app.once("will-quit", (event) => event.preventDefault());
    const closed = new Promise<void>((resolve) => running.window.once("closed", () => resolve()));
    running.window.close();
    await closed;
    const { transactionId } = await call("begin_transaction", { file: path });
    await call("insert_html", {
      parent: board,
      html: `<p style="margin: 0; font: 20px monospace">While you were away</p>`,
      transactionId,
    });
    await call("commit_transaction", { transactionId });
    const shot = await agent.call("screenshot", { nodeId: board });
    assert(
      shot.content.some(({ type }) => type === "image"),
      "no screenshot",
      shot,
    );
    await agent.close();
    const left: Left = { project, path, personalId };
    await writeFile(leftIn(folder), JSON.stringify(left));
    assertEqual(await server.stop(), 0, "how the server ended");
    assertEqual(web.problems, [], "the page's console");
  });
}

/** The project of the first run, for the second. */
export const leftBehind = (folder: string): Left =>
  JSON.parse(readFileSync(leftIn(folder), "utf8")) as Left;

export async function returnToRemote(
  running: RunningApp,
  place: RemotePlace,
  { project, path, personalId }: Left,
  own: string,
): Promise<void> {
  const { folder } = place;
  let server: Awaited<ReturnType<typeof startRemote>> | undefined;
  const away = () =>
    waitFor("that the server does not answer, in the window", async () => {
      // On the design in front, or in the place of Home's cards.
      const text = (await running.page.executeJavaScript(
        `[...document.querySelectorAll(".od-home-away, .od-connection")].map((one) => one.textContent).join()`,
      )) as string;
      return text.includes(hostOf(place)) ? text : undefined;
    });

  await check(
    "a server that does not answer is waited for, and nothing goes elsewhere",
    async () => {
      await away();
      await nothingHere(own);
    },
  );

  await check("the service token 0.2.0 kept is off the disk, and the access is not", async () => {
    assert(!existsSync(serviceTokensIn(folder)), "the service token is still there");
    assert(existsSync(join(folder, "app", "servers.json")), "the access is gone");
  });

  await check("both views return to what the agent left, signed in as they were", async () => {
    server = await startRemote(place);
    await waitFor(
      "the window on it",
      async () => running.link.now ?? undefined,
      Date.now() + 40_000,
    );
    assertEqual(await gateOf(running.window.webContents), null, "the sign-in");
    assert(await running.openPath(path), "the design did not open");
    const web = await openPage(running);
    const { page } = web;
    await page.loadURL(`${place.origin}/projects/${project}#${encodeURIComponent(path)}`);
    const saved = await designOf(folder);
    const comments = commentsInOrder(saved).map(([id]) => id);
    assertEqual(comments.length, 1, "the comments saved");
    const scenes = await Promise.all(
      [running.page, page].map(async (view) => {
        await showing(view, "While you were away");
        await waitFor("the image", async () => {
          const images = (await view.executeJavaScript(SCENE_IMAGES)) as { loaded: boolean }[];
          return images.length === 1 && images[0]?.loaded === true ? true : undefined;
        });
        assertEqual(await pinsOf(view), comments, "the comments shown");
        const { nodes, pages } = await sceneOf(view);
        assertEqual(
          pages.map(({ name }) => name),
          ["From the app"],
          "the pages",
        );
        return nodes;
      }),
    );
    assertEqual(scenes[0], scenes[1], "what the two show");
    const shown = scenes[0]?.map(({ id }) => id).toSorted();
    const kept = Object.keys(saved.nodes).filter((id) => shown?.includes(id) === true);
    assertEqual(kept.length, shown?.length, "the nodes shown that are saved");
    assertEqual(web.problems, [], "the page's console");
    web.close();
  });

  await check(
    "as the machine wakes, the window and its design make their links again",
    async () => {
      const before = running.link.now;
      powerMonitor.emit("resume");
      await waitFor("the window on it again", async () =>
        running.link.now !== null && running.link.now !== before ? true : undefined,
      );
      await renamePage(running.page, "Awake");
      await savedPage(folder, "Awake");
      assertEqual(await gateOf(running.window.webContents), null, "the sign-in");
    },
  );

  await check(
    "while it is away nothing is written, there or here, and then it goes on",
    async () => {
      const before = await designOf(folder);
      assertEqual(await server?.stop(), 0, "how the server ended");
      await away();
      assertEqual(await running.openPath(path.replace("card", "other")), false, "another design");
      await nothingHere(own);
      assertEqual(await designOf(folder), before, "the design");
      await renamePage(running.page, "Typed while it was away");
      server = await startRemote(place);
      await waitFor(
        "the window on it again",
        async () => running.link.now ?? undefined,
        Date.now() + 40_000,
      );
      // The server read the file again since: the person says whether the change still stands.
      await press(running.page, "Keep mine");
      await savedPage(folder, "Typed while it was away");
      const status = await running.page.executeJavaScript(STATUS);
      assertEqual(status, null, "what is still said of the server");
    },
  );

  await check(
    "a token taken back asks to sign in, and the design goes on with a code",
    async () => {
      access(place, "revoke", personalId);
      const contents = running.window.webContents;
      const said = await waitFor("why, in the window", async () => {
        const text = await gateOf(contents);
        return text?.includes("ended") === true ? text : undefined;
      });
      assert(said.includes("sign in again"), "what is said", said);
      await signIn(contents, hostOf(place), invite(place));
      await waitFor("the design in front again", async () =>
        running.tabs.active?.path === path ? true : undefined,
      );
      await renamePage(running.page, "Signed in again");
      await savedPage(folder, "Signed in again");
      await nothingHere(own);
    },
  );

  await placesTogether(
    running,
    {
      ...shopFor(place, { project, path }),
      async stop() {
        assertEqual(await server?.stop(), 0, "how the server ended");
      },
      async start() {
        server = await startRemote(place);
      },
    },
    own,
  );
  assertEqual(await server?.stop(), 0, "how the server ended");
}

function shopFor(place: RemotePlace, { project, path }: Pick<Left, "project" | "path">): Shop {
  return {
    origin: place.origin,
    project,
    path,
    file: join(shopOf(place.folder), "card.opendesign"),
    rename: renamePage,
    saved: (name) => savedPage(place.folder, name),
    pages: async (file) =>
      Object.values(
        (await designAt(file ?? join(shopOf(place.folder), "card.opendesign"))).pages,
      ).map(({ name }) => name),
    addBank() {
      const folder = join(place.folder, "bank");
      mkdirSync(folder, { recursive: true });
      // A copied file keeps the ID of its document.
      copyFileSync(join(shopOf(place.folder), "card.opendesign"), join(folder, "card.opendesign"));
      const said = access(place, "project", "add", "Bank", folder);
      const bank = /\(([0-9a-f]{16})\)/.exec(said)?.[1];
      assert(bank !== undefined, "no project was added", said);
      access(place, "grant", "Ann", "Bank", "write");
      access(place, "agent", "add", "codex");
      access(place, "grant", "codex", "Bank", "write");
      return { project: bank, file: join(folder, "card.opendesign") };
    },
    agent: (name, id) => agentOf(place, id, name),
    signIn: (page) => signIn(page, hostOf(place), invite(place)),
    invite: () => invite(place),
    endAccess() {
      // One that ended already is not ended again.
      const lines = access(place, "list")
        .split("\n")
        .filter((line) => !line.includes("revoked on"));
      const devices = [...lines.join("\n").matchAll(/device ([0-9a-f]{16}), the app/g)];
      assert(devices.length > 0, "the app is no device of Ann's");
      for (const [, device = ""] of devices) access(place, "revoke", device);
    },
  };
}

/** The third run and the fourth, given no address: the server is there first. */
export async function startAgain(
  running: RunningApp,
  server: Awaited<ReturnType<typeof startRemote>>,
  place: RemotePlace,
  left: Left,
  own: string,
  which: string,
): Promise<void> {
  const shop = shopFor(place, left);
  await (which === "last" ? startOnLast(running, shop, own) : startOnAdded(running, shop));
  assertEqual(await server.stop(), 0, "how the server ended");
}
