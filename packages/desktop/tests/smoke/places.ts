// Designs of this machine and of two projects of a server elsewhere, open at once in one window (#108), run
// at the end of the second run of `remote.ts`; then a third one that starts with no command line, where Home
// was left.

import { openDocument } from "@opendesign/core";
import { connectAgent } from "@opendesign/mcp/testing";
import { app, clipboard, ClipboardItem, type WebContents } from "electron";
import { chmod, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { assert, assertEqual, check, menuAction, waitFor } from "./harness.ts";
import { copyClipboard, output, wholeCopy } from "./mcp.ts";
import { STATUS } from "./scripts.ts";

/** The server, as these checks need it. */
export type Shop = {
  /** The names of the pages of the design there, or of the design file at `file`. */
  pages(file?: string): Promise<string[]>;
  /** Another project there, with a copy of the design: its file, and the ID of the project. */
  addBank(): { project: string; file: string };
  /** Connects an agent the server knows to a project: `claude` for the first, `codex` for the other. */
  agent(name: string, project: string): ReturnType<typeof connectAgent>;
  /** Signs in with a new code, where the window asks for one. */
  signIn(page: WebContents): Promise<void>;
  origin: string;
  project: string;
  /** A design there, and its file. */
  path: string;
  file: string;
  /** Renames the page of the design shown, with the keys. */
  rename(page: WebContents, name: string): Promise<void>;
  /** Waits until the design on the server has a page of this name. */
  saved(name: string): Promise<unknown>;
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

/** Home lists the designs of a server elsewhere, or of this machine, whose server answers. */
const homeOn = (running: RunningApp, remote: boolean) =>
  waitFor(remote ? "a server elsewhere in Home" : "this machine in Home", async () => {
    const { link } = running.places.home;
    return link.remote === remote && link.now !== null ? true : undefined;
  });

const THIS = `This ${process.platform === "darwin" ? "Mac" : "computer"}`;

/** What the app keeps of the places with no server. */
const PLACES_LEFT = { servers: [], machine: { label: null, pinned: false }, last: null };

/** Types in the search field of Home. */
const search = (page: WebContents, text: string) =>
  page.executeJavaScript(`(() => {
    const field = document.querySelector(".od-home-search input");
    field.value = ${JSON.stringify(text)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);

/** The pictures of Home's cards that are drawn. */
const picturesIn = (page: WebContents) =>
  page.executeJavaScript(
    `[...document.querySelectorAll(".od-home-thumb img")].filter((one) => one.naturalWidth > 0).length`,
  ) as Promise<number>;

/** Each tab of the bar, by the name a screen reader says. */
const barOf = (page: WebContents) =>
  page.executeJavaScript(
    `[...document.querySelectorAll(".od-tab-name")].map(
      (tab) => tab.getAttribute("aria-label") ?? tab.textContent,
    )`,
  ) as Promise<string[]>;

/** Shows a tab by a press on its name, and waits until it is the one in front. */
async function showTab(page: WebContents, name: string): Promise<void> {
  await press(page, name);
  await waitFor(`the tab “${name}” in front`, async () =>
    (await page.executeJavaScript(`(() => {
      const shown = document.querySelector('.od-tab-name[aria-current="page"]');
      return (shown?.getAttribute("aria-label") ?? shown?.textContent) === ${JSON.stringify(name)};
    })()`)) === true
      ? true
      : undefined,
  );
}

/** Names a layer of the design shown, in its row. */
async function nameLayer(page: WebContents, id: string, name: string): Promise<void> {
  const field = `document.querySelector(".od-layers-tree input")`;
  await waitFor("the name of the layer in a field", async () =>
    (await page.executeJavaScript(`(() => {
      const row = document.querySelector('[data-layer-id="${id}"] .od-layer-name');
      row?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return ${field} !== null;
    })()`)) === true
      ? true
      : undefined,
  );
  await page.executeJavaScript(`(() => {
    const field = ${field};
    field.value = ${JSON.stringify(name)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
}

/** Selects a layer of the design shown, in its row. */
const selectLayer = (page: WebContents, id: string) =>
  waitFor("the layer in the panel", async () =>
    (await page.executeJavaScript(`(() => {
      const row = document.querySelector('[data-layer-id="${id}"] .od-layer-name');
      for (const type of ["pointerdown", "pointerup"]) {
        row?.dispatchEvent(new PointerEvent(type, { pointerId: 1, bubbles: true }));
      }
      return row !== null;
    })()`)) === true
      ? true
      : undefined,
  );

/** Waits for a picture one pixel wide to be drawn in the design shown. */
const pixelShows = (page: WebContents) =>
  waitFor("the picture on the canvas", async () =>
    (await page.executeJavaScript(
      `[...document.querySelectorAll(".od-canvas img[data-od-id]")].some((one) => one.naturalWidth === 1)`,
    )) === true
      ? true
      : undefined,
  );

/** Copies a layer of the design shown, once its image is read there. `host`: where it may be from. */
async function copyLayer(page: WebContents, id: string, host: string): Promise<void> {
  await clipboard.write([new ClipboardItem({ "text/plain": "before" })]);
  await selectLayer(page, id);
  page.copy();
  const { layers, written } = await wholeCopy();
  const [image] = layers.images.values();
  assert(image !== undefined && "data" in image, "the image was not read", image);
  assert(!written.includes(host), "the copy says where it is from");
}

/** Pastes on the canvas: a field that was typed in keeps the focus, and its own paste. */
async function pasteLayers(page: WebContents): Promise<void> {
  await page.executeJavaScript("document.activeElement?.blur()");
  page.paste();
}

const designIn = async (file: string) => {
  const opened = openDocument(await readFile(file, "utf8"));
  assert(opened.ok, `${file} is no design`, opened);
  return opened.document;
};

const pageNamed = (file: string, name: string) =>
  waitFor(`the page “${name}” in ${file}`, async () => {
    const opened = openDocument(await readFile(file, "utf8"));
    const names = opened.ok ? Object.values(opened.document.pages).map((page) => page.name) : [];
    return names.includes(name) ? true : undefined;
  });

/** Leaves Home on the project, everything kept for the next start. */
export async function placesTogether(
  running: RunningApp,
  shop: Shop & { stop(): Promise<void>; start(): Promise<void> },
  own: string,
): Promise<void> {
  const page = running.window.webContents;
  const { path } = shop;
  const host = hostOf(shop);
  const designs = join(own, "projects");
  const tabNamed = (project: string) => `card, ${project}, on ${host}`;
  const mine = `card, ${THIS}`;
  /** The local server never ends: it is the same one to the end. */
  const { local } = running.places;
  const agents = await waitFor("this machine's server", async () => {
    const at = local.link.now?.agents;
    return at?.on === true ? at : undefined;
  });
  const agent = await connectAgent(agents.url, "claude", {});
  let file = "";

  await check("Home goes to this machine, and the design of the server stays open", async () => {
    await shop.rename(running.page, "Before leaving");
    menuAction("home");
    await press(page, "Projects folder");
    await homeOn(running, false);
    const home = await says(page, ".od-home", "Projects");
    assert(!home.includes("Ann"), "whose Home it is", home);
    assertEqual(await lastPlace(), null, "where the app starts next");
    assertEqual(await barOf(page), [tabNamed("Shop")], "the tabs open");
    await shop.saved("Before leaving");
  });

  await check("a local agent has its own designs, and nothing of the server in front", async () => {
    await showTab(page, tabNamed("Shop"));
    const made = output<{ path: string }>(await agent.call("create_file", { name: "card" }));
    file = made.path;
    await waitFor("its tab", async () => ((await barOf(page)).length === 2 ? true : undefined));
    // Two designs of one name: each says where it is.
    assertEqual(await barOf(page), [tabNamed("Shop"), mine], "the tabs");
    assertEqual(running.tabs.active?.path, path, "the design in front");
    const info = await agent.call("get_document_info");
    const text = JSON.stringify(info);
    // Its only document is what it would work in, and it is told that nobody looks at that one.
    assert(text.includes('\\"active\\":false'), "what is in front, for a local agent", text);
    assert(!text.includes('\\"active\\":true'), "what is in front, for a local agent", text);
    assert(!text.includes(shop.project) && !text.includes("Before leaving"), "what is told", text);
    const asked = await agent.call("get_tree", { file: path });
    assert(JSON.stringify(asked).includes('"isError":true'), "a design of the server", asked);
    await showTab(page, mine);
    // The window tells its server by a way of its own: a call made at once, as no person can, may come first.
    await waitFor("its server to know the design in front", async () => {
      const told = output<{ tabs: { path: string; active: boolean }[] }>(
        await agent.call("get_document_info"),
      );
      return told.tabs.some((tab) => tab.path === file && tab.active) ? true : undefined;
    });
    const now = output<{ file: string }>(await agent.call("get_selection"));
    assertEqual(now.file, file, "the design in front, once it is one of this machine");
  });

  const bank = shop.addBank();
  let bankPath = "";
  await check(
    "a second project of the server opens beside them, its design of the same ID",
    async () => {
      await openServers(page);
      await press(page, `Retry ${host} now`).catch(() => undefined);
      await press(page, `Open Bank, on ${host}`);
      await homeOn(running, true);
      await says(page, ".od-home", "Bank");
      const there = await waitFor("the card of the Bank's design", async () => {
        const card = `document.querySelector(".od-home-card")?.title ?? ""`;
        const title = (await page.executeJavaScript(card)) as string;
        return title.includes(bank.project) ? title : undefined;
      });
      assert(await running.openPath(there), "the design of the Bank did not open");
      bankPath = there;
      assertEqual(await barOf(page), [tabNamed("Shop"), mine, tabNamed("Bank")], "the tabs");
    },
  );

  await check("each edit goes to its own design, and undo too", async () => {
    await shop.rename(running.page, "Of the Bank");
    await pageNamed(bank.file, "Of the Bank");
    await showTab(page, tabNamed("Shop"));
    await shop.rename(running.page, "Of the Shop");
    // At once: the servers may not have them yet.
    await showTab(page, mine);
    await shop.rename(running.page, "Of this machine");
    await shop.saved("Of the Shop");
    await pageNamed(file, "Of this machine");
    assertEqual(await shop.pages(bank.file), ["Of the Bank"], "the pages of the Bank's");
    assertEqual(await shop.pages(), ["Of the Shop"], "the pages of the Shop's");
    await showTab(page, tabNamed("Bank"));
    // The canvas has the keys, not the field.
    await running.page.executeJavaScript("document.activeElement.blur()");
    menuAction("undo");
    await pageNamed(bank.file, "Before leaving");
    assertEqual(await shop.pages(), ["Of the Shop"], "the Shop's, after an undo in the Bank's");
    assertEqual(await shop.pages(file), ["Of this machine"], "the local one");
  });

  await check("layers go from this machine to the server and back, with their image", async () => {
    // A pixel of its own: neither place has it before.
    const picture =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const { pages } = await designIn(file);
    const pageId = Object.keys(pages)[0] as string;
    const size = { width: 120, height: 90 };
    // By the person: this machine's agents did nothing here, as the next check says.
    const human = async (name: "createArtboard" | "insertHtml", input: object) => {
      const made = await running.inside.human(file, name, input);
      assert(made.ok, `${name} was refused`, made);
      return made.output as { nodeId: string };
    };
    const { nodeId } = await human("createArtboard", { pageId, name: "Travels", ...size });
    const stored = await running.inside.addImage(new Uint8Array(Buffer.from(picture, "base64")));
    assert(stored.ok, "the library refused the picture", stored);
    const html = `<img data-od-name="Pixel" alt="" src="${stored.src}">`;
    await human("insertHtml", { parent: nodeId, html });
    const previous = await copyClipboard();
    /** The boards called Travels in the design of a file, once there are `count`. */
    const travels = (at: string, count: number) =>
      waitFor(`${count} boards in ${at}`, async () => {
        const { nodes } = await designIn(at);
        const boards = Object.keys(nodes).filter((id) => nodes[id]?.name === "Travels");
        return boards.length === count ? boards : undefined;
      });
    try {
      await showTab(page, mine);
      await copyLayer(running.page, nodeId, host);
      await showTab(page, tabNamed("Shop"));
      await pasteLayers(running.page);
      const [there] = await travels(shop.file, 1);
      await pixelShows(running.page);
      assertEqual(await textOf(running.page, ".od-message-box"), "", "what is said of it");
      await copyLayer(running.page, there as string, host);
      await showTab(page, tabNamed("Bank"));
      await pasteLayers(running.page);
      await travels(bank.file, 1);
      await pixelShows(running.page);
      menuAction("undo");
      await travels(bank.file, 0);
      await showTab(page, tabNamed("Shop"));
      menuAction("undo");
      await travels(shop.file, 0);
      // Nothing stays selected: the panel has the page's name again.
      const gone = await running.inside.human(file, "deleteNodes", { nodeIds: [nodeId] });
      assert(gone.ok, "the board was not deleted", gone);
    } finally {
      if (previous.length === 0) clipboard.clear();
      else await clipboard.write(previous);
    }
  });

  await check(
    "what agents did in each meanwhile is told in its own tab, and its own panel",
    async () => {
      // Each was seen as it is, and neither shows as the agents work: two designs of one ID.
      await showTab(page, tabNamed("Shop"));
      await running.agree();
      await showTab(page, mine);
      const { nodes } = await designIn(bank.file);
      const [board] = Object.entries(nodes).find(([, { name }]) => name === "Board") ?? [];
      assert(board !== undefined, "no board");
      const work = async (name: string, project: string, at: string) => {
        const there = await shop.agent(name, project);
        const html = `<p>By ${name}</p>`;
        const made = await there.call("insert_html", { file: at, parent: board, html });
        await there.close();
        assert(made.isError !== true, `what ${name} did`, made);
      };
      await work("claude", shop.project, path);
      await work("codex", bank.project, bankPath);
      const reviews = async (project: string, by: string) => {
        await showTab(page, tabNamed(project));
        const design = running.page;
        // A server says which access the name goes with: `claude#6a78…`.
        const card = await says(design, ".od-away-card", " changed 1 board");
        assert(card.includes(`${by}#`), "who did it", card);
        await press(design, "Review changes");
        const said = await says(design, ".od-agents .od-away-section", `Changed by ${by}`);
        const other = by === "claude" ? "codex" : "claude";
        assert(!said.includes(other), "whose work is told", said);
        const list = await says(design, ".od-agents", by);
        assert(!list.includes(other), "the agents of the panel", list);
        await press(design, "Back to my view");
        assertEqual(
          running.tabs.active?.place.at?.project,
          project === "Shop" ? shop.project : bank.project,
          "the place in front",
        );
      };
      await reviews("Shop", "claude");
      await reviews("Bank", "codex");
      await showTab(page, mine);
      assertEqual(await textOf(running.page, ".od-away"), "", "the local design");
      menuAction("agents");
      await waitFor("the panel to close", async () =>
        (await textOf(running.page, ".od-agents")) === "" ? true : undefined,
      );
    },
  );

  await check("with the server away, this machine's design and agents go on", async () => {
    await showTab(page, tabNamed("Shop"));
    await running.page.executeJavaScript(`document.querySelector(".od-viewport").id = "before"`);
    await shop.stop();
    await says(running.page, ".od-connection", `Reconnecting to ${host}`);
    // One notice says it, and no bar takes room from the canvas.
    assertEqual(await running.page.executeJavaScript(STATUS), null, "what else is said of it");
    await showTab(page, mine);
    const said = await running.page.executeJavaScript(STATUS);
    assertEqual(said, null, "what the local design says of it");
    assertEqual(await textOf(running.page, ".od-connection"), "", "the notice of the local one");
    await shop.rename(running.page, "While it is away");
    await pageNamed(file, "While it is away");
    const tree = await agent.call("get_tree", { file });
    assert(!JSON.stringify(tree).includes('"isError":true'), "a local agent", tree);
    await shop.start();
    await showTab(page, tabNamed("Shop"));
    await waitFor(
      "the Shop again",
      async () => (running.link.remote && running.link.now !== null ? true : undefined),
      Date.now() + 40_000,
    );
    // The server read the file again: its page opens it anew, and a field typed in before that goes.
    const isBefore = `document.getElementById("before") !== null`;
    await waitFor("the Shop's design, opened again", async () =>
      (await running.page.executeJavaScript(isBefore)) === true ? undefined : true,
    );
    await running.agree();
    await shop.rename(running.page, "Back from an outage");
    await shop.saved("Back from an outage");
  });

  await check(
    "a server paused from the details of its outage is asked nothing, and keeps what was not sent",
    async () => {
      await showTab(page, tabNamed("Shop"));
      await shop.stop();
      await says(running.page, ".od-connection", `Reconnecting to ${host}`);
      await press(running.page, "Details");
      const facts = await says(page, ".od-settings-content", "Next try in");
      assert(facts.includes("Last connected"), "what is said of the server", facts);
      await press(page, `Actions on ${host}`);
      await press(page, "Pause reconnecting");
      await says(page, ".od-settings-content", "Reconnecting is paused");
      menuAction("settings");
      await says(running.page, ".od-connection", `Reconnecting to ${host} is paused`);
      await shop.rename(running.page, "While it was paused");
      await showTab(page, tabNamed("Bank"));
      await says(running.page, ".od-connection", "is paused");
      await showTab(page, mine);
      assertEqual(await textOf(running.page, ".od-connection"), "", "the local design");
      await shop.rename(running.page, "Not paused");
      await pageNamed(file, "Not paused");

      // Longer than any try it would have made: a pause ends with the person.
      await shop.start();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await showTab(page, tabNamed("Shop"));
      await says(running.page, ".od-connection", "is paused");
      assert(!(await shop.pages()).includes("While it was paused"), "what was sent in a pause");

      // Leaving the server would lose it: said twice before it is, and nothing is closed the first time.
      await openServers(page);
      await press(page, `Actions on ${host}`);
      await press(page, "Sign out…");
      const asked = await says(page, ".od-dialog", `Sign out of ${host}?`);
      assert(asked.includes("has changes the server may not have"), "what may be lost", asked);
      await press(page, "Sign out");
      // On the design it is about, in the place of the Settings.
      await waitFor("what would be lost", async () =>
        running.tabs.active?.path === path &&
        ((await running.page.executeJavaScript(STATUS)) as string | null)?.includes("card") === true
          ? true
          : undefined,
      );
      assertEqual(await textOf(page, ".od-settings"), "", "the Settings, over the warning");
      assertEqual((await barOf(page)).length, 3, "the tabs still open");
      await press(running.page, "Resume");
      // The server read the file again since: the person says whether the change still stands.
      await press(running.page, "Keep mine");
      await shop.saved("While it was paused");
      await waitFor("the notice to go", async () =>
        (await textOf(running.page, ".od-connection")) === "" ? true : undefined,
      );
      await running.agree();
    },
  );

  await check("an access that ended covers the designs of its server alone", async () => {
    // What was typed while it was away is in its page alone.
    await shop.stop();
    await says(running.page, ".od-connection", host);
    await shop.rename(running.page, "Never sent");
    shop.endAccess();
    await shop.start();
    await says(page, ".od-gate", `Sign in again to ${host}`);
    assertEqual((await barOf(page)).length, 3, "the tabs, in use beside the question");
    const makes = `document.querySelector(".od-tab-new") !== null`;
    assertEqual(await page.executeJavaScript(makes), false, "whether a file can be made there");
    await showTab(page, mine);
    await waitFor("no question", async () =>
      (await textOf(page, ".od-gate")) === "" ? true : undefined,
    );
    // Back goes to a design behind the question as to any other, and Forward leaves it (#111).
    menuAction("back");
    await says(page, ".od-gate", `Sign in again to ${host}`);
    menuAction("forward");
    await waitFor("the local design, gone forward to", async () =>
      running.tabs.active?.path === file && (await textOf(page, ".od-gate")) === ""
        ? true
        : undefined,
    );
    await shop.rename(running.page, "Never asked");
    await pageNamed(file, "Never asked");
    // It would be lost with the app: said where the person is, over the question.
    assertEqual(await running.tabs.prepareToQuit(), false, "the quit");
    await says(page, ".od-gate", `Sign in again to ${host}`);
    assertEqual(running.tabs.active?.path, path, "the design it is about");
    const warned = (await page.executeJavaScript(STATUS)) as string | null;
    assert(warned?.includes("card") === true, "what the quit would lose", warned);
    const onTop = `(() => {
      const status = document.querySelector(".od-status");
      const { left, top, width, height } = status.getBoundingClientRect();
      return status.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    })()`;
    assertEqual(await page.executeJavaScript(onTop), true, "whether nothing covers the warning");
    await showTab(page, tabNamed("Bank"));
    await says(page, ".od-gate", `Sign in again to ${host}`);
    await shop.signIn(page);
    // Of one server: the other project asks no more either.
    await showTab(page, tabNamed("Shop"));
    await waitFor("the Shop, without a question", async () =>
      running.link.now !== null && running.page !== page ? true : undefined,
    );
    // The server read the file again since: the person says whether the change still stands.
    await press(running.page, "Keep mine");
    await shop.saved("Never sent");
    // Shown again with that change, the field would lose what is selected in it, and the keys add to it.
    await waitFor("the field, with the change", async () =>
      (await running.page.executeJavaScript(
        `document.querySelector('[aria-label="Page name"]')?.value === "Never sent"`,
      )) === true
        ? true
        : undefined,
    );
    await shop.rename(running.page, "Signed in once");
    await shop.saved("Signed in once");
  });

  await check(
    "what the person and an agent both changed is chosen in its own tab, and written there alone",
    async () => {
      // One layer of one ID in both projects, changed in each while their server is away.
      const { nodes } = await designIn(bank.file);
      const [board] = Object.entries(nodes).find(([, { name }]) => name === "Board") ?? [];
      assert(board !== undefined, "no board");
      const sent = await designIn(file);
      await showTab(page, tabNamed("Bank"));
      await running.agree();
      await showTab(page, tabNamed("Shop"));
      await shop.stop();
      const change = async (project: string) => {
        await showTab(page, tabNamed(project));
        await says(running.page, ".od-connection", host);
        await nameLayer(running.page, board, `Mine in the ${project}`);
      };
      await change("Shop");
      await change("Bank");
      shop.endAccess();
      await shop.start();
      await says(page, ".od-gate", `Sign in again to ${host}`);
      const work = async (name: string, project: string, at: string) => {
        const there = await shop.agent(name, project);
        // The server started anew, and nobody it lets in has the design open.
        await there.call("open_file", { path: at });
        const made = await there.call("set_node_props", { file: at, nodeIds: [board], name });
        await there.close();
        assert(made.isError !== true, `what ${name} did`, made);
      };
      await work("claude", shop.project, path);
      await work("codex", bank.project, bankPath);
      await shop.signIn(page);

      const nameIn = async (at: string) => (await designIn(at)).nodes[board]?.name;
      const asks = async (project: string, theirs: string) => {
        await showTab(page, tabNamed(project));
        // Signed in from another tab, it may still be behind the question: the window's own page shows then.
        await waitFor(`the design of the ${project}, without a question`, async () =>
          running.page !== page ? true : undefined,
        );
        const said = await says(running.page, ".od-layer-card", `Mine in the ${project}`);
        const other = project === "Shop" ? "Bank" : "Shop";
        assert(said.includes(theirs) && !said.includes(`in the ${other}`), "both versions", said);
      };
      await asks("Shop", "claude");
      await asks("Bank", "codex");
      await showTab(page, mine);
      assertEqual(await textOf(running.page, ".od-layer-card"), "", "the local design");
      assertEqual(await textOf(running.page, ".od-sharing"), "", "its bar");
      // It waited in its tab.
      await asks("Shop", "claude");
      await press(running.page, "Keep mine");
      await waitFor("the Shop's layer", async () =>
        (await nameIn(shop.file)) === "Mine in the Shop" ? true : undefined,
      );
      assertEqual(await nameIn(bank.file), "codex", "the Bank's, after a choice in the Shop's");
      await asks("Bank", "codex");
      await press(running.page, "Keep what is there");
      await waitFor("the choice to go", async () =>
        (await textOf(running.page, ".od-layer-card")) === "" ? true : undefined,
      );
      await running.agree();
      assertEqual(await nameIn(bank.file), "codex", "the Bank's, kept as it was");
      assertEqual(await nameIn(shop.file), "Mine in the Shop", "the Shop's");
      assertEqual(await designIn(file), sent, "the local design");
    },
  );

  await check(
    "a local design that cannot be written keeps the app open, and is named",
    async () => {
      await showTab(page, mine);
      await chmod(designs, 0o555);
      try {
        await shop.rename(running.page, "Not on the disk");
        await showTab(page, tabNamed("Shop"));
        assertEqual(await running.tabs.prepareToQuit(), false, "the quit");
        assertEqual(running.tabs.active?.path, file, "the design shown");
        const said = (await running.page.executeJavaScript(STATUS)) as string | null;
        assert(said?.includes("Could not save card.opendesign") === true, "why", said);
      } finally {
        await chmod(designs, 0o755);
      }
      await showTab(page, tabNamed("Shop"));
      await shop.rename(running.page, "No server was left");
      await shop.saved("No server was left");
    },
  );

  await check("a tab closed for the person is told where they are, with whose it was", async () => {
    await showTab(page, tabNamed("Shop"));
    const design = running.tabs.list().find(({ path: at }) => at === file);
    assert(design !== undefined, "the local design has no tab");
    // As when another server takes its file. It was the only one of this machine, and Home is elsewhere.
    assertEqual(running.places.home.at?.origin, shop.origin, "what Home lists");
    local.tabs.closed(
      { id: design.document, path: file },
      "card.opendesign is open elsewhere now.",
    );
    const said = (await waitFor(
      "the message",
      async () => ((await running.page.executeJavaScript(STATUS)) as string | null) ?? undefined,
    )) as string;
    assertEqual(said, `${THIS}: card.opendesign is open elsewhere now.`, "what is said");
  });

  await check("a search in Home finds the designs of every place, and opens one", async () => {
    const there = await shop.agent("claude", shop.project);
    output(await there.call("create_file", { name: "Checkout found" }));
    await there.close();
    menuAction("home");
    await press(page, "Projects folder");
    await homeOn(running, false);
    await waitFor("the search field", async () =>
      (await page.executeJavaScript(`document.querySelector(".od-home-search") !== null`)) === true
        ? true
        : undefined,
    );
    // A name typed is kept as the person goes on to another field, which has the keys.
    await press(page, `Actions for ${host}`);
    await press(page, "Rename…");
    // It takes the keys once drawn, with the name it had: what is typed before is lost.
    await waitFor("the name field to have the keys", async () =>
      (await page.executeJavaScript(
        `document.activeElement?.matches(".od-env input") === true`,
      )) === true
        ? true
        : undefined,
    );
    const hasKeys = (await page.executeJavaScript(`(() => {
      document.querySelector(".od-env input").value = "Studio";
      const field = document.querySelector(".od-home-search input");
      field.focus();
      return document.activeElement === field;
    })()`)) as boolean;
    assertEqual(hasKeys, true, "whether the search field has the keys");
    await says(page, ".od-env-nav", "Studio");
    running.places.mark(shop.origin, { label: null, pinned: false });
    await waitFor("its address again", async () =>
      (await textOf(page, ".od-env-nav")).includes("Studio") ? undefined : true,
    );
    await search(page, "card");
    for (const title of [THIS, `Shop · ${host}`, `Bank · ${host}`]) {
      const section = `.od-home-found[aria-label="${title}"]`;
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await says(page, section, "card");
    }
    await search(page, "checkout");
    await says(page, `.od-home-found[aria-label="Shop · ${host}"]`, "Checkout found");
    await press(page, "Actions for Checkout found");
    await press(page, "Open");
    await waitFor("the design found, in front", async () =>
      running.tabs.active?.path.includes("Checkout") === true ? true : undefined,
    );
    assertEqual(running.tabs.active?.place.at?.project, shop.project, "where it is");
    assertEqual(running.places.home.at, null, "what Home lists");
    assertEqual(await lastPlace(), null, "where the app starts next");
  });

  await check(
    "Home shows the last pictures of a server that is away, with their dates",
    async () => {
      menuAction("home");
      await press(page, "Shop");
      await homeOn(running, true);
      // The design just made is empty, and has none.
      const pictures = await waitFor(
        "a picture of the Shop's design",
        async () => (await picturesIn(page)) || undefined,
        Date.now() + 30_000,
      );
      await shop.stop();
      await says(page, ".od-home", "as last seen, on");
      await says(page, ".od-env-nav", "Does not answer");
      await waitFor("the same pictures", async () =>
        (await picturesIn(page)) === pictures ? true : undefined,
      );
      const seen = `document.querySelectorAll(".od-home-seen").length`;
      assertEqual(await page.executeJavaScript(seen), pictures, "the dates");
      // This machine works as usual.
      await press(page, "Projects folder");
      await says(page, ".od-home-grid", "card");
      await press(page, "Shop");
      await says(page, ".od-home", "as last seen, on");
      shop.endAccess();
      await shop.start();
      await says(page, ".od-gate", `Sign in again to ${host}`);
      assertEqual(running.places.lists.report(), [], "what is kept of it");
      await shop.signIn(page);
      await waitFor("the designs of the Shop", async () =>
        (await textOf(page, ".od-gate")) === "" &&
        (await textOf(page, ".od-home-grid")).includes("Checkout found")
          ? true
          : undefined,
      );
      assertEqual(await page.executeJavaScript(seen), 0, "the dates, once it is back");
    },
  );

  await agent.close();
  assertEqual(local.link.now?.agents, agents, "this machine's server, all along");
  await check("Home is left on the Shop", async () => {
    await press(page, "Projects folder");
    await homeOn(running, false);
    await openServers(page);
    await press(page, `Open Shop, on ${host}`);
    await homeOn(running, true);
    await says(page, ".od-home", "Shop");
    assertEqual(
      await lastPlace(),
      { origin: shop.origin, project: shop.project },
      "the last place",
    );
  });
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

/** No file of the app, nor its page, has a code of these links. */
async function nothingTold(page: WebContents, links: readonly string[]): Promise<void> {
  const codes = links.map((link) => link.slice(link.indexOf("#code=") + "#code=".length));
  const secrets = [...codes, ...codes.map((code) => code.replaceAll("-", ""))];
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

  await check("another sign-in page is told, and is given neither a code nor a token", async () => {
    const seen: string[] = [];
    const front = createServer((req, res) => {
      seen.push(JSON.stringify([req.url, req.headers]));
      req.on("data", (chunk) => seen.push(String(chunk)));
      res.writeHead(302, { location: "/login" }).end();
    });
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    const { port } = front.address() as AddressInfo;
    const [, at = ""] = link.split("/projects/");
    await openServers(page);
    await press(page, "Add server");
    await fill(page, { Address: `http://127.0.0.1:${port}/projects/${at}` });
    await says(
      page,
      '.od-dialog [data-part="address"]',
      "asks for a sign-in or a check of its own",
    );
    await press(page, "Add server");
    await waitFor("the server to be tried", async () => (seen.length > 1 ? true : undefined));
    await says(page, '.od-dialog [data-part="address"]', "Ask the server's owner to remove it");
    await press(page, "Cancel");
    await dialogGone(page);
    front.closeAllConnections();
    front.close();
    const code = link.slice(link.indexOf("#code=") + "#code=".length);
    for (const secret of [code, code.replaceAll("-", ""), "authorization"]) {
      assert(!seen.join().includes(secret), "what it was sent", seen);
    }
    assertEqual(await kept("servers.json"), "", "what is kept of it");
  });

  await check("a server is added with its link, which says who it is for first", async () => {
    await openServers(page);
    await press(page, "Add server");
    await fill(page, { Address: link });
    await says(page, ".od-dialog", "as Ann, to edit Shop.");
    await press(page, "Add server");
    await dialogGone(page);
    await says(page, ".od-settings-content", "Connected · Signed in as Ann");
    await nothingTold(page, [link]);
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
    await homeOn(running, true);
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
    await homeOn(running, true);
    await says(page, ".od-home", "Signed in as Ann");
    assert(await running.openPath(shop.path), "the design did not open");
    await shop.rename(running.page, "Added, and back");
    await shop.saved("Added, and back");
  });

  await check("an access that ended is had again with a new code, from Settings", async () => {
    menuAction("home");
    await press(page, "Projects folder");
    await homeOn(running, false);
    shop.endAccess();
    await openServers(page);
    await says(page, ".od-settings-content", "Your access ended.");
    // The design still open there asks too, behind the Settings.
    await waitFor("the end of what is open there", async () =>
      running.places.all().some(({ state }) => state.is === "asks") ? true : undefined,
    );
    await press(page, `Sign in to ${hostOf(shop)}`);
    const link = shop.invite();
    await fill(page, { Code: link });
    await says(page, ".od-dialog", "as Ann, to edit Shop.");
    await press(page, "Sign in");
    await dialogGone(page);
    await says(page, ".od-settings-content", "Connected · Signed in as Ann");
    await press(page, `Open Shop, on ${hostOf(shop)}`);
    await homeOn(running, true);
    assert(await running.openPath(shop.path), "the design did not open");
    await shop.rename(running.page, "With a new code");
    await shop.saved("With a new code");
    await nothingTold(page, [link]);
  });
}

/** The third run: no address was given. */
export async function startOnLast(running: RunningApp, shop: Shop, own: string): Promise<void> {
  const page = running.window.webContents;

  await check("the app starts on the project it was left on, signed in", async () => {
    await homeOn(running, true);
    const home = await says(page, ".od-home", "Signed in as Ann");
    assert(home.includes("Shop"), "whose Home it is", home);
    assert(await running.openPath(shop.path), "the design did not open");
    await shop.rename(running.page, "Back again");
    await shop.saved("Back again");
  });

  await check(
    "forgetting the server closes its designs alone, and leaves nothing of it",
    async () => {
      const mine = join(own, "projects", "card.opendesign");
      assert(await running.openPath(mine), "the design of this machine did not open");
      await openServers(page);
      await press(page, `Actions on ${hostOf(shop)}`);
      await press(page, "Forget on this device…");
      const asked = await says(page, ".od-dialog", `Forget ${hostOf(shop)} on `);
      assert(asked.includes("card closes in this window"), "what closes", asked);
      await press(page, "Forget server");
      await homeOn(running, false);
      await says(page, ".od-settings-content", "No server yet");
      assertEqual(await kept("servers.json"), "", "what lets it in");
      assertEqual(JSON.parse(await kept("places.json")), PLACES_LEFT, "places");
      assertEqual(
        running.tabs.list().map((tab) => tab.path),
        [mine],
        "the designs still open",
      );
      menuAction("settings");
      menuAction("home");
      const home = await says(page, ".od-home", "card");
      assert(!home.includes("Ann"), "whose Home it is", home);
    },
  );

  await addServer(running, shop);
}
