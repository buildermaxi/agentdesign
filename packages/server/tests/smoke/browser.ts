// The editor in a real browser (#266): the page `dist/serve.mjs` hands out, on the designs of its
// folder, while a person edits them there and an agent works on them through the MCP. Part of
// `bun run smoke:serve`.

import { parseSyncServerMessage } from "@opendesign/core";
import { decodePng, sha256 } from "@opendesign/mcp";
import { type Agent, connectAgent, encodePng } from "@opendesign/mcp/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { buildServe, DIST } from "../../../../scripts/build.ts";
import { FONT_INDEX_FILE, FONT_INDEX_VERSION } from "../../src/font-cache.ts";
import { until } from "../sync-sockets.ts";

const FONT = join(import.meta.dir, "../fixtures/fonts/Redacted-Regular.ttf");
/** One color each, so that a capture tells which one shows. */
const RED = encodePng({ width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) });
const BLUE = encodePng({ width: 1, height: 1, data: new Uint8Array([0, 0, 255, 255]) });
const BANNER = encodePng({ width: 700, height: 10, data: new Uint8Array(700 * 10 * 4).fill(255) });
/** Named by a design, and nowhere. */
const LOST = "0a".repeat(32);
/** In the library, of a design of another folder. */
const PRIVATE = encodePng({ width: 1, height: 1, data: new Uint8Array([9, 9, 9, 255]) });

type Server = { url: URL; child: Bun.Subprocess<"ignore", "pipe", "inherit"> };

let browser: Browser;
let base: string;
let server: Server;
let agent: Agent;
let context: BrowserContext;
/** What each page wrote on its console: an error, a refused resource. */
let said: string[];

beforeAll(async () => {
  expect(await buildServe()).toBe(true);
  browser = await chromium.launch({ chromiumSandbox: true, timeout: 20_000 });
});
afterAll(() => browser.close());

async function start(port = "0"): Promise<Server> {
  const folders = [join(base, "designs"), "--assets", join(base, "assets")];
  const child = Bun.spawn(
    ["node", join(DIST, "serve.mjs"), ...folders, "--fonts", join(base, "fonts"), "--port", port],
    { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  let line = "";
  for await (const chunk of child.stdout) {
    line += new TextDecoder().decode(chunk);
    if (line.includes("\n")) break;
  }
  return { url: new URL(/(http:\S+)\n$/.exec(line)?.[1] ?? ""), child };
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-browser-")));
  await Promise.all(["designs", "assets", "fonts"].map((name) => fs.mkdir(join(base, name))));
  await Promise.all(
    [RED, BLUE, BANNER, PRIVATE].map((bytes) =>
      fs.writeFile(join(base, "assets", sha256(bytes)), bytes),
    ),
  );
  const font = new Uint8Array(await fs.readFile(FONT));
  const hash = sha256(font);
  await fs.writeFile(join(base, "fonts", hash), font);
  const faces = [{ weight: 400, style: "normal", hash, type: "font/ttf" }];
  await fs.writeFile(
    join(base, "fonts", FONT_INDEX_FILE),
    JSON.stringify({ version: FONT_INDEX_VERSION, families: [{ family: "Redacted", faces }] }),
  );
  server = await start();
  agent = await connectAgent(server.url.href, "smoke");
  context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  context.setDefaultTimeout(10_000);
  said = [];
});
afterEach(async () => {
  await context.close();
  await agent.close();
  server.child.kill("SIGTERM");
  expect(await server.child.exited).toBe(0);
  await fs.rm(base, { recursive: true, force: true });
});

async function visit(hash = ""): Promise<Page> {
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") said.push(message.text());
  });
  page.on("pageerror", (error) => said.push(error.message));
  await page.goto(new URL(`/${hash}`, server.url).href);
  return page;
}

async function call<T = Record<string, string>>(
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = await agent.call(name, args);
  if (result.isError === true) throw new Error(JSON.stringify(result.content));
  return result.structuredContent as T;
}

const file = (name: string) => join(base, `designs/${name}.opendesign`);

/** A design of one 400 by 300 artboard holding `html`, whose first node is `first`. */
async function design(name: string, html: string) {
  const { pageId = "" } = await call("create_file", { path: file(name) });
  const { nodeId: board = "" } = await call("create_artboard", {
    pageId,
    name: `${name} board`,
    width: 400,
    height: 300,
  });
  const written = await call<{ diagnostics: unknown[]; nodeIds: string[] }>("insert_html", {
    parent: board,
    html,
  });
  expect(written.diagnostics).toEqual([]);
  return { pageId, board, first: written.nodeIds[0] as string };
}

const words = (text: string, font = "Redacted, monospace") =>
  `<p style="margin: 0; width: max-content; font: 20px ${font}">${text}</p>`;

/** What a layer of the canvas shows, by its text: as many as hold it. */
const layer = (page: Page, text: string) =>
  page.locator(".od-canvas [data-od-id]", { hasText: text });

/** Presses the canvas where a layer is: the layers themselves take no pointer. */
async function press(page: Page, text: string): Promise<void> {
  const box = await layer(page, text).last().boundingBox();
  if (box === null) throw new Error(`${text} is not shown.`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function openFromHome(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page.locator(".od-home-card", { hasText: name }).dblclick();
}

const tab = (page: Page, name: string) =>
  page.locator(".od-tabs").getByRole("button", { name, exact: true });

/** The artboards as the page draws them, each image by its reference: its address is the page's. */
async function drawn(page: Page): Promise<string[]> {
  const artboards = await page
    .locator(".od-canvas [data-od-id]:not(.od-canvas [data-od-id] *)")
    .evaluateAll((all) => all.map((element) => element.outerHTML));
  return artboards.map((html) =>
    html.replaceAll(/\/sync\/documents\/[^"]+\/images\/([0-9a-f]{64})\?view=[^"&]+/g, "asset://$1"),
  );
}

/** Waits until `count` images of `selector` have come. */
const pictures = (page: Page, selector: string, count = 1) =>
  until(async () => {
    const come = await page.evaluate(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].filter(
        (image) => image.complete && image.naturalWidth > 0,
      ).length`,
    );
    return come === count;
  });

/** The color of the pixel in the middle of `element`, as the page shows it. */
async function colorOf(page: Page, selector: string): Promise<number[]> {
  const box = await page.locator(selector).first().boundingBox();
  if (box === null) throw new Error(`${selector} is not shown.`);
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2, width: 1, height: 1 };
  return [...(decodePng(await page.screenshot({ clip: middle }))?.data.subarray(0, 3) ?? [])];
}

const selection = () => agent.call("get_selection");

test("a hidden browser page keeps its selected design for MCP until the person goes Home", async () => {
  const { first } = await design("card", words("Hello"));
  await design("other", words("Other"));
  const page = await visit();
  await openFromHome(page, "other");
  await layer(page, "Other").last().waitFor();
  const opening = page.waitForEvent("websocket");
  await openFromHome(page, "card");
  const socket = await opening;
  await layer(page, "Hello").last().waitFor();
  await press(page, "Hello");
  const selected = { file: file("card"), nodes: [{ id: first }] };
  await until(async () => {
    const nodes = (await selection()).structuredContent?.nodes;
    return Array.isArray(nodes) && nodes.length === 1;
  });
  expect((await selection()).structuredContent).toMatchObject(selected);

  // Headless Chromium keeps every page visible. Deliver the event of a switch to another app.
  // Wait for the host to acknowledge the change before asking through a different connection.
  const hidden = socket.waitForEvent("framereceived", ({ payload }) => {
    const message = parseSyncServerMessage(JSON.parse(String(payload)));
    return (
      message.ok &&
      message.value.type === "presence" &&
      message.value.views.some((view) => view.self && !view.focused && view.nodeIds.includes(first))
    );
  });
  await page.evaluate(`Object.defineProperty(document, 'visibilityState', {value:'hidden', configurable:true});
    document.dispatchEvent(new Event('visibilitychange'))`);
  await hidden;
  const info = await call<{ tabs: { active: boolean; path: string }[] }>("get_document_info", {});
  expect(info.tabs.find((entry) => entry.active)?.path).toBe(file("card"));
  expect(info).toMatchObject({ document: { path: file("card") } });
  expect((await selection()).structuredContent).toMatchObject(selected);
  await page.evaluate(
    `delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))`,
  );
  await button(page, "Home").click();
  await until(async () => (await selection()).isError === true);
  expect((await selection()).structuredContent).toMatchObject({
    error: { reason: "no-document-open" },
  });
  expect(said).toEqual([]);
}, 60_000);

test("each page has its own tabs and follows what agents change, whatever the others show", async () => {
  const { pageId, board } = await design("card", words("Hello"));
  await design("other", words("Other"));
  const [here, there] = [await visit(), await visit()];
  await openFromHome(there, "other");
  await layer(there, "Other").last().waitFor();
  await openFromHome(here, "card");
  await layer(here, "Hello").last().waitFor();

  // Selected here: the panel says so, and nothing of it reaches the other page.
  await press(here, "Hello");
  await here.getByLabel("Font", { exact: true }).waitFor();
  expect(await there.locator('.od-layer-row[aria-selected="true"]').count()).toBe(0);

  await call("insert_html", { parent: board, html: words("Added live") });
  await layer(here, "Added live").last().waitFor();

  await openFromHome(here, "other");
  await layer(here, "Other").last().waitFor();
  expect(await layer(here, "Hello").count()).toBe(0);
  // The agent goes on in the design it worked in, which no page of the browser shows now.
  await call("insert_html", { parent: board, html: words("Added behind") });
  await call("rename_page", { pageId, name: "Renamed" });
  expect(await there.title()).toBe("other — agentdesign");
  expect(await tab(there, "card").count()).toBe(0);

  await tab(here, "card").click();
  await layer(here, "Added behind").last().waitFor();
  await here.getByText("Renamed").waitFor();
  // What was selected still is.
  expect(await here.locator('.od-layer-row[aria-selected="true"]').textContent()).toBe("Hello");

  // The address and the tabs outlive a reload; Back goes to the design shown before.
  await here.reload();
  await layer(here, "Added behind").last().waitFor();
  expect(await tab(here, "other").count()).toBe(1);
  await tab(here, "other").click();
  await layer(here, "Other").last().waitFor();
  await here.goBack();
  await layer(here, "Hello").last().waitFor();
  expect(said).toEqual([]);
}, 60_000);

/** The fonts a page draws the text of the first element of `selector` with, as Chromium says. */
async function drawnWith(page: Page, selector: string): Promise<unknown[]> {
  const session = await context.newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument");
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
    return fonts.map(({ familyName, isCustomFont }) => [familyName, isCustomFont]);
  } finally {
    await session.detach();
  }
}

test("the interface is in the font the page brings, and its labels on the canvas from the first", async () => {
  await design("card", words("Hello"));
  // Late, as on a slow network: nothing may be drawn in another font meanwhile.
  let asked = 0;
  await context.route("**/renderer.woff2", async (route) => {
    asked++;
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.continue();
  });
  await context.addInitScript(`
    window.labels = [];
    const { fillText } = CanvasRenderingContext2D.prototype;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
      window.labels.push([text, this.font, document.fonts.check(this.font)]);
      return fillText.call(this, text, ...rest);
    };`);
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  await layer(page, "Hello").last().waitFor();
  const labels = () => page.evaluate<[string, string, boolean][]>("window.labels");
  await until(async () => (await labels()).length > 0);
  const shown = await labels();
  expect(shown.map(([text]) => text)).toContain("card board");
  for (const [text, font, loaded] of shown) {
    expect([text, loaded]).toEqual([text, true]);
    expect(font).toMatch(/^(600 )?13px "opendesign UI"/);
  }
  await press(page, "Hello");
  await page.getByLabel("Font", { exact: true }).waitFor();
  for (const selector of [".od-tab-label", ".od-layer-row", ".od-label"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    expect([selector, ...(await drawnWith(page, selector))]).toEqual([selector, ["Geist", true]]);
  }
  // Preloaded, and used from there.
  expect(asked).toBe(1);
  expect(said).toEqual([]);
}, 60_000);

test("a design in Inter is still said to miss it, though the interface is in it", async () => {
  await design("card", words("Hello", "Inter, monospace"));
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  await layer(page, "Hello").last().waitFor();
  await page.waitForLoadState("networkidle");
  // On a computer that has the font, there is nothing to say: its text is not in the page's.
  if ((await drawnWith(page, ".od-canvas p[data-od-id]")).flat().includes("Inter")) return;
  const line = page.locator(".od-message-box li");
  await line.waitFor();
  expect(await line.allTextContents()).toEqual([
    expect.stringMatching(/^The font “Inter” is not .* its text shows in “monospace”/),
  ]);
}, 60_000);

test("images, backgrounds, thumbnails and fonts load by the addresses given to the page alone", async () => {
  const red = sha256(RED);
  const blue = sha256(BLUE);
  const { board } = await design(
    "card",
    `${words("Cached")}<img src="asset://${red}" style="width: 40px; height: 40px">` +
      `<div style="width: 40px; height: 40px; background-image: url(asset://${blue})"></div>`,
  );
  const page = await visit();
  await pictures(page, ".od-home-card img");
  await openFromHome(page, "card");
  await layer(page, "Cached").last().waitFor();
  await pictures(page, ".od-canvas img");
  await page.waitForLoadState("networkidle");
  expect(await colorOf(page, ".od-canvas img")).toEqual([255, 0, 0]);
  expect(await colorOf(page, '.od-canvas [style*="background-image"]')).toEqual([0, 0, 255]);
  expect(
    await page.evaluate("[...document.fonts].map(({ family, status }) => [family, status])"),
  ).toEqual([
    ["opendesign UI", "loaded"],
    ["Redacted", "loaded"],
  ]);
  expect(await page.locator(".od-message-box").count()).toBe(0);

  await page.keyboard.press("Control+K");
  await page.keyboard.type("Image Library");
  await page.keyboard.press("Enter");
  await pictures(page, ".od-library-thumb", 2);
  // An image of the library that no design here uses is not given, to this page either.
  const status = (path: string) =>
    page.evaluate(async (asked) => (await fetch(asked)).status, path);
  expect(await status(`/sync/library/${red}`)).toBe(200);
  expect(await status(`/sync/library/${sha256(PRIVATE)}`)).toBe(404);
  expect(said.splice(0)).toHaveLength(1);

  // The design keeps its own references, in its file and in what is exported.
  const saved = await fs.readFile(file("card"), "utf8");
  expect(saved).toContain(`asset://${red}`);
  const { html } = await call("export_html", { nodeId: board });
  expect(html).toContain(`asset://${red}`);
  for (const text of [saved, html]) expect(text).not.toMatch(/\/sync\/|view=/);

  // Nothing but the server is reached, nor the MCP beside the page: its policy says so.
  for (const target of ["/mcp", "https://example.com/"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    const reached = await page.evaluate(
      (asked) =>
        fetch(asked).then(
          () => true,
          () => false,
        ),
      target,
    );
    expect(reached).toBe(false);
  }
  expect(said.filter((line) => line.includes("Content Security Policy"))).not.toEqual([]);
}, 60_000);

test("a missing font and a missing image are explained, and no longer once they are gone", async () => {
  const lost = `<img src="asset://${LOST}" style="width: 40px; height: 40px">`;
  const { board } = await design("card", words("Fallback", "'Nowhere Sans', Redacted"));
  const { nodeIds } = await call<{ nodeIds: string[] }>("insert_html", {
    parent: board,
    html: lost,
  });
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  const box = page.locator(".od-message-box");
  await box.waitFor();
  expect(await box.locator("li").allTextContents()).toEqual([
    expect.stringMatching(/^The font “Nowhere Sans” is not .* its text shows in “Redacted”/),
    expect.stringMatching(/^An image of “.*” is not in the server's image library/),
  ]);
  await call("delete_nodes", { nodeIds });
  await until(async () => (await box.locator("li").count()) === 1);
  await box.getByLabel("Close").click();
  await call("insert_html", { parent: board, html: words("More") });
  await layer(page, "More").last().waitFor();
  // Read once: a change that leaves it as it is does not say it again.
  await page.waitForTimeout(1000);
  expect(await box.count()).toBe(0);
}, 60_000);

/** The network of the pages: each message takes 75 ms, and what the server says can be held back. */
async function farAway() {
  let links: { close(): unknown }[] | null = [];
  let held: (() => void)[] | null = null;
  await context.routeWebSocket("**/*", (link) => {
    if (links === null) return void link.close();
    links.push(link);
    const host = link.connectToServer();
    link.onMessage((message) => void setTimeout(() => host.send(message), 75));
    host.onMessage((message) => {
      const pass = () => void setTimeout(() => link.send(message), 75);
      if (held === null) pass();
      else held.push(pass);
    });
  });
  return {
    /** From now on the pages hear nothing: what shows is not the server's. */
    hold: () => void (held = []),
    release() {
      for (const pass of held?.splice(0) ?? []) pass();
      held = null;
    },
    cut() {
      const cut = links ?? [];
      links = null;
      held = null;
      for (const link of cut) link.close();
    },
    restore: () => void (links = []),
  };
}

const saved = (name = "card") => fs.readFile(file(name), "utf8");
const savedOnce = (text: string) => async () => (await saved()).split(text).length === 2;
const sharing = (page: Page) => page.locator(".od-sharing");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
/** Ctrl and a click: the deepest layer there, not the artboard it is in. */
async function pick(page: Page, text: string): Promise<{ x: number; y: number }> {
  await page.keyboard.down("Control");
  await press(page, text);
  await page.keyboard.up("Control");
  const { x, y, width, height } = (await layer(page, text).last().boundingBox())!;
  return { x: x + width / 2, y: y + height / 2 };
}
async function drag(page: Page, from: { x: number; y: number }, by: [number, number]) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + by[0], from.y + by[1], { steps: 8 });
}
/** The T tool, then a click in the artboard, near its foot. */
async function newText(page: Page): Promise<void> {
  const box = (await page.locator(".od-canvas [data-od-id]").first().boundingBox())!;
  await page.keyboard.press("t");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 40);
  // Empty, it has no width: not visible, as it is told here.
  await page.locator(".od-text").waitFor({ state: "attached" });
}

const PLACED = `<div style="position: absolute; left: 40px; top: 120px; width: 90px; height: 60px; background-color: #3b82f6">Card</div>`;

test("what a person does shows with no word from the server, and is one step for it", async () => {
  await design("card", words("Hello") + PLACED);
  const network = await farAway();
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  await layer(page, "Hello").last().waitFor();
  const keys = await context.newCDPSession(page);
  const styleOf = (text: string) => layer(page, text).last().getAttribute("style");
  const corner = async () => {
    const { x, y, width, height } = (await layer(page, "Card").last().boundingBox())!;
    return { x: x + width, y: y + height };
  };

  const style = await styleOf("Card");
  const steps: [string, () => Promise<unknown>, () => Promise<boolean>][] = [
    [
      "a new text, typed in at once",
      async () => {
        await newText(page);
        await page.keyboard.type("Typed far away");
        await page.keyboard.press("Escape");
      },
      async () => (await layer(page, "Typed far away").count()) > 0,
    ],
    [
      "a text composed with an input method",
      async () => {
        await newText(page);
        for (const text of ["に", "にほ", "にほん"]) {
          const at = { selectionStart: text.length, selectionEnd: text.length };
          // oxlint-disable-next-line no-await-in-loop -- as it is composed
          await keys.send("Input.imeSetComposition", { text, ...at });
          // oxlint-disable-next-line no-await-in-loop -- as it is composed
          expect(await page.locator(".od-text").textContent()).toBe(text);
        }
        await keys.send("Input.insertText", { text: "日本" });
        await page.keyboard.type("!");
        await page.keyboard.press("Escape");
      },
      async () => (await layer(page, "日本!").count()) > 0,
    ],
    [
      "a copy dragged with Alt",
      async () => {
        const at = await pick(page, "Card");
        await page.keyboard.down("Alt");
        await drag(page, at, [120, 0]);
        await page.mouse.up();
        await page.keyboard.up("Alt");
      },
      // The artboard, the card and its copy.
      async () => (await layer(page, "Card").count()) === 3,
    ],
    [
      "a resize",
      async () => {
        await pick(page, "Card");
        await drag(page, await corner(), [33, 27]);
        await page.mouse.up();
      },
      async () => !(await styleOf("Card"))!.includes("width: 90px"),
    ],
    [
      "a property scrubbed",
      async () => {
        await pick(page, "Card");
        const label = page.locator('.od-panel[data-side="right"] [data-scrub]').first();
        const { x, y } = (await label.boundingBox())!;
        await drag(page, { x: x + 3, y: y + 3 }, [25, 0]);
        await page.mouse.up();
      },
      async () => (await styleOf("Card")) !== style,
    ],
    [
      "a paste",
      async () => {
        await pick(page, "Card");
        await page.evaluate(`(() => {
          const clipboardData = new DataTransfer();
          clipboardData.setData("text/html", "<p>Pasted far away</p>");
          const init = { clipboardData, bubbles: true, cancelable: true };
          document.body.dispatchEvent(new ClipboardEvent("paste", init));
        })()`);
        await layer(page, "Pasted far away").last().waitFor();
      },
      async () => (await layer(page, "Pasted far away").count()) > 0,
    ],
  ];
  for (const [name, act, shows] of steps) {
    // oxlint-disable no-await-in-loop -- one after the other, as a person does
    const before = await saved();
    const canvas = await drawn(page);
    network.hold();
    await act();
    expect({ name, shows: await shows() }).toEqual({ name, shows: true });
    network.release();
    await until(async () => (await saved()) !== before);
    // Everything is answered once this is made: one step takes all of it back.
    await page.keyboard.press("Control+z");
    await until(async () => (await saved()) === before);
    await until(async () => JSON.stringify(await drawn(page)) === JSON.stringify(canvas));
    // oxlint-enable no-await-in-loop
  }
  expect(await page.locator(".od-sharing-row").count()).toBe(0);
  expect(said).toEqual([]);
}, 60_000);

/** An artboard with no width of its own, `width` px wide once laid out. */
const wide = (text: string, width: number) =>
  `<div><p style="margin: 0; width: ${width}px; height: 60px">${text}</p></div>`;

test("artboards a person adds do not overlap when only the canvas tells their width", async () => {
  const { pageId = "" } = await call("create_file", { path: file("card") });
  await call("insert_html", { parent: pageId, html: wide("First", 800) });
  await call("insert_html", {
    parent: pageId,
    html: `<div data-od-name="Holder" style="width: 300px">${wide("Inner one", 700)}${wide("Inner two", 650)}</div>`,
  });
  await design("other", `<img src="asset://${sha256(BANNER)}">`);
  await context.route(/\/sync\/documents\/.*\/images\//, async (route) => {
    await Bun.sleep(1000);
    await route.continue();
  });
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  await layer(page, "First").last().waitFor();

  type Placed = { relations: Record<string, { position?: { x: number } }> };
  /** The space between each artboard and the next, as the file places them and the page draws them. */
  const gaps = async () => {
    const { relations } = JSON.parse(await saved()) as Placed;
    const widths = await page
      .locator(".od-canvas [data-od-id]")
      .evaluateAll((all) =>
        all.map((each) => [
          each.getAttribute("data-od-id") ?? "",
          (each as unknown as { offsetWidth: number }).offsetWidth,
        ]),
      );
    const width = new Map(widths as [string, number][]);
    const boxes = Object.entries(relations)
      .flatMap(([id, { position }]) => (position === undefined ? [] : [{ id, x: position.x }]))
      .toSorted((a, b) => a.x - b.x);
    return boxes
      .slice(1)
      .map(({ x }, i) => x - (boxes[i]?.x ?? 0) - (width.get(boxes[i]?.id ?? "") ?? 0));
  };
  /** Until the page draws the artboards of the file, which is then as `there` says. */
  const settled = (there: (text: string) => boolean) =>
    until(async () => {
      const text = await saved();
      const placed = Object.values((JSON.parse(text) as Placed).relations).filter(
        ({ position }) => position !== undefined,
      );
      return there(text) && (await drawn(page)).length === placed.length;
    });
  const images = page.locator(".od-canvas img");
  /** Whether every image shows: until then, it takes no room. */
  const loaded = () =>
    images.evaluateAll((all) =>
      all.every((each) => (each as unknown as { naturalWidth: number }).naturalWidth > 0),
    );
  /** Does `act`, one step for Undo, which adds `count` artboards. */
  const step = async (count: number, act: () => Promise<unknown>) => {
    const before = await saved();
    const spaces = (await gaps()).length + count;
    await act();
    await settled((text) => text !== before);
    await until(loaded);
    expect(await gaps()).toEqual(Array.from({ length: spaces }, () => 80));
    const after = await saved();
    await page.keyboard.press("Control+z");
    await settled((text) => text === before);
    // Asked again until the page is told that there is something to redo: it comes after the undo.
    await until(async () => {
      await page.keyboard.press("Control+y");
      return (await saved()) === after;
    });
    await settled((text) => text === after);
  };

  await page.keyboard.press("Escape");
  const paste = (html: string) =>
    page.evaluate(
      `((html) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/html", html);
        const init = { clipboardData, bubbles: true, cancelable: true };
        document.body.dispatchEvent(new ClipboardEvent("paste", init));
      })(${JSON.stringify(html)})`,
    );
  await step(2, () => paste(wide("Pasted one", 900) + wide("Pasted two", 500)));
  // As wide as an image that loads long after they are placed.
  const banner = `<img src="asset://${sha256(BANNER)}">`;
  const before = await saved();
  await paste(`<div>${banner}</div>${banner}<div>${banner}</div>`);
  await settled((text) => text !== before);
  expect(await images.count()).toBe(3);
  await until(loaded);
  expect(await gaps()).toEqual(Array.from({ length: 6 }, () => 80));
  const rows = page.locator('.od-layers-tree [role="treeitem"]');
  await step(1, async () => {
    await rows.last().click();
    await page.keyboard.press("Control+k");
    await page.keyboard.type("Duplicate");
    await page.keyboard.press("Enter");
  });
  // Out of their frame, onto the page, dragged in the layers.
  await step(2, async () => {
    const holder = rows.filter({ hasText: "Holder" });
    await holder.click();
    await page.keyboard.press("ArrowRight");
    const inner = page.locator('.od-layers-tree [role="treeitem"][aria-level="2"]');
    await inner.first().click();
    await inner.last().click({ modifiers: ["Shift"] });
    const from = (await inner.first().boundingBox())!;
    const to = (await holder.boundingBox())!;
    await page.mouse.move(from.x + 60, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 60, to.y + 1, { steps: 6 });
    await page.mouse.up();
  });
  expect(said).toEqual([]);
}, 60_000);

test("during a gesture an agent reads what was there, and its write waits; Escape leaves nothing", async () => {
  const { board } = await design("card", words("Hello") + PLACED);
  await farAway();
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  await layer(page, "Hello").last().waitFor();
  const before = await saved();
  const at = await pick(page, "Card");
  await drag(page, at, [60, 0]);
  // The server knows of the gesture by now.
  await page.waitForTimeout(500);
  let written = false;
  const writing = call("insert_html", { parent: board, html: words("Waited") }).then(
    () => (written = true),
  );
  const { html } = await call("export_html", { nodeId: board });
  expect(html).toContain("left: 40px");
  await page.waitForTimeout(500);
  expect(written).toBe(false);
  expect(await saved()).toBe(before);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await writing;
  await layer(page, "Waited").last().waitFor();
  const after = await saved();
  expect(after).toContain('"left": "40px"');
  // What the person did not do is not in the history: there is nothing of theirs to undo.
  expect(await layer(page, "Card").last().getAttribute("style")).toContain("left: 40px");
}, 60_000);

test("notes an agent replaces while a person writes them: both show until the person chooses", async () => {
  await design("card", words("Hello"));
  await call("set_notes", { text: "Calm." });
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  const field = page.getByRole("textbox", { name: "Project notes" });
  await field.waitFor();
  expect(await field.inputValue()).toBe("Calm.");
  await field.fill("Calm, for nurses.");
  await call("set_notes", { text: "Loud." });
  const theirs = page.getByRole("textbox", { name: "The notes as they are now" });
  await theirs.waitFor();
  expect(await theirs.inputValue()).toBe("Loud.");
  expect(await field.inputValue()).toBe("Calm, for nurses.");
  await field.press("Escape");
  await page.waitForTimeout(500);
  expect(await call("get_notes", {})).toMatchObject({ notes: "Loud." });
  await page.getByRole("button", { name: "Keep mine" }).click();
  await until(savedOnce("Calm, for nurses."));
  expect(await call("get_notes", {})).toMatchObject({ notes: "Calm, for nurses." });
  expect(await theirs.count()).toBe(0);
  // Written by the agent with the field untouched: it follows, though it has the keys.
  await call("set_notes", { text: "Calm, for nurses.\nNo red." });
  await until(async () => (await field.inputValue()) === "Calm, for nurses.\nNo red.");
}, 60_000);

test("a link cut around a commit makes it once; a text someone else changed is kept aside", async () => {
  const { first } = await design("card", words("Hello"));
  const network = await farAway();
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  await layer(page, "Hello").last().waitFor();

  // Made by the server, whose answer is lost.
  await newText(page);
  await page.keyboard.type("Exactly once");
  network.hold();
  await page.keyboard.press("Escape");
  await until(savedOnce("Exactly once"));
  network.cut();
  await page.getByText("The link to the server is down").waitFor();
  // Typed meanwhile, over what is known here, and sent once it is back.
  await pick(page, "Exactly once");
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.type(", and more");
  await page.keyboard.press("Escape");
  network.restore();
  await until(savedOnce("Exactly once, and more"));
  expect(await layer(page, "Exactly once").count()).toBe(2);

  await page.getByText("The link to the server is down").waitFor({ state: "hidden" });
  network.cut();
  await page.getByText("The link to the server is down").waitFor();
  await pick(page, "Hello");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("The person's");
  await page.keyboard.press("Escape");
  await call("set_text", { nodeId: first, text: "The agent's" });
  network.restore();
  await sharing(page).getByText("both changed “The agent's”").waitFor();
  await layer(page, "The agent's").last().waitFor();
  const choice = page.locator(".od-layer-card");
  await choice.waitFor();
  expect(await choice.textContent()).toContain("The person's");
  await page.waitForTimeout(500);
  expect(await saved()).not.toContain("The person's");
  // Right under the text both changed, wherever the camera takes it.
  const isUnder = async () => {
    const [text, card] = [
      await layer(page, "The agent's").last().boundingBox(),
      await choice.boundingBox(),
    ];
    return text !== null && card !== null && Math.abs(card.y - text.y - text.height - 10) <= 1;
  };
  await until(isUnder);
  await page.mouse.move(700, 300);
  await page.mouse.wheel(0, 40);
  await until(isUnder);
  await button(page, "Show both").press("Enter");
  await page.keyboard.press("Enter");
  await until(savedOnce("The person's"));
  expect(await page.locator(".od-sharing-row").count()).toBe(0);
  expect(await choice.isVisible()).toBe(false);
  // One change of theirs, which one undo takes back.
  await page.keyboard.press("Control+z");
  await until(savedOnce("The agent's"));
}, 60_000);

test("a text changed on a board an agent deleted meanwhile: kept, it comes back with the board", async () => {
  const { board } = await design("card", words("Hello"));
  const network = await farAway();
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  await layer(page, "Hello").last().waitFor();
  network.cut();
  await page.getByText("The link to the server is down").waitFor();
  await pick(page, "Hello");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Mine");
  await page.keyboard.press("Escape");
  await call("delete_nodes", { nodeIds: [board] });
  network.restore();
  await sharing(page)
    .getByText("deleted “card board”, with “Hello” in it, which you changed.")
    .waitFor();
  expect(await layer(page, "Hello").count()).toBe(0);
  await sharing(page).getByRole("button", { name: "Keep mine" }).click();
  await until(savedOnce("Mine"));
  await layer(page, "Mine").last().waitFor();
  expect(await saved()).toContain('"card board"');
  expect(await page.locator(".od-sharing-row").count()).toBe(0);
}, 60_000);

test("a field still being typed survives another page taking over", async () => {
  await design("card", words("Hello"));
  const address = `#${encodeURIComponent(file("card"))}`;
  const here = await visit(address);
  await layer(here, "Hello").last().waitFor();
  const there = await visit(address);
  await button(there, "Edit here").waitFor();
  await here.bringToFront();
  await pick(here, "Hello");
  const width = here.getByRole("textbox", { name: "width", exact: true });
  await width.fill("353px");
  await width.press("Enter");
  await until(savedOnce("353px"));
  await width.fill("361px");
  await button(there, "Edit here").click();
  await sharing(here).getByText("361px").waitFor();
  expect(await saved()).not.toContain("361px");
  await button(here, "Discard").click();
  expect(await sharing(here).textContent()).not.toContain("361px");
  expect(await saved()).toContain("353px");
  expect(said).toEqual([]);
}, 60_000);

test("one page edits at a time: another takes over, and what was being typed is kept", async () => {
  await design("card", words("Hello"));
  await farAway();
  const address = `#${encodeURIComponent(file("card"))}`;
  const here = await visit(address);
  await layer(here, "Hello").last().waitFor();
  const there = await visit(address);
  await layer(there, "Hello").last().waitFor();
  await sharing(there).getByText("Another view is editing this design").waitFor();
  const before = await saved();
  await press(there, "Hello");
  await there.keyboard.press("Delete");
  expect(await button(there, "Text Tool").count()).toBe(0);

  await here.bringToFront();
  await newText(here);
  await here.keyboard.type("Half way");
  await button(there, "Edit here").click();
  await sharing(here).getByText("Another view took over").waitFor();
  expect(await sharing(here).textContent()).toContain("Half way");
  expect(await layer(here, "Half way").count()).toBe(0);
  expect(await saved()).toBe(before);

  await newText(there);
  await there.keyboard.type("From there");
  await there.keyboard.press("Escape");
  await layer(here, "From there").last().waitFor();
  await button(here, "Edit here").click();
  await button(here, "Make it again").click();
  await layer(there, "Half way").last().waitFor();
  await until(savedOnce("Half way"));
  await sharing(there).getByText("Another view is editing this design").waitFor();
  expect(said).toEqual([]);
}, 60_000);

test("a page that missed changes, or a restart of the server, shows what the host has", async () => {
  const picture = `<img src="asset://${sha256(RED)}" style="width: 40px; height: 40px">`;
  const { board } = await design("card", words("Hello") + picture);
  const address = `#${encodeURIComponent(file("card"))}`;
  /** The links of the pages, for the test to cut: `null` once none is let through. */
  let links: { close(): unknown }[] | null = [];
  await context.routeWebSocket("**/*", (link) => {
    if (links === null) return void link.close();
    links.push(link);
    link.connectToServer();
  });
  const page = await visit(address);
  await layer(page, "Hello").last().waitFor();
  await press(page, "Hello");

  const same = async () => {
    const fresh = await visit(address);
    await layer(fresh, "Hello").last().waitFor();
    const [seen, host] = [await drawn(page), await drawn(fresh)];
    expect(host.join("")).toContain(`src="asset://${sha256(RED)}"`);
    await fresh.close();
    expect(seen).toEqual(host);
  };
  const cut = links;
  links = null;
  for (const link of cut) link.close();
  await page.getByText("The link to the server is down").waitFor();
  await call("insert_html", { parent: board, html: words("Missed") });
  await call("set_styles", { nodeIds: [board], style: "background-color: #eeeeee" });
  expect(await layer(page, "Missed").count()).toBe(0);
  links = [];
  await layer(page, "Missed").last().waitFor();
  await same();

  // Killed, and started again on what it saved: another opening, read whole.
  const port = server.url.port;
  await agent.close();
  server.child.kill("SIGKILL");
  await server.child.exited;
  await page.getByText("The link to the server is down").waitFor();
  server = await start(port);
  agent = await connectAgent(server.url.href, "smoke");
  await call("open_file", { path: file("card") });
  await call("insert_html", { parent: board, html: words("After") });
  await layer(page, "After").last().waitFor();
  expect(await page.locator(".od-notice:visible").count()).toBe(0);
  expect(await page.locator('.od-layer-row[aria-selected="true"]').textContent()).toBe("Hello");
  await same();
  await pictures(page, ".od-canvas img");
}, 60_000);

test("what was first shown while the link was down comes once it is back", async () => {
  const [red, blue] = [sha256(RED), sha256(BLUE)];
  await design("card", words("Hello"));
  // Written by hand: valid CSS, not as the app writes it.
  const { board } = await design(
    "other",
    `${words("Other")}<img src="asset://${red}" style="width: 40px; height: 40px">` +
      `<div style="width: 40px; height: 40px; background-image: url(asset://${blue})"></div>`,
  );
  const text = await fs.readFile(file("other"), "utf8");
  const byHand = text.replaceAll(/url\(([^)]*asset:[^)]*)\)/g, "URL( $1 )");
  expect(byHand).not.toBe(text);
  await fs.writeFile(file("other"), byHand);
  await call("open_file", { path: file("other") });
  let links: { close(): unknown }[] | null = [];
  await context.routeWebSocket("**/*", (link) => {
    if (links === null) return void link.close();
    links.push(link);
    link.connectToServer();
  });
  const page = await visit(`#${encodeURIComponent(file("other"))}`);
  await openFromHome(page, "card");
  await layer(page, "Hello").last().waitFor();
  await page.reload();
  await layer(page, "Hello").last().waitFor();
  await page.waitForLoadState("networkidle");
  // Nothing of it was drawn since the reload, and the cache of the browser may not help either.
  const session = await context.newCDPSession(page);
  await session.send("Network.clearBrowserCache");
  const cut = links;
  links = null;
  for (const link of cut) link.close();
  await page.getByText("The link to the server is down").waitFor();
  await tab(page, "other").click();
  await page.locator(".od-canvas img[data-od-missing]").waitFor();
  links = [];
  await pictures(page, ".od-canvas img");
  await until(async () => {
    const color = await colorOf(page, '.od-canvas [style*="background-image"]');
    return color.join() === "0,0,255";
  });
  expect(await colorOf(page, ".od-canvas img")).toEqual([255, 0, 0]);
  expect((await call("export_html", { nodeId: board })).html).toContain(`asset://${blue}`);
}, 60_000);

test("a downloaded font whose file is damaged is explained", async () => {
  const name = (await fs.readdir(join(base, "fonts"))).find((one) => one.length === 64)!;
  await fs.writeFile(join(base, "fonts", name), "damaged");
  await design("card", words("Hello"));
  const page = await visit(`#${encodeURIComponent(file("card"))}`);
  const line = page.locator(".od-message-box li");
  await line.waitFor();
  expect(await line.allTextContents()).toEqual([
    expect.stringMatching(/^The file of the font “Redacted” did not load .* in “monospace”/),
  ]);
}, 60_000);

test("a resolved comment's work is undone from its thread in the browser, and it is asked again", async () => {
  const { board, first } = await design("card", words("Hello"));
  const page = await visit();
  await openFromHome(page, "card");
  await layer(page, "Hello").last().waitFor();
  await page.keyboard.press("c");
  await press(page, "Hello");
  await page.locator(".od-comment-field").fill("Darker?");
  await page.keyboard.press("Enter");
  const thread = async () => {
    const { comments } = await call<{
      comments: { id: string; resolved: boolean; replies: unknown[] }[];
    }>("get_comments", {});
    return comments[0]!;
  };
  await until(
    async () => (await call<{ comments: unknown[] }>("get_comments", {})).comments.length === 1,
  );
  const { id } = await thread();
  const color = async () => {
    const styles = `getComputedStyle(document.querySelector('.od-canvas [data-od-id="${board}"]'))`;
    return await page.evaluate(`${styles}.backgroundColor`);
  };
  const before = await color();
  await call("set_styles", {
    nodeIds: [board],
    style: "background-color: #0000ff",
    forComment: id,
  });
  await call("set_styles", { nodeIds: [first], style: "color: #ff0000" });
  await call("reply_to_comment", { commentId: id, text: "Done" });
  await call("resolve_comment", { commentId: id });
  await until(async () => (await color()) === "rgb(0, 0, 255)");
  await page.locator(".od-comment-undo").click();
  await page.getByRole("button", { name: "Reopen comment" }).waitFor();
  expect(await color()).toBe(before);
  // The rest of the agent's work is there still.
  const text = `getComputedStyle(document.querySelector('.od-canvas [data-od-id="${first}"]')).color`;
  expect(await page.evaluate(text)).toBe("rgb(255, 0, 0)");
  const { replies } = await thread();
  // By keyboard: the offer has the keys.
  await page.keyboard.press("Enter");
  await until(async () => !(await thread()).resolved);
  expect((await thread()).replies).toEqual(replies);
  expect(said).toEqual([]);
});

test("what an agent did behind another tab is said once back, moves nothing, and is gone through there", async () => {
  const { first, pageId } = await design("card", words("Hello"));
  await design("other", words("Other"));
  const page = await visit();
  await openFromHome(page, "card");
  await layer(page, "Hello").last().waitFor();
  await press(page, "Hello");
  await page.keyboard.press("c");
  await press(page, "Hello");
  await page.locator(".od-comment-field").fill("Wider?");
  await page.keyboard.press("Enter");
  let commentId = "";
  await until(async () => {
    const { comments } = await call<{ comments: { id: string }[] }>("get_comments", {
      file: file("card"),
    });
    commentId = comments[0]?.id ?? "";
    return commentId !== "";
  });
  await page.keyboard.press("Escape");
  await press(page, "Hello");
  const where = () => layer(page, "Hello").last().boundingBox();
  // At rest: a fit may still be going on.
  let before = await where();
  await until(async () => {
    const now = await where();
    const same = JSON.stringify(now) === JSON.stringify(before);
    before = now;
    return same;
  });
  await openFromHome(page, "other");
  await layer(page, "Other").last().waitFor();

  await call("set_styles", {
    file: file("card"),
    nodeIds: [first],
    style: "color: red",
  });
  const far = await call("create_artboard", {
    file: file("card"),
    pageId,
    name: "Far",
    width: 400,
    height: 300,
  });
  await call("resolve_comment", { file: file("card"), commentId });
  await tab(page, "card").click();
  const card = page.getByRole("region", { name: "Since you last looked" });
  await card.getByText("smoke changed 2 boards and resolved 1 comment.").waitFor();
  expect(await where()).toEqual(before);
  expect((await selection()).structuredContent).toMatchObject({ nodes: [{ id: first }] });

  // By the keyboard: the keys stay in it as its buttons change.
  await card.getByRole("button", { name: "Review changes" }).press("Enter");
  await card.getByText("1 of 3").waitFor();
  await until(async () => {
    const nodes = (await selection()).structuredContent?.nodes as { id: string }[];
    return nodes[0]?.id === far.nodeId;
  });
  const focused = () => page.evaluate("document.activeElement?.textContent") as Promise<string>;
  expect(await focused()).toBe("Next");
  await page.keyboard.press("Enter");
  await card.getByText("2 of 3").waitFor();
  await page.keyboard.press("Enter");
  await card.getByText("“Wider?”").waitFor();
  await card.getByRole("button", { name: "Back to my view" }).press("Enter");
  await until(async () => JSON.stringify(await where()) === JSON.stringify(before));
  expect((await selection()).structuredContent).toMatchObject({ nodes: [{ id: first }] });
  await card.getByRole("button", { name: "Dismiss" }).click();
  await card.waitFor({ state: "detached" });
  expect(said).toEqual([]);
}, 60_000);
