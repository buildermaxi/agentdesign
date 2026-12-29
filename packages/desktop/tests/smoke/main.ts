// The smoke test, in real Electron: `bun run smoke`. A test-only entry that starts the app through
// `startApp`, the function the real entry uses, drives it through the main process's functions and
// its MCP server, and reads the renderer with `executeJavaScript` on the constant scripts of
// `scripts.ts`. With `--port-taken=<port>`, it instead checks an app whose MCP port another process
// (`scripts/smoke.ts`) already holds, and which says why there with `--why=<text>`; with
// `--joins=<port> --folder=<folder>`, one that joins the `agentdesign serve` it started there; with
// `--remote=<run> --port=<port> --folder=<folder>`, one on a server of another machine. Google
// Fonts families come from `--font-server=<origin>`, a local stand-in `scripts/smoke.ts` runs, into the cache `--fonts-dir=<folder>`; with
// `--fonts-offline=<folder>`, it checks an app started on that cache once the stand-in is gone.
// With `--only=<group>,<group>`, the main run is that of these groups of checks alone.

import {
  createDocument,
  exportHtml,
  getChildren,
  getDescendants,
  getPages,
  importHtml,
  type NodeId,
  nodeNameIn,
  openDocument,
  SCHEMA_VERSION,
  serializeDocument,
} from "@opendesign/core";
import { MIXED_CONTENT_FIXTURES, SVG_ICONS } from "@opendesign/core/testing";
import { defaultAssetsFolder, type HostIdentity } from "@opendesign/server";
import { app, BrowserWindow, Menu, nativeTheme } from "electron";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COPY_MCP_URL_ITEM } from "../../src/app.ts";
import {
  CONTENT_SECURITY_POLICY,
  DOCUMENT_URL,
  RENDERER_ORIGIN,
} from "../../src/renderer-protocol.ts";
import { type RunningApp, startApp } from "../driver.ts";
import {
  actualSize,
  AGENT,
  assert,
  assertEqual,
  assertSceneMatches,
  type Box,
  check,
  closeAll,
  execute,
  inBlockFlow,
  live,
  menuAction,
  merged,
  newFile,
  openedDocument,
  openFile,
  results,
  sameBox,
  skipChecks,
  snapshot,
  typed,
  waitFor,
  waitForCamera,
  writeDocument,
} from "./harness.ts";
import { browserChecks } from "./browser.ts";
import { agentsChecks, agentsOffChecks } from "./agents.ts";
import { appearanceChecks } from "./appearance.ts";
import { lintChecks } from "./checks.ts";
import { cssChecks } from "./css.ts";
import { commentChecks } from "./comments.ts";
import { editorChecks } from "./editor.ts";
import { fileChecks, pickPath } from "./files.ts";
import { frontChecks } from "./front-checks.ts";
import { keepInFront, paintWhenCovered } from "./front.ts";
import { gestureChecks } from "./gestures.ts";
import { tabChecks } from "./tabs.ts";
import { textChecks } from "./text.ts";
import { toolChecks } from "./tools.ts";
import { panelChecks } from "./panels.ts";
import { paletteChecks } from "./palette.ts";
import { propertyChecks } from "./properties.ts";
import { imageChecks } from "./images.ts";
import { libraryChecks } from "./library.ts";
import { hostTraceChecks } from "./host-trace.ts";
import {
  leaveRemote,
  leftBehind,
  prepareRemote,
  returnToRemote,
  startAgain,
  startRemote,
  TEST_VAULT,
} from "./remote.ts";
import { joinedChecks, serverChecks } from "./server.ts";
import { homeAfterMissingFile, homeChecks } from "./home.ts";
import { settingsChecks } from "./settings.ts";
import { fontChecks, offlineFontChecks, writeFontDocument } from "./fonts.ts";
import { connect, isPortFree, mcpChecks, output } from "./mcp.ts";
import { renderChecks } from "./render.ts";
import { checkLayout } from "../culling-check.ts";
import {
  BLANK_BOXES,
  BLANK_CONVERTED,
  BLANK_SVG_BOXES,
  BLANK_TEXT_BOXES,
  cspProbes,
  ESCAPE_ATTEMPTS,
  PAGE_GLOBALS,
  SCENE_BOXES,
  SCENE_CONVERTED_VALUES,
  SCENE_IMAGES,
  SCENE_SVG_BOXES,
  SCENE_TEXT_BOXES,
  NEXT_FRAMES,
  SVG_CENTERS,
  SVG_LEFTOVERS,
} from "./scripts.ts";

/** `dist/`, where this file is bundled as `smoke.mjs`. */
const DIST = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(DIST, "../packages/desktop/tests/fixtures/sample.opendesign");
/** The real icons `core` imports with zero diagnostics: one folder per set. */
const ICONS = join(DIST, "../packages/core/tests/fixtures/icons");
/** The reference screens of the CSS subset, each imported with zero diagnostics by `core`. */
const SCREENS = join(DIST, "../packages/core/tests/fixtures/screens");
/** The image the smoke test's HTTP endpoint serves: 64×48. */
const PHOTO = join(DIST, "../packages/core/tests/fixtures/images/photo.png");
/** An image no design of the smoke test uses: "Delete unused" deletes it. */
const EXTRA_IMAGE = join(DIST, "../packages/core/tests/fixtures/images/image.gif");
/** The record of the shared trace on the memory host. */
const HOST_TRACE = join(DIST, "../packages/mcp/tests/fixtures/host-trace.json");
/** An image the library does not hold. */
const MISSING_ASSET = `asset://${"0f".repeat(32)}`;

/** The value of switch `--<name>=<value>`, or `undefined`. */
function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

/** The groups of checks of `--only=<name>,<name>`, or every one of them. */
const wanted = (name: string): boolean => argument("only")?.split(",").includes(name) ?? true;
const group = async (name: string, checks: () => Promise<void>): Promise<void> => {
  if (wanted(name)) await checks();
};

/**
 * Home's folders inside the smoke test's `folder` (#166): the projects folder, its record, the
 * thumbnails and a stand-in for the system's Trash. The real ones are never touched.
 */
function homeOptions(folder: string) {
  const trashDir = join(folder, "trash");
  return {
    projectsDir: join(folder, "projects"),
    projectsRecord: join(folder, "projects.json"),
    thumbnailsDir: join(folder, "thumbnails"),
    async trashItem(path: string) {
      await mkdir(trashDir, { recursive: true });
      await rename(path, join(trashDir, path.split("/").pop() ?? "trashed"));
    },
    trashDir,
  };
}

function withoutTrash<T extends { trashDir: string }>(options: T): Omit<T, "trashDir"> {
  const { trashDir: _trashDir, ...rest } = options;
  return rest;
}

/** Where the app downloads Google Fonts families from: the stand-in, or nowhere when absent. */
function googleFonts(): { cssUrl: string; fileOrigins: string[] } {
  const origin = argument("font-server") ?? "http://127.0.0.1:1";
  return { cssUrl: `${origin}/css2`, fileOrigins: [origin] };
}

/** Runs `script` in a blank page holding `body`, in the same Chromium, then closes the page. */
async function measureAlone<T>(body: string, script: string): Promise<T> {
  const window = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return (await window.webContents.executeJavaScript(script)) as T;
  } finally {
    window.destroy();
  }
}

/**
 * HTML where a text-level tag converted to `span` is a node of its own, not a range of a text: named
 * in a sentence, then with a box (#121).
 */
function convertedFixture(tag: string): string {
  // An `abbr` is underlined only with a `title`, which the import drops.
  const title = tag === "abbr" ? ` title="${tag}"` : "";
  return (
    `<p>Before <${tag} data-od-name="${tag}"${title}>the ${tag} text</${tag}> after it, long ` +
    `enough to wrap onto a second line.</p>` +
    `<p><${tag} data-od-name="${tag}-box" style="padding: 2px 4px">${tag}</${tag}></p>`
  );
}

/** Every committed icon's markup, as written in its file, by `<set>/<file>`. */
function readIcons(): [string, string][] {
  const icons: [string, string][] = [];
  const sets = readdirSync(ICONS, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const set of sets.map((entry) => entry.name).toSorted()) {
    for (const file of readdirSync(join(ICONS, set)).toSorted()) {
      if (file.endsWith(".svg")) {
        icons.push([`${set}/${file}`, readFileSync(join(ICONS, set, file), "utf8").trim()]);
      }
    }
  }
  return icons;
}

/** The color of the window's pixel at `[x, y]` (DIP), as `[red, green, blue]`. */
async function pixelAt(running: RunningApp, [x, y]: readonly number[]): Promise<number[]> {
  await running.page.executeJavaScript(NEXT_FRAMES);
  const image = await running.page.capturePage({
    x: x as number,
    y: y as number,
    width: 1,
    height: 1,
  });
  // A copy of the raw bitmap: BGRA.
  const [blue, green, red] = image.toBitmap();
  return [red as number, green as number, blue as number];
}

/** An icon named `name`: a square filled with `currentColor`, with `extra` root attributes. */
function square(name: string, extra: string): string {
  return `<svg data-od-name="${name}" ${extra} viewBox="0 0 16 16"><rect width="16" height="16" fill="currentColor"/></svg>`;
}

/** The center of each Svg node of the scene, in the window's coordinates, by node ID. */
async function svgCenters(running: RunningApp): Promise<Record<string, number[]>> {
  return (await running.page.executeJavaScript(SVG_CENTERS)) as Record<string, number[]>;
}

async function run(): Promise<void> {
  // Synchronous until `startApp`: it must run before the app is ready.
  // Its real path: the app resolves links, and the checks compare the paths it reports.
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "opendesign-smoke-")));
  const samplePath = join(folder, "sample.opendesign");
  copyFileSync(FIXTURE, samplePath);
  // A library of its own: the smoke test never touches the real one. So is the font cache.
  const assetsDir = join(folder, "assets");
  const fontsDir = argument("fonts-dir") ?? join(folder, "fonts");
  const { trashDir, ...home } = homeOptions(folder);
  const running = await startApp({
    distDir: DIST,
    file: samplePath,
    assetsDir,
    fontsDir,
    ...home,
    googleFonts: googleFonts(),
    // A free port: the default one may be held by an agentdesign the developer has open.
    mcpPort: 0,
    largerThanScreen: true,
    // No dialog: a bundle goes next to its design, and an extracted design whose name is taken
    // gets another next to it.
    chooseBundlePath: async (suggested) => suggested,
    chooseDesignPath: async (suggested) =>
      suggested.replace(/\.opendesign$/, " (bundle).opendesign"),
    chooseFilePath: pickPath,
  });
  keepInFront(running);
  // Whatever the system's appearance: checks read the colors of the light one.
  nativeTheme.themeSource = "light";
  const contents = live(() => running.page);
  const original = await readFile(samplePath, "utf8");

  // The file given at the start opens on its own.
  await openedDocument(running);

  try {
    skipChecks(!wanted("start"));
    await check(
      "the window is sandboxed, context-isolated, without Node, at run time",
      async () => {
        const globals = (await contents.executeJavaScript(PAGE_GLOBALS)) as Record<string, unknown>;
        // `contextBridge` only works with context isolation: the bridge being there proves it is on.
        assertEqual(
          globals,
          {
            require: "undefined",
            process: "undefined",
            module: "undefined",
            Buffer: "undefined",
            bridge: "object",
            bridgeKeys: ["onMessage", "pathForFile", "send"],
          },
          "page globals",
        );
        const pid = contents.getOSProcessId();
        if (process.platform === "linux") {
          // Chromium's sandbox puts every renderer under a seccomp-bpf filter (mode 2).
          const status = await readFile(`/proc/${pid}/status`, "utf8");
          assert(/^Seccomp:\s+2$/m.test(status), "the renderer is not under seccomp-bpf", status);
        } else {
          const metric = app.getAppMetrics().find((entry) => entry.pid === pid);
          assert(metric?.sandboxed === true, "the renderer process is not sandboxed", metric);
        }
      },
    );

    await check("the fixture's scene matches the document", async () => {
      const doc = await openedDocument(running);
      const scene = await snapshot(running);
      const [first] = getPages(doc);
      assert(first !== undefined, "the fixture has no page");
      assertSceneMatches(doc, scene, first);
      assertEqual(
        scene.pages,
        getPages(doc).map((id) => ({ name: doc.pages[id]?.name, current: id === first })),
        "page list",
      );
      assertEqual(running.window.getTitle(), "sample.opendesign — agentdesign", "window title");
    });

    await check(
      "a command over IPC changes the DOM, then the acknowledged file equals the document",
      async () => {
        const doc = await openedDocument(running);
        const heading = Object.keys(doc.nodes).find((id) => doc.nodes[id]?.tag === "h1");
        assert(heading !== undefined, "the fixture has no h1");
        await execute(running, "setStyles", {
          nodeIds: [heading],
          declarations: [{ property: "color", value: "#ff0000" }],
        });
        const scene = await snapshot(running);
        const element = scene.nodes.find((node) => node.id === heading);
        assert(element?.style?.includes("color: #ff0000"), "the h1 is not red", element);
        const flushed = await running.controller.flush();
        assert(flushed.ok, "the save failed", flushed);
        const after = await openedDocument(running);
        assertSceneMatches(after, scene, getPages(after)[0] as string);
        assertEqual(await readFile(samplePath, "utf8"), serializeDocument(after), "file on disk");
      },
    );

    await check(
      "the schema 1 fixture was migrated to 12, and backed up before its first write",
      async () => {
        assertEqual(JSON.parse(original).schema, 1, "the fixture's schema");
        assertEqual(SCHEMA_VERSION, 12, "this build's schema");
        assertEqual(
          JSON.parse(await readFile(samplePath, "utf8")).schema,
          SCHEMA_VERSION,
          "schema on disk",
        );
        assertEqual(
          await readFile(`${samplePath}.schema-1.bak`, "utf8"),
          original,
          "the backup holds the original",
        );
      },
    );

    await check("undo restores the DOM and the file", async () => {
      const undone = await running.controller.undo();
      assert(undone.ok, "undo failed", undone);
      const flushed = await running.controller.flush();
      assert(flushed.ok, "the save failed", flushed);
      const doc = await openedDocument(running);
      const reopened = openDocument(original);
      assert(reopened.ok, "the fixture does not open");
      assertEqual(
        serializeDocument(doc),
        serializeDocument(reopened.document),
        "document after undo",
      );
      assertSceneMatches(doc, await snapshot(running), getPages(doc)[0] as string);
      assertEqual(await readFile(samplePath, "utf8"), serializeDocument(doc), "file on disk");
    });

    await check(
      "an invalid file shows its reason in the window and leaves its tab out",
      async () => {
        const broken = join(folder, "broken.opendesign");
        await writeFile(broken, "{ not json");
        assert(await closeAll(running), "close was refused");
        assert(!(await running.tabs.open(broken)), "the broken file opened");
        const scene = await waitFor("the failure to show", async () => {
          const shot = await snapshot(running);
          return shot.status !== null ? shot : undefined;
        });
        assert(scene.status?.includes("unreadable-json") === true, "no reason shown", scene.status);
        // On Home, where the human was before.
        assert(scene.empty && scene.nodes.length === 0, "a document is still shown", scene);
        assertEqual(running.tabs.list().length, 0, "tabs left");
      },
    );

    await check(
      "from an empty document, a new page then an artboard show up with no page switch",
      async () => {
        const path = join(folder, "new.opendesign");
        assert(await newFile(running, path), "create failed");
        const empty = await openedDocument(running);
        assertEqual(
          serializeDocument(empty),
          serializeDocument(createDocument()),
          "the new document",
        );
        const { pageId } = await execute(running, "createPage", { name: "Home" });
        const { nodeId } = await execute(running, "createArtboard", {
          pageId,
          name: "Desktop",
          width: 1440,
          height: 900,
        });
        const scene = await snapshot(running);
        assertEqual(scene.pages, [{ name: "Home", current: true }], "page list");
        assertEqual(
          scene.nodes.map((node) => node.id),
          [nodeId],
          "artboard shown",
        );
        await running.controller.flush();
        assertEqual(
          await readFile(path, "utf8"),
          serializeDocument(await openedDocument(running)),
          "file on disk",
        );
      },
    );

    await check(
      "geometry: each box relative to its artboard is the same as in the exported HTML alone",
      async () => {
        const path = join(folder, "geometry.opendesign");
        const doc = await writeDocument(path, (exec) => {
          const { pageId } = exec("createPage", { name: "Geometry" });
          const first = exec("createArtboard", { pageId, name: "A", width: 390, height: 300 })
            .nodeId as string;
          exec("insertHtml", {
            parent: first,
            html:
              `<div style="width: 50%; height: 25%; background-color: #ff0000"></div>` +
              `<div style="position: relative; padding: 10px; height: 60px">` +
              `<div style="position: absolute; top: 5px; right: 10px; width: 40px; height: 20px"></div>` +
              `<p style="margin: 0">Text in a relative box that wraps over a few lines, maybe.</p></div>` +
              `<div style="width: 600px; height: 40px; background-color: #00ff00">Overflowing</div>` +
              `<div style="display: flex; column-gap: 8px; padding: 4px">` +
              `<div style="flex-grow: 1; height: 10px"></div><div style="flex-grow: 2; height: 10px"></div></div>`,
          });
          const second = exec("createArtboard", { pageId, name: "B", width: 200, height: 200 })
            .nodeId as string;
          exec("setStyles", {
            nodeIds: [second],
            declarations: [
              { property: "position", value: "relative" },
              { property: "overflow", value: "hidden" },
            ],
          });
          exec("insertHtml", {
            parent: second,
            html:
              `<div style="position: absolute; left: 20px; bottom: 10px; width: 30%; height: 50%"></div>` +
              `<div style="height: 400px; width: 120%"><span>Clipped</span></div>`,
          });
          // A sized Image between two frames, its source missing from the library.
          const third = exec("createArtboard", { pageId, name: "C", width: 300, height: 200 })
            .nodeId as string;
          exec("insertHtml", {
            parent: third,
            html:
              `<div style="height: 30px; background-color: #0000ff"></div>` +
              `<img src="${MISSING_ASSET}" style="width: 120px; height: 80px; margin-left: 10px; ` +
              `object-fit: cover">` +
              `<div style="height: 20px; background-color: #ff00ff"></div>` +
              // Two sized images in a flex row too narrow for them: they shrink as in the export.
              `<div style="display: flex; column-gap: 8px; width: 150px">` +
              `<img src="${MISSING_ASSET}" style="width: 100px; height: 60px">` +
              `<img src="${MISSING_ASSET}" style="width: 100px; height: 60px"></div>`,
          });
        });
        assert(await openFile(running, path), "open was refused");
        await actualSize(running);
        // Measured once the missing image is marked, so the placeholder's styles apply.
        const images = (await contents.executeJavaScript(SCENE_IMAGES)) as { missing: boolean }[];
        assert(
          images.length === 3 && images.every((image) => image.missing),
          "the images are not all marked",
          images,
        );
        const scene = (await contents.executeJavaScript(SCENE_BOXES)) as Record<
          string,
          { size: number[]; boxes: Record<string, Box> }
        >;
        const [pageId] = getPages(doc);
        const boards = getChildren(doc, pageId as string);
        assertEqual(Object.keys(scene).toSorted(), boards.toSorted(), "artboards in the scene");
        const alone = await Promise.all(
          boards.map((board) => {
            const exported = exportHtml(doc, board);
            assert(exported.ok, "export failed");
            return measureAlone<{ size: number[]; boxes: Box[] }>(exported.html, BLANK_BOXES);
          }),
        );
        boards.forEach((board, index) => {
          const { size, boxes } = alone[index] as { size: number[]; boxes: Box[] };
          const inScene = scene[board];
          assert(inScene !== undefined, `artboard ${board} not in the scene`);
          assert(sameBox(inScene.size, size), `size of artboard ${board}`, {
            scene: inScene.size,
            alone: size,
          });
          const order: NodeId[] = [];
          const stack = getChildren(doc, board).toReversed();
          for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
            order.push(id);
            stack.push(...getChildren(doc, id).toReversed());
          }
          assert(order.length > 0, `artboard ${board} is empty`);
          assertEqual(boxes.length, order.length, `element count of artboard ${board}`);
          order.forEach((id, i) => {
            const a = inScene.boxes[id];
            const b = boxes[i];
            assert(
              a !== undefined && b !== undefined && sameBox(a, b),
              `box of ${id} in ${board}`,
              { scene: a, alone: b },
            );
          });
        });
        // The first Image keeps its size and sits between the two frames, image missing or not.
        const imageId = Object.keys(doc.nodes).find(
          (id) => doc.nodes[id]?.type === "Image" && doc.nodes[id].styles.width === "120px",
        );
        assert(imageId !== undefined, "no Image in the geometry document");
        const imageBoard = boards.find((board) => getChildren(doc, board).includes(imageId));
        const imageBox = scene[imageBoard as string]?.boxes[imageId];
        assert(imageBox !== undefined && sameBox(imageBox, [10, 30, 120, 80]), "the Image's box", {
          imageBox,
        });
      },
    );

    await check("a missing image shows the placeholder and makes no network request", async () => {
      const path = join(folder, "images.opendesign");
      // A hash of its own: the tab of the check before builds its scene again as it closes, and may
      // ask for its own missing image while the requests are recorded here (#55).
      const hash = "0d".repeat(32);
      const missing = `asset://${hash}`;
      await writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "Images" });
        const board = exec("createArtboard", { pageId, name: "A", width: 300, height: 200 })
          .nodeId as string;
        exec("insertHtml", {
          parent: board,
          // Sized in both dimensions, in one, in none: each must show the placeholder.
          html:
            `<img data-od-name="both" src="${missing}" style="width: 100px; height: 60px">` +
            `<img data-od-name="width" src="${missing}" style="width: 100px">` +
            `<img data-od-name="none" src="${missing}">`,
        });
      });
      const requests: string[] = [];
      const { webRequest } = contents.session;
      webRequest.onBeforeRequest((details, callback) => {
        const file = new URL(details.url).pathname.split("/").at(-1);
        if (!details.url.startsWith(`${RENDERER_ORIGIN}/`) || file === hash) {
          requests.push(details.url);
        }
        callback({});
      });
      try {
        assert(await openFile(running, path), "open was refused");
        const doc = await openedDocument(running);
        await actualSize(running);
        assertSceneMatches(doc, await snapshot(running), getPages(doc)[0] as string);
        const images = (await contents.executeJavaScript(SCENE_IMAGES)) as {
          id: string;
          missing: boolean;
          outlineStyle: string;
          content: string;
          size: number[];
        }[];
        const sizes: Record<string, number[]> = {
          both: [100, 60],
          width: [24, 24],
          none: [24, 24],
        };
        assertEqual(images.length, 3, "images in the scene");
        for (const image of images) {
          const name = doc.nodes[image.id]?.name as string;
          assert(image.missing, `${name}: not marked missing`, image);
          assertEqual(image.outlineStyle, "dashed", `${name}: the placeholder's outline`);
          // Sized in both dimensions, the placeholder only paints; otherwise it is an image.
          const replaced = image.content.startsWith('url("data:image/svg+xml');
          assertEqual(replaced, name !== "both", `${name}: the placeholder is an image`);
          assert(sameBox(image.size, sizes[name] ?? []), `${name}: the placeholder's box`, image);
        }
        // The only request is the images' lookup in the library (Chromium makes it once for one
        // URL), which answers 404 for an image it does not hold: no network request.
        const made = [...new Set(requests)];
        assert(
          made.length === 1 && made[0]?.startsWith(`${RENDERER_ORIGIN}/sync/`) === true,
          "requests made",
          made,
        );
      } finally {
        webRequest.onBeforeRequest(null);
      }
    });

    await check(
      "whitespace: text boxes of mixed-content fixtures match the original HTML",
      async () => {
        const width = 400;
        const fixtures = Object.entries(MIXED_CONTENT_FIXTURES).filter(
          ([, html]) =>
            importHtml(html, { modes: ["default"], items: {} }).diagnostics.length === 0,
        );
        assert(fixtures.length >= 5, "too few fixtures import with no diagnostic", fixtures);
        // A sentence with a bold word, a paragraph with a line break: one Text each (#72).
        for (const name of ["boldWord", "lineBreak"]) {
          assert(
            fixtures.some(([one]) => one === name),
            `fixture ${name} imports with a diagnostic`,
          );
        }
        const boards = new Map<string, string>();
        const path = join(folder, "whitespace.opendesign");
        await writeDocument(path, (exec) => {
          const { pageId } = exec("createPage", { name: "Whitespace" });
          for (const [name, html] of fixtures) {
            const board = exec("createArtboard", { pageId, name, width, height: 200 })
              .nodeId as string;
            inBlockFlow(exec, board);
            exec("insertHtml", { parent: board, html });
            boards.set(name, board);
          }
        });
        assert(await openFile(running, path), "open was refused");
        await actualSize(running);
        const scene = (await contents.executeJavaScript(SCENE_TEXT_BOXES)) as Record<string, Box[]>;
        const originals = await Promise.all(
          fixtures.map(([, html]) =>
            measureAlone<Box[]>(`<div style="width: ${width}px">${html}</div>`, BLANK_TEXT_BOXES),
          ),
        );
        const mismatches: unknown[] = [];
        fixtures.forEach(([name, html], index) => {
          // Line by line: one Text holds what the HTML wrote as several text nodes (#72).
          const fromHtml = merged(originals[index] ?? []);
          const inScene = merged(scene[boards.get(name) as string] ?? []);
          assert(fromHtml.length > 0, `fixture ${name} shows no text`);
          const same =
            fromHtml.length === inScene.length &&
            fromHtml.every((box, i) => sameBox(box, inScene[i] as Box));
          if (!same) mismatches.push({ name, html, original: fromHtml, scene: inScene });
        });
        assertEqual(mismatches, [], "fixtures whose text boxes differ");
      },
    );

    await check(
      "culling: on the fixtures, each node in view has the same box culled as not (#67)",
      async () => {
        // The page is small: culled anyway (from 0 nodes), whole, at 100% then at fit.
        const at100 = await checkLayout(contents, "100%", 0);
        menuAction("zoom-to-fit");
        await waitForCamera(running, "fitted");
        const atFit = await checkLayout(contents, "fit", 0);
        assert(at100 > 0 && atFit > at100, "too few nodes compared", { at100, atFit });
      },
    );

    await check(
      "converted tags: each text-level tag read as a span node has the boxes and styles of the original HTML",
      async () => {
        const width = 400;
        // Every tag converted to `span` but `q`, whose quotes are lost (#121).
        const tags = ["b", "strong", "i", "em", "u", "s", "small", "code", "kbd", "mark"];
        tags.push("sub", "sup", "abbr", "cite", "time");
        for (const tag of tags) {
          const { diagnostics } = importHtml(convertedFixture(tag), {
            modes: ["default"],
            items: {},
          });
          // Both elements are converted; an `abbr`'s `title` is dropped.
          const expected = [["converted-element", tag]];
          if (tag === "abbr") expected.push(["unsupported-attribute", tag]);
          expected.push(["converted-element", tag]);
          assertEqual(
            diagnostics.map(({ reason, tag: written }) => [reason, written]),
            expected,
            `the diagnostics of ${tag}`,
          );
        }
        const boards = new Map<string, string>();
        const path = join(folder, "converted.opendesign");
        const doc = await writeDocument(path, (exec) => {
          const { pageId } = exec("createPage", { name: "Converted" });
          for (const tag of tags) {
            const board = exec("createArtboard", { pageId, name: tag, width, height: 200 })
              .nodeId as string;
            inBlockFlow(exec, board);
            exec("insertHtml", { parent: board, html: convertedFixture(tag) });
            boards.set(tag, board);
          }
        });
        assert(await openFile(running, path), "open was refused");
        await actualSize(running);
        const sceneText = (await contents.executeJavaScript(SCENE_TEXT_BOXES)) as Record<
          string,
          Box[]
        >;
        const scene = (await contents.executeJavaScript(SCENE_BOXES)) as Record<
          string,
          { boxes: Record<string, Box> }
        >;
        const values = (await contents.executeJavaScript(SCENE_CONVERTED_VALUES)) as Record<
          string,
          string[]
        >;
        type Named = Record<string, { box: Box; values: string[] }>;
        const originals = await Promise.all(
          tags.map((tag) =>
            measureAlone<{ text: Box[]; named: Named }>(
              `<div style="width: ${width}px">${convertedFixture(tag)}</div>`,
              BLANK_CONVERTED,
            ),
          ),
        );
        const mismatches: unknown[] = [];
        tags.forEach((tag, index) => {
          const board = boards.get(tag) as string;
          const { text, named } = originals[index] as { text: Box[]; named: Named };
          const fromHtml = merged(text);
          const inScene = merged(sceneText[board] ?? []);
          assert(fromHtml.length > 2, `${tag} shows too few lines`, fromHtml);
          const sameText =
            fromHtml.length === inScene.length &&
            fromHtml.every((box, i) => sameBox(box, inScene[i] as Box));
          if (!sameText) mismatches.push({ tag, original: fromHtml, scene: inScene });
          for (const name of [tag, `${tag}-box`]) {
            const id = getDescendants(doc, board).find((node) => doc.nodes[node]?.name === name);
            const box = id === undefined ? undefined : scene[board]?.boxes[id];
            const fromTag = named[name];
            if (box === undefined || fromTag === undefined || !sameBox(box, fromTag.box)) {
              mismatches.push({ tag, name, original: fromTag?.box, scene: box });
            }
            // What paints and does not move a box (an underline, a highlight) is compared too.
            const computed = id === undefined ? undefined : values[id];
            if (JSON.stringify(computed) !== JSON.stringify(fromTag?.values)) {
              mismatches.push({ tag, name, original: fromTag?.values, scene: computed });
            }
          }
        });
        assertEqual(mismatches, [], "converted tags whose boxes or styles differ");
      },
    );

    await check(
      "real icons: each Svg renders with the same boxes as its original markup alone",
      async () => {
        const icons = readIcons();
        assert(icons.length >= 20, "too few icons", icons.length);
        const width = 400;
        // Each in a sized box: an icon with only a `viewBox` takes the width it is given.
        const html = icons
          .map(([, markup]) => `<div style="width: 48px; height: 48px">${markup}</div>`)
          .join("");
        let board = "";
        const path = join(folder, "icons.opendesign");
        await writeDocument(path, (exec) => {
          const { pageId } = exec("createPage", { name: "Icons" });
          board = exec("createArtboard", {
            pageId,
            name: "Icons",
            width,
            height: 48 * icons.length,
          }).nodeId as string;
          const inserted = exec("insertHtml", { parent: board, html }) as unknown as {
            diagnostics: unknown[];
          };
          assertEqual(inserted.diagnostics, [], "diagnostics of the icons");
        });
        assert(await openFile(running, path), "open was refused");
        const doc = await openedDocument(running);
        await actualSize(running);
        assertSceneMatches(doc, await snapshot(running), getPages(doc)[0] as string);
        // `null` for an element that renders nothing (`defs`, a `clipPath`'s content).
        const scene = (await contents.executeJavaScript(SCENE_SVG_BOXES)) as Record<
          string,
          (Box | null)[][]
        >;
        const alone = await measureAlone<(Box | null)[][]>(
          `<div style="width: ${width}px">${html}</div>`,
          BLANK_SVG_BOXES,
        );
        const inScene = scene[board] ?? [];
        assertEqual(inScene.length, icons.length, "Svg nodes in the scene");
        assertEqual(alone.length, icons.length, "svg elements in the original");
        const mismatches: unknown[] = [];
        icons.forEach(([name], index) => {
          const a = inScene[index] ?? [];
          const b = alone[index] ?? [];
          const same =
            a.length === b.length &&
            a.every((box, i) => {
              const other = b[i] ?? null;
              return box === null || other === null ? box === other : sameBox(box, other);
            });
          if (!same) mismatches.push({ name, scene: a, original: b });
        });
        assertEqual(mismatches, [], "icons whose boxes differ");
      },
    );

    await check(
      "svg paint: `color` reaches currentColor; scoped IDs keep hidden copies and reused IDs apart",
      async () => {
        const path = join(folder, "paint.opendesign");
        const names: Record<string, string> = {};
        await writeDocument(path, (exec) => {
          const { pageId } = exec("createPage", { name: "Paint" });
          const board = exec("createArtboard", { pageId, name: "Paint", width: 300, height: 60 })
            .nodeId as string;
          exec("insertHtml", {
            parent: board,
            html:
              `<div style="display: flex; column-gap: 10px; padding: 10px">` +
              square("color", `style="width: 30px; height: 30px; color: #ff0000"`) +
              // The hidden copy comes first: with page-global IDs, `url(#g)` would reach its gradient.
              SVG_ICONS.gradient.replace(
                "<svg",
                `<svg data-od-name="hidden copy" data-od-hidden="true"`,
              ) +
              SVG_ICONS.gradient.replace("<svg", `<svg data-od-name="visible copy"`) +
              SVG_ICONS.sameId.replace("<svg", `<svg data-od-name="same id"`) +
              SVG_ICONS.dangling.replace(
                "<svg",
                `<svg data-od-name="dangling" style="width: 20px; height: 20px"`,
              ) +
              `</div>`,
          });
        });
        assert(await openFile(running, path), "open was refused");
        const doc = await openedDocument(running);
        for (const id of Object.keys(doc.nodes)) names[nodeNameIn(doc, id)] = id;
        assertSceneMatches(doc, await snapshot(running), getPages(doc)[0] as string);
        const centerOf = async (name: string) => {
          const center = (await svgCenters(running))[names[name] as string];
          assert(center !== undefined, `${name} is not in the scene`);
          return center;
        };
        /**
         * Waits for the center of the icon `at`, or the point `at`, to have the color `expected`. A
         * busy machine may capture the frame before the change that was just made (#59).
         */
        const colorIs = async (
          at: string | readonly number[],
          expected: readonly number[],
          what: string,
        ) => {
          let last: number[] = [];
          try {
            await waitFor(what, async () => {
              last = [];
              last = await pixelAt(running, typeof at === "string" ? await centerOf(at) : at);
              return last.join() === expected.join() ? true : undefined;
            });
          } catch (error) {
            // The last try gave no color: why, rather than the color of one before.
            if (last.length === 0) throw error;
            assertEqual(last, expected, what);
          }
        };
        const RED = [255, 0, 0];
        const BLUE = [0, 0, 255];
        await colorIs("color", RED, "the icon's color before");
        await execute(running, "setStyles", {
          nodeIds: [names.color],
          declarations: [{ property: "color", value: "#00ff00" }],
        });
        await colorIs("color", [0, 255, 0], "the icon's color after `color` changed");
        await colorIs("visible copy", RED, "the visible copy of a hidden icon");
        await colorIs("same id", BLUE, "an icon that reuses another's ID");
        await colorIs("dangling", RED, "an icon with references to nothing");
        const place = await centerOf("visible copy");
        await execute(running, "setNodeProps", { nodeIds: [names["visible copy"]], hidden: true });
        // Seen before the other copy takes this place, in the same color: its own is then what shows.
        await colorIs(place, BLUE, "the next icon, in the place of the copy just hidden");
        await execute(running, "setNodeProps", { nodeIds: [names["hidden copy"]], hidden: false });
        await colorIs("hidden copy", RED, "the copy shown once the other is hidden");
      },
    );

    await check(
      "svg symbol, pattern, filters and style: each paints, with the same boxes as its markup alone",
      async () => {
        // Each a square painted only through what it tests: a sanitizer that dropped it paints none.
        const expected: Record<string, number[]> = {
          symbol: [255, 0, 0],
          pattern: [0, 0, 255],
          filter: [0, 255, 0],
          styled: [255, 0, 255],
          dropShadow: [255, 255, 0],
        };
        const names = Object.keys(expected) as (keyof typeof expected & keyof typeof SVG_ICONS)[];
        const width = 400;
        const html = names
          .map(
            (name) =>
              `<div style="width: 48px; height: 48px">` +
              `${SVG_ICONS[name].replace("<svg", `<svg data-od-name="${name}"`)}</div>`,
          )
          .join("");
        let board = "";
        const path = join(folder, "svg-features.opendesign");
        await writeDocument(path, (exec) => {
          const { pageId } = exec("createPage", { name: "Features" });
          board = exec("createArtboard", {
            pageId,
            name: "Features",
            width,
            height: 48 * names.length,
          }).nodeId as string;
          const inserted = exec("insertHtml", { parent: board, html }) as unknown as {
            diagnostics: unknown[];
          };
          assertEqual(inserted.diagnostics, [], "diagnostics of the icons");
        });
        assert(await openFile(running, path), "open was refused");
        const doc = await openedDocument(running);
        assertSceneMatches(doc, await snapshot(running), getPages(doc)[0] as string);
        const ids: Record<string, string> = {};
        for (const id of Object.keys(doc.nodes)) ids[nodeNameIn(doc, id)] = id;
        const centers = await svgCenters(running);
        const colors = await Promise.all(
          names.map((name) => {
            const center = centers[ids[name] as string];
            assert(center !== undefined, `${name} is not in the scene`);
            return pixelAt(running, center);
          }),
        );
        assertEqual(
          Object.fromEntries(names.map((name, index) => [name, colors[index]])),
          expected,
          "the icons' colors",
        );
        await actualSize(running);
        const scene = (await contents.executeJavaScript(SCENE_SVG_BOXES)) as Record<
          string,
          (Box | null)[][]
        >;
        const alone = await measureAlone<(Box | null)[][]>(
          `<div style="width: ${width}px">${html}</div>`,
          BLANK_SVG_BOXES,
        );
        const inScene = scene[board] ?? [];
        assertEqual(inScene.length, names.length, "Svg nodes in the scene");
        const mismatches: unknown[] = [];
        names.forEach((name, index) => {
          const a = inScene[index] ?? [];
          const b = alone[index] ?? [];
          const same =
            a.length === b.length &&
            a.every((box, i) => {
              const other = b[i] ?? null;
              return box === null || other === null ? box === other : sameBox(box, other);
            });
          if (!same) mismatches.push({ name, scene: a, original: b });
        });
        assertEqual(mismatches, [], "icons whose boxes differ");
      },
    );

    await check(
      "an svg's onload and script given to insert_html neither survive nor run",
      async () => {
        assert(await newFile(running, join(folder, "hostile.opendesign")), "create failed");
        await openedDocument(running);
        assert(running.server.running, "the MCP server is off");
        const agent = await connect(running.server.url, "smoke-svg");
        try {
          const { pageId } = output<{ pageId: string }>(
            await agent.call("create_page", { name: "Hostile" }),
          );
          const { nodeId: board } = output<{ nodeId: string }>(
            await agent.call("create_artboard", { pageId, name: "A", width: 200, height: 200 }),
          );
          const inserted = output<{
            nodeIds: string[];
            diagnostics: { reason: string; tag: string }[];
          }>(
            await agent.call("insert_html", {
              parent: board,
              html:
                `<svg onload="window.__odSvgRan = 'onload'" viewBox="0 0 8 8">` +
                `<script>window.__odSvgRan = 'script'</script>` +
                `<rect width="8" height="8" onclick="window.__odSvgRan = 'click'"/></svg>`,
            }),
          );
          assertEqual(
            inserted.diagnostics.map(({ reason, tag }) => [reason, tag]),
            [
              ["unsupported-attribute", "svg"],
              ["unsupported-element", "script"],
              ["unsupported-attribute", "rect"],
            ],
            "diagnostics",
          );
          const { node } = output<{ node: { markup: string } }>(
            await agent.call("get_node", { nodeId: inserted.nodeIds[0] }),
          );
          assertEqual(
            node.markup,
            `<svg viewBox="0 0 8 8"><rect height="8" width="8"></rect></svg>`,
            "the stored markup",
          );
        } finally {
          await agent.close();
        }
        assertEqual(
          await contents.executeJavaScript(SVG_LEFTOVERS),
          { scripts: 0, handlers: [], ran: "undefined" },
          "what survived in the scene",
        );
      },
    );

    await check(
      "CSP: an appended script, an onclick, an outside image, an svg onload and script are refused",
      async () => {
        let requests = 0;
        const server = createServer((_request, response) => {
          requests++;
          response.writeHead(200, { "content-type": "image/png" });
          response.end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
          const { port } = server.address() as AddressInfo;
          const outcome = (await contents.executeJavaScript(cspProbes(port))) as {
            ran: Record<string, boolean>;
            violations: { directive: string; policy: string }[];
            insideScene: boolean;
          };
          assertEqual(
            outcome.ran,
            { script: false, click: false, image: false, svgLoad: false, svgScript: false },
            "probes that ran",
          );
          assert(!outcome.insideScene, "the probes were inside the inert scene");
          assertEqual(requests, 0, "requests to the probe server");
          assertEqual(
            outcome.violations.map((violation) => violation.directive).toSorted(),
            ["img-src", "script-src-attr", "script-src-attr", "script-src-elem", "script-src-elem"],
            "CSP violations",
          );
          for (const violation of outcome.violations) {
            assertEqual(violation.policy, CONTENT_SECURITY_POLICY, "the policy in force");
          }
        } finally {
          server.close();
        }
      },
    );

    await check("navigation, new windows and permissions are refused", async () => {
      const outcome = (await contents.executeJavaScript(ESCAPE_ATTEMPTS)) as Record<
        string,
        unknown
      >;
      await new Promise((resolve) => setTimeout(resolve, 500));
      assertEqual(
        outcome,
        { opened: false, permission: "denied", geolocation: "denied", localFonts: "denied" },
        "what the page got",
      );
      assertEqual(contents.getURL(), DOCUMENT_URL, "the page's URL");
      // The app's own windows only: the editor's, and the hidden render window once Home has
      // rendered thumbnails in it (#166).
      assertEqual(
        BrowserWindow.getAllWindows().filter(
          (window) => window !== running.window && window !== running.renderer.window,
        ).length,
        0,
        "windows the page opened",
      );
    });

    skipChecks(false);
    await group("front", () => frontChecks(running));
    await group("editor", () => editorChecks(running, folder));
    await group("gestures", () => gestureChecks(running, folder));
    await group("text", () => textChecks(running, folder));
    await group("panels", () => panelChecks(running, folder));
    await group("properties", () => propertyChecks(running, folder));
    await group("palette", () => paletteChecks(running, folder));

    await group("mcp", () => mcpChecks(running, folder));
    await group("comments", () => commentChecks(running, folder));
    await group("tabs", () => tabChecks(running, folder));
    await group("agents", () => agentsChecks(running, folder));
    await group("files", () => fileChecks(running, folder));

    await check("agentdesign serve finds the app's image library (#263)", async () => {
      const library = join(app.getPath("userData"), "assets");
      assertEqual(defaultAssetsFolder(), library, "The two libraries differ.");
    });
    await group("images", async () => {
      await imageChecks(running, folder, assetsDir, PHOTO);
      const photos = join(folder, "photos.opendesign");
      await libraryChecks(running, photos, PHOTO, EXTRA_IMAGE, assetsDir);
    });
    await group("tools", () => toolChecks(running, folder, PHOTO));
    await group("fonts", () =>
      fontChecks(running, folder, fontsDir, `${argument("font-server")}/page`),
    );

    await group("render", () => renderChecks(running, folder, FIXTURE));
    await group("css", () => cssChecks(running, folder, SCREENS, { measureAlone, writeDocument }));
    await group("lint", () => lintChecks(running, folder, SCREENS, PHOTO));
    await group("home", () => homeChecks(running, folder, home.projectsDir, trashDir));
    await group("settings", () => settingsChecks(running, folder));
    await group("appearance", () => appearanceChecks(running, folder));
    await group("browser", () =>
      browserChecks(running, folder, { distDir: DIST, assetsDir, fontsDir }, PHOTO),
    );
    await group("trace", () => hostTraceChecks(running, folder, HOST_TRACE));
    await group("server", () =>
      serverChecks(running, folder, { distDir: DIST, assetsDir, fontsDir }, PHOTO),
    );
    // The last check closes the window on an open file.
    assert(await openFile(running, samplePath), "the sample did not open again");
    await openedDocument(running);

    // Last: closing the window ends the app.
    await check(
      "after closing the window, the last change is on disk, the port is free, no window is left",
      async () => {
        const path = running.controller.path;
        assert(path !== null, "no file is open");
        assert(running.server.running, "the MCP server is off");
        const port = Number(new URL(running.server.url).port);
        const ended = new Promise<true>((resolve) =>
          running.process.once("exit", () => resolve(true)),
        );
        // A second tab, in front: the sample's last change waits behind it.
        const front = join(folder, "front.opendesign");
        await writeFile(front, serializeDocument(createDocument()));
        assert(await running.tabs.open(front), "open failed");
        const written = await Promise.all(
          running.tabs.list().map(async ({ path: file, controller }) => {
            const input = { name: "Written on close" };
            const made = await controller.host.execute("createPage", input, AGENT);
            const read = await controller.host.read();
            assert(made.ok && read.ok, `no change in ${file}`, made);
            return [file, serializeDocument(read.document)] as const;
          }),
        );
        assertEqual(
          written.map(([file]) => file),
          [path, front],
          "the open files",
        );
        // In front, a page's new name typed and left in its field, never committed (#236).
        const focused = await waitFor(
          "the page name field",
          async () =>
            ((await running.page.executeJavaScript(`(() => {
            const field = document.querySelector('[aria-label="Page name"]');
            if (field === null) return null;
            field.focus();
            field.select();
            // Empty until the page the agent made is drawn.
            return document.activeElement === field && field.value !== "" ? field.value : null;
          })()`)) as string | null) ?? undefined,
        );
        await typed(running.page, "Typed on close");
        // The app quits once its window is closed; the smoke test still has checks to report.
        app.once("will-quit", (event) => event.preventDefault());
        const closed = new Promise<void>((resolve) =>
          running.window.once("closed", () => resolve()),
        );
        running.window.close();
        await closed;
        assertEqual(
          await readFile(path, "utf8"),
          written[0]?.[1],
          `${path} once the window closed`,
        );
        // The front file: what the agent wrote, and the page renamed by the text left in its field.
        const before = pageNames(written[1]?.[1]);
        const renamed = before.indexOf(focused);
        assert(renamed >= 0, "no page shows the field's name", { focused, before });
        assertEqual(
          pageNames(await readFile(front, "utf8")),
          before.with(renamed, "Typed on close"),
          `${front}'s pages once the window closed`,
        );
        assert(await isPortFree(port), "the MCP port is held");
        assert(await ended, "the server's process is still there");
        // The render window closed with it: left open, it would keep the app running.
        assertEqual(running.renderer.window, null, "the render window");
        assertEqual(BrowserWindow.getAllWindows().length, 0, "windows left");
      },
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * An `agentdesign serve` started on `folder` by somebody listens on `port`, where agents look for the
 * app: the person joins it.
 */
async function runJoined(port: number, folder: string): Promise<void> {
  // Synchronous until `startApp`, as in the main run.
  const own = realpathSync(mkdtempSync(join(tmpdir(), "opendesign-smoke-")));
  const asked: HostIdentity[] = [];
  const picked = [PHOTO, EXTRA_IMAGE];
  try {
    const running = await startApp({
      distDir: DIST,
      file: null,
      assetsDir: join(own, "assets"),
      mcpPort: port,
      async askToJoin(identity) {
        asked.push(identity);
        return true;
      },
      pickImageFile: async () => picked.shift() ?? null,
      ...withoutTrash(homeOptions(own)),
    });
    keepInFront(running);
    await joinedChecks(running, folder, { asked, fixture: FIXTURE });
  } finally {
    await rm(own, { recursive: true, force: true });
  }
}

/**
 * The app on a project of a server elsewhere: `which` is `first`, `again` or `last`, which gives the
 * app no address (`remote.ts`).
 */
async function runRemote(which: string, port: number, folder: string): Promise<void> {
  // Synchronous until `startApp`, as in the main run.
  const own = join(folder, "own");
  const origin = argument("origin") ?? `http://127.0.0.1:${port}`;
  const place = {
    distDir: DIST,
    folder,
    port,
    origin,
    door: argument("door") ?? null,
    headers: argument("headers") ?? null,
  };
  const left = which === "first" ? null : leftBehind(folder);
  const project = left?.project ?? prepareRemote(place);
  const running = await startApp({
    distDir: DIST,
    file: null,
    ...(which === "last"
      ? {}
      : { join: `${origin}/projects/${project}`, joinHeaders: place.headers }),
    mcpPort: 0,
    vault: TEST_VAULT,
    dataDir: join(folder, "app"),
    assetsDir: join(own, "assets"),
    pickImageFile: async () => PHOTO,
    ...withoutTrash(homeOptions(own)),
  });
  keepInFront(running);
  await (left === null
    ? leaveRemote(running, place, project, own)
    : which === "last"
      ? startAgain(running, await startRemote(place), place, left, own)
      : returnToRemote(running, place, left, own));
}

/**
 * Another program holds the MCP port when the app starts. The app says so in its window (`why`),
 * disables the menu item, and keeps working out of the agents' reach.
 */
async function runWithPortTaken(port: number, why: string): Promise<void> {
  // Synchronous until `startApp`: it must run before the app is ready.
  // Its real path: the app resolves links, and the checks compare the paths it reports.
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "opendesign-smoke-")));
  const samplePath = join(folder, "sample.opendesign");
  copyFileSync(FIXTURE, samplePath);
  try {
    const running = await startApp({
      distDir: DIST,
      file: samplePath,
      assetsDir: join(folder, "assets"),
      mcpPort: port,
      ...withoutTrash(homeOptions(folder)),
    });
    keepInFront(running);

    await check(
      "with its MCP port taken, the app says so in its window and keeps working",
      async () => {
        assert(!running.server.running, "the MCP server runs on a taken port");
        const doc = await openedDocument(running);
        const scene = await waitFor("the notice to show", async () => {
          const shot = await snapshot(running);
          return shot.notice !== null ? shot : undefined;
        });
        assert(scene.notice?.includes(why) === true, "the notice does not say why", scene.notice);
        assertSceneMatches(doc, scene, getPages(doc)[0] as string);
        const item = Menu.getApplicationMenu()?.getMenuItemById(COPY_MCP_URL_ITEM);
        assert(item !== null && item !== undefined && !item.enabled, "the menu item is enabled");
        await execute(running, "createPage", { name: "Still working" });
        const flushed = await running.controller.flush();
        assert(flushed.ok, "the save failed", flushed);
        assertEqual(
          await readFile(samplePath, "utf8"),
          serializeDocument(await openedDocument(running)),
          "file on disk",
        );
        assert(!(await isPortFree(port)), "the port is no longer held by its owner");
      },
    );
    await agentsOffChecks(running, why);
    // As in the main run: the usage record its save started is written before the folder goes.
    await running.inside.settled();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * The app started again on the font cache of the main run, the font server's stand-in gone: what
 * was downloaded still shows.
 */
async function runOffline(fontsDir: string): Promise<void> {
  // Synchronous until `startApp`, as in the main run: the document is written by the app's own
  // commands once it is up, then opened.
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "opendesign-smoke-")));
  const path = join(folder, "fonts.opendesign");
  try {
    const running = await startApp({
      distDir: DIST,
      // A file that is not there: Home shows, listed (#166 review: it waited on "Reading…").
      file: join(folder, "missing.opendesign"),
      assetsDir: join(folder, "assets"),
      fontsDir,
      googleFonts: googleFonts(),
      mcpPort: 0,
      ...withoutTrash(homeOptions(folder)),
    });
    keepInFront(running);
    await homeAfterMissingFile(running);
    await writeFontDocument(path);
    assert(await openFile(running, path), "open failed");
    await offlineFontChecks(running);
    await running.inside.settled();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  let code: number | null = null;
  paintWhenCovered();
  // A window that closes ends the app: with checks left, that is a failure, whatever it says.
  app.on("quit", () => {
    if (code !== null) return;
    console.error("The app quit before the checks ended.");
    process.exit(1);
  });
  try {
    console.log("Smoke test, Electron", process.versions.electron);
    const taken = argument("port-taken");
    const offline = argument("fonts-offline");
    const served = argument("joins");
    const remote = argument("remote");
    await (taken !== undefined
      ? runWithPortTaken(
          Number(taken),
          argument("why") ?? `port ${taken} on 127.0.0.1 is already in use`,
        )
      : served !== undefined
        ? runJoined(Number(served), argument("folder") ?? "")
        : offline !== undefined
          ? runOffline(offline)
          : remote !== undefined
            ? runRemote(remote, Number(argument("port")), argument("folder") ?? "")
            : run());
    const failed = results.filter((result) => result.error !== undefined);
    console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
    code = failed.length === 0 && results.length > 0 ? 0 : 1;
  } catch (error) {
    console.error(error);
  }
  code ??= 1;
  app.exit(code);
}

void main();

/** The names of the pages of the document `text`, in order. */
function pageNames(text: string | undefined): (string | undefined)[] {
  const opened = openDocument(text ?? "");
  assert(opened.ok, "a document does not open", opened);
  return getPages(opened.document).map((id) => opened.document.pages[id]?.name);
}
