// The font checks of the smoke test: the one permission the editor's page has, the CSP's font
// sources, and a Google Fonts family a style names: downloaded in the background from a local
// stand-in for the font server (run by `scripts/smoke.ts`), waited for by captures, used on the
// canvas and in a screenshot, and, in a second app started on the same cache with that stand-in
// gone, still used. Opening a file downloads the Google families it uses too.

import { getPages } from "@opendesign/core";
import { BrowserWindow, type WebContents } from "electron";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { RENDER_CONTENT_SECURITY_POLICY } from "@opendesign/server";
import { CONTENT_SECURITY_POLICY } from "../../src/renderer-protocol.ts";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  assertSceneMatches,
  check,
  execute,
  live,
  menuAction,
  newFile,
  openedDocument,
  openFile,
  snapshot,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { connect, output } from "./mcp.ts";
import { FONT_FACES, LOCAL_FONTS, NODE_RECTS } from "./scripts.ts";

/** The family the stand-in serves: in the catalog the app ships, one regular face. */
export const FAMILY = "Redacted";
/** A family of the catalog only an opened file uses, in an icon: the stand-in serves it too. */
const OPENED = "Nunito";
/** A family of the catalog picked in the properties panel (`properties.ts`): served too. */
export const PICKED = "Karla";
/** A family of the catalog the stand-in does not serve, written once it is gone. */
const OFFLINE = "Lora";
/** A family no computer has: its text shows the fallback font. */
const MISSING = "Opendesign Missing Sans";
const TEXT = "Hello fonts";
/** How far apart two widths may be and still be the same layout. */
const SAME_PX = 0.5;
/** How far apart the font's width and the fallback's must be for the font to be the one shown. */
const DIFFERENT_PX = 5;

type Agent = Awaited<ReturnType<typeof connect>>;
type Written = { nodeIds: string[]; diagnostics: { reason: string; family?: string }[] };
type Measured = { nodes: { id: string; box: { width: number } }[] };

/** A flex row holding one text in `family`: the text's box is as wide as its glyphs. */
function textIn(family: string, name: string): string {
  return (
    `<div style="display: flex"><p data-od-name="${name}" style="font-family: '${family}', ` +
    `serif; font-size: 40px; margin: 0">${TEXT}</p></div>`
  );
}

/**
 * An icon with the same text in `family`, as a design tool exports one.
 */
function iconIn(family: string, name: string): string {
  return (
    `<svg data-od-name="${name}" width="600" height="50" viewBox="0 0 600 50" fill="none">` +
    `<text fill="black" xml:space="preserve" style="white-space: pre" font-family="${family}, serif" ` +
    `font-size="40"><tspan x="0" y="40">${TEXT}</tspan></text></svg>`
  );
}

/** The width of the text of icon `id` on the canvas, at 100%. */
const iconTextWidth = (id: string) =>
  `document.querySelector('[data-od-id="${id}"] text').getComputedTextLength()`;

/** The node named `name` in the open document. */
async function nodeNamed(running: RunningApp, name: string): Promise<string> {
  const doc = await openedDocument(running);
  const id = Object.keys(doc.nodes).find((each) => doc.nodes[each]?.name === name);
  assert(id !== undefined, `no node named ${name}`);
  return id;
}

/** The widths of nodes `ids` as the render window lays them out (`get_computed_styles`). */
async function renderWidths(agent: Agent, ids: readonly string[]): Promise<number[]> {
  const measured = output<Measured>(
    await agent.call("get_computed_styles", { nodeIds: ids, properties: ["font-family"] }),
  );
  return ids.map((id) => measured.nodes.find((node) => node.id === id)?.box.width ?? -1);
}

/**
 * Waits until the canvas has loaded the family's face, then reads the widths of nodes `ids` there,
 * at 100%.
 */
async function canvasWidths(running: RunningApp, ids: readonly string[]): Promise<number[]> {
  const contents = live(() => running.page);
  await actualSize(running);
  await waitFor("the canvas to load the font", async () => {
    const faces = (await contents.executeJavaScript(FONT_FACES)) as {
      family: string;
      status: string;
    }[];
    return faces.some((face) => face.family === FAMILY && face.status === "loaded")
      ? true
      : undefined;
  });
  const rects = (await contents.executeJavaScript(NODE_RECTS)) as Record<string, number[]>;
  return ids.map((id) => rects[id]?.[2] ?? -1);
}

/**
 * Checks that the text in `FAMILY` is laid out with it on the canvas and in the render window (the
 * same width in both, far from the fallback's), and in a screenshot (its image as wide).
 */
async function assertFontUsed(running: RunningApp, agent: Agent): Promise<void> {
  const ids = [await nodeNamed(running, "In font"), await nodeNamed(running, "In fallback")];
  const [font = 0, fallback = 0] = await renderWidths(agent, ids);
  assert(
    Math.abs(font - fallback) > DIFFERENT_PX,
    "the render window shows the text in the fallback font",
    { font, fallback },
  );
  const [canvasFont = 0, canvasFallback = 0] = await canvasWidths(running, ids);
  assert(
    Math.abs(canvasFont - font) <= SAME_PX && Math.abs(canvasFallback - fallback) <= SAME_PX,
    "the canvas and the render window lay the text out differently",
    { canvas: [canvasFont, canvasFallback], render: [font, fallback] },
  );
  const shot = output<{ width: number }>(
    await agent.call("screenshot", { nodeId: ids[0], scale: 1 }),
  );
  assert(Math.abs(shot.width - font) <= 1, "the screenshot is not as wide as the text", {
    shot: shot.width,
    font,
  });
}

/** What the interface's font is called: in the stylesheet, and in its own file. */
const INTERFACE = { family: "opendesign UI", file: "Geist" };

/**
 * The editor's elements that hold a text or take one, by class, in another font than the
 * interface's. The fields of code are in a monospace one, and the font picker shows each font.
 */
const OTHER_FONTS = `(() => {
  const camera = document.querySelector(".od-camera");
  const holds = (element) =>
    element.matches("input, textarea, select") ||
    [...element.childNodes].some((node) => node.nodeType === 3 && node.data.trim() !== "");
  const shown = [...document.body.querySelectorAll("*")].filter(
    (element) => !(camera?.contains(element) ?? false) && holds(element),
  );
  const family = (element) => getComputedStyle(element).fontFamily;
  return {
    shown: shown.length,
    others: shown
      .filter((one) => !/^("${INTERFACE.family}"|ui-monospace)/.test(family(one)))
      .map((one) => [one.className || one.localName, family(one)]),
  };
})()`;

/** Checks that `contents` draws all of its interface in the font the app ships. */
async function assertInterfaceFont(contents: WebContents, selector: string): Promise<void> {
  const { shown, others } = (await contents.executeJavaScript(OTHER_FONTS)) as {
    shown: number;
    others: unknown[];
  };
  assert(shown > 0, "the interface shows no text");
  assertEqual(others, [], "what is in another font");
  // What Chromium drew with, not what the style asks for.
  const cdp = contents.debugger;
  cdp.attach("1.3");
  try {
    await cdp.sendCommand("DOM.enable");
    await cdp.sendCommand("CSS.enable");
    const { root } = await cdp.sendCommand("DOM.getDocument");
    const { nodeId } = await cdp.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    const { fonts } = (await cdp.sendCommand("CSS.getPlatformFontsForNode", { nodeId })) as {
      fonts: { familyName: string; isCustomFont: boolean }[];
    };
    assertEqual(
      fonts.map(({ familyName, isCustomFont }) => [familyName, isCustomFont]),
      [[INTERFACE.file, true]],
      `the fonts ${selector} is drawn with`,
    );
  } finally {
    cdp.detach();
  }
}

/** The main run: permissions, CSP, then a family downloaded once and used. */
export async function fontChecks(
  running: RunningApp,
  folder: string,
  fontsDir: string,
  otherPage: string,
): Promise<void> {
  const contents = live(() => running.page);

  await check("the CSPs have the app's own sources and nothing else", async () => {
    assertEqual(
      CONTENT_SECURITY_POLICY,
      "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
        "img-src 'self' data:; font-src 'self'; connect-src 'self'",
      "the editor's CSP",
    );
    assertEqual(
      RENDER_CONTENT_SECURITY_POLICY,
      "default-src 'none'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src asset:; " +
        "font-src 'self'",
      "the render window's CSP",
    );
  });

  await check(
    "the window's own page alone may list the installed fonts, and the server gets them",
    async () => {
      const own = (await running.window.webContents.executeJavaScript(LOCAL_FONTS)) as Record<
        string,
        unknown
      >;
      assertEqual(own.state, "granted", "the window's permission");
      assert(typeof own.faces === "number", "the window could not list the fonts", own);
      // It lists them once for every document: their pages need no permission.
      assert(await newFile(running, join(folder, "permissions.opendesign")), "create failed");
      const tab = (await contents.executeJavaScript(LOCAL_FONTS)) as Record<string, unknown>;
      assertEqual(tab.state, "denied", "a document's permission");
      const listed = await running.link.now?.client.act("font-families", {});
      assert((listed?.installed.length ?? 0) > 0, "no installed font reached the server", listed);
      // Another page of the same session, another origin: refused.
      const other = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      try {
        // A secure context (a loopback address), so `queryLocalFonts` runs there and asks for the
        // permission: a `data:` page has no `queryLocalFonts`, and would pass whatever was granted.
        await other.loadURL(otherPage);
        const elsewhere = (await other.webContents.executeJavaScript(LOCAL_FONTS)) as Record<
          string,
          unknown
        >;
        assertEqual(elsewhere.state, "denied", "another page's permission");
        // Refused, Chromium's `queryLocalFonts` lists nothing rather than throwing. Without a user
        // gesture it asks the check handler alone, never the request handler.
        assertEqual(elsewhere.faces, 0, "the installed fonts another page listed");
      } finally {
        other.destroy();
      }
    },
  );

  await check("the interface is drawn in the font the app ships, its labels too", async () => {
    assert(await newFile(running, join(folder, "interface.opendesign")), "create failed");
    await openedDocument(running);
    await assertInterfaceFont(running.window.webContents, ".od-tab-label");
    await assertInterfaceFont(contents, ".od-panel-heading");
    // An artboard, selected: the canvas has a label to draw, that of its size the last.
    await execute(running, "createPage", { name: "Interface" });
    const pageId = getPages(await openedDocument(running))[0];
    await execute(running, "createArtboard", { pageId, name: "Board", width: 200, height: 200 });
    menuAction("select-all");
    const font = await waitFor("the labels of the canvas to have their font", async () => {
      const set = (await contents.executeJavaScript(
        `document.querySelector(".od-hud").getContext("2d").font`,
      )) as string;
      // A canvas nothing was written on yet has a font of its own.
      return set === "10px sans-serif" ? undefined : set;
    });
    assert(font.includes(INTERFACE.family), "the labels are in another font", font);
  });

  await check(
    "a Google family a style names is downloaded in the background, and captures wait for it",
    async () => {
      const path = join(folder, "fonts.opendesign");
      assert(await newFile(running, path), "create failed");
      await openedDocument(running);
      const { server } = running;
      assert(server.running, "the MCP server is off");
      const agent = await connect(server.url, "font-agent");
      try {
        const { pageId } = output<{ pageId: string }>(
          await agent.call("create_page", { name: "Fonts" }),
        );
        const { nodeId: board } = output<{ nodeId: string }>(
          await agent.call("create_artboard", { pageId, name: "Board", width: 800, height: 400 }),
        );
        const inserted = output<Written>(
          await agent.call("insert_html", {
            parent: board,
            html: textIn(MISSING, "In font") + textIn(MISSING, "In fallback"),
          }),
        );
        assertEqual(
          inserted.diagnostics.map(({ reason, family }) => ({ reason, family })),
          [{ reason: "missing-font", family: MISSING }],
          "the diagnostics of a family that is nowhere",
        );
        const styled = output<Written>(
          await agent.call("set_styles", {
            nodeIds: [await nodeNamed(running, "In font")],
            declarations: [{ property: "font-family", value: `'${FAMILY}', serif` }],
          }),
        );
        assertEqual(
          styled.diagnostics.map(({ reason, family }) => ({ reason, family })),
          [{ reason: "font-downloading", family: FAMILY }],
          "the diagnostics of a Google family being downloaded",
        );
        // At once: the stand-in answers late, so the render window has to wait for the download.
        await assertFontUsed(running, agent);
        const again = output<{ family: string; downloaded: boolean }>(
          await agent.call("add_google_font", { family: FAMILY.toLowerCase() }),
        );
        assertEqual(
          again,
          { family: FAMILY, faces: [{ weight: 400, style: "normal" }], downloaded: false },
          "added again",
        );
        const files = (await readdir(fontsDir)).filter((name) => /^[0-9a-f]{64}$/.test(name));
        assertEqual(files.length, 1, "font files in the cache");
        const listed = output<{ cached: unknown; google: unknown }>(
          await agent.call("list_fonts", { query: FAMILY }),
        );
        assertEqual(listed.cached, [], "cached families `google` does not list");
        assertEqual(
          listed.google,
          [
            { family: FAMILY, faces: "400", cached: true },
            {
              family: `${FAMILY} Script`,
              faces: "300,400,700",
              cached: false,
            },
          ],
          "the Google families listed, from the catalog",
        );
        await running.inside.fontsSettled();
      } finally {
        await agent.close();
      }
    },
  );

  await check("the text of an icon is drawn with the family it names (#7)", async () => {
    const { server } = running;
    assert(server.running, "the MCP server is off");
    const agent = await connect(server.url, "svg-font-agent");
    try {
      const inserted = output<Written>(
        await agent.call("insert_html", {
          parent: await nodeNamed(running, "Board"),
          html: iconIn(FAMILY, "Icon in font") + iconIn(`'${MISSING}'`, "Icon in fallback"),
        }),
      );
      assertEqual(
        inserted.diagnostics.map(({ reason, family }) => ({ reason, family })),
        [{ reason: "missing-font", family: MISSING }],
        "the diagnostics of the icons",
      );
      const [font = "", fallback = ""] = inserted.nodeIds;
      const doc = await openedDocument(running);
      assertSceneMatches(doc, await snapshot(running), getPages(doc)[0] as string);
      const texts = [await nodeNamed(running, "In font"), await nodeNamed(running, "In fallback")];
      const expected = await canvasWidths(running, texts);
      const widths = (await contents.executeJavaScript(
        `[${iconTextWidth(font)}, ${iconTextWidth(fallback)}]`,
      )) as number[];
      assert(
        widths.every((width, i) => Math.abs(width - (expected[i] as number)) <= SAME_PX),
        "an icon's text is not as wide as a paragraph's in the same font",
        { widths, expected },
      );
      // In the render window too: the icon in the font is not the picture of the one without it.
      const pictures = await Promise.all(
        [font, fallback].map(async (nodeId) => {
          const shot = await agent.call("screenshot", { nodeId, scale: 1 });
          return JSON.stringify(shot.content);
        }),
      );
      assert(pictures[0] !== pictures[1], "a screenshot shows the icon in the fallback font");
    } finally {
      await agent.close();
    }
  });

  await check("opening a file downloads the Google families it uses", async () => {
    const path = join(folder, "opened-fonts.opendesign");
    await writeDocument(path, (exec) => {
      const { pageId } = exec("createPage", { name: "Fonts" });
      const { nodeId: board } = exec("createArtboard", {
        pageId,
        name: "Board",
        width: 800,
        height: 400,
      });
      exec("insertHtml", { parent: board, html: iconIn(OPENED, "In opened") });
    });
    assert((await running.inside.font(OPENED)) === null, "the family was cached already");
    assert(await openFile(running, path), "open failed");
    await openedDocument(running);
    await waitFor("the opened file's family to be downloaded", async () =>
      (await running.inside.font(OPENED)) === null ? undefined : true,
    );
    await running.inside.fontsSettled();
  });
}

/**
 * The second app: the same font cache, the stand-in for the font server gone. The family is still
 * listed, shown on the canvas and in screenshots; another one cannot be downloaded; lint names the
 * family that is nowhere.
 */
export async function offlineFontChecks(running: RunningApp): Promise<void> {
  await check("after a restart with the network off, the cached family is still used", async () => {
    const doc = await openedDocument(running);
    assert(getPages(doc).length === 1, "the document did not open");
    const { server } = running;
    assert(server.running, "the MCP server is off");
    const agent = await connect(server.url, "offline-font-agent");
    try {
      const listed = output<{ cached: { family: string }[] }>(await agent.call("list_fonts"));
      assertEqual(
        listed.cached.map(({ family }) => family),
        [PICKED, FAMILY, OPENED],
        "cached families",
      );
      const board = await nodeNamed(running, "Board");
      // A Google family written with the network off: the write says it is on its way, or already
      // missing when its download failed first (it fails at once with the stand-in gone), and lint,
      // which waits for it, finds it missing.
      const offline = output<Written>(
        await agent.call("insert_html", { parent: board, html: textIn(OFFLINE, "In offline") }),
      );
      assertEqual(
        offline.diagnostics.map(({ family }) => family),
        [OFFLINE],
        "the diagnostics of a Google family written offline",
      );
      assert(
        ["font-downloading", "missing-font"].includes(offline.diagnostics[0]?.reason ?? ""),
        "the diagnostic of a Google family written offline",
        offline.diagnostics,
      );
      const failed = await agent.call("add_google_font", { family: "Lora" });
      assert(failed.isError === true, "a family was downloaded with the network off", failed);
      await assertFontUsed(running, agent);
      const lint = output<{ findings: { rule: string; data: { family?: string } }[] }>(
        await agent.call("lint", { nodeId: board, rules: ["missing-font"] }),
      );
      assertEqual(
        lint.findings.map(({ rule, data }) => [rule, data.family]),
        [
          ["missing-font", MISSING],
          ["missing-font", OFFLINE],
        ],
        "lint's findings",
      );
    } finally {
      await agent.close();
    }
  });
}

/** Writes the document the second app opens: the same texts, on one artboard. */
export async function writeFontDocument(path: string): Promise<void> {
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Fonts" });
    const { nodeId: board } = exec("createArtboard", {
      pageId,
      name: "Board",
      width: 800,
      height: 400,
    });
    exec("insertHtml", {
      parent: board,
      html: textIn(FAMILY, "In font") + textIn(MISSING, "In fallback"),
    });
  });
}
