// The render window checks of the smoke test: `screenshot` through the app's MCP server captures a
// node in the hidden render window, which matches the canvas, never shows, never runs a script,
// and leaves the user's window as it was.

import { getChildren, getPages, readImageHeader } from "@opendesign/core";
import { MAX_CAPTURE_SIDE } from "@opendesign/mcp";
import { app, BrowserWindow, nativeImage, session } from "electron";
import { copyFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { RunningApp } from "../driver.ts";
import {
  MAX_CAPTURE_PIXELS,
  RENDER_CONTENT_SECURITY_POLICY,
  type RenderResources,
} from "@opendesign/server";
import {
  createRenderWindow,
  RENDER_ORIGIN,
  RENDER_WEB_PREFERENCES,
} from "../../src/render-window.ts";
import {
  actualSize,
  assert,
  assertEqual,
  type Box,
  cameraState,
  check,
  menuAction,
  newFile,
  openedDocument,
  openFile,
  sameBox,
  snapshot,
  waitFor,
  waitForCamera,
} from "./harness.ts";
import { writeGeometry } from "./geometry.ts";
import { connect, output } from "./mcp.ts";
import { ESCAPE_ATTEMPTS, SCENE_BOXES, SCENE_IMAGES } from "./scripts.ts";

type ToolResult = Awaited<ReturnType<Awaited<ReturnType<typeof connect>>["call"]>>;
type Shot = { width: number; height: number; scale: number; png: Buffer };
type Pixel = [number, number, number, number];
type Measured = {
  id: string;
  box?: { x: number; y: number; width: number; height: number };
  offsetBox?: { x: number; y: number; width: number; height: number };
  containingBlock?: string;
  overflows?: boolean;
  styles?: Record<string, string>;
  error?: { reason: string };
};

/** The structured output and the PNG of a successful `screenshot`. */
function shot(result: ToolResult): Shot {
  const out = output<{ width: number; height: number; scale: number }>(result);
  const image = (result.content as { type: string; data?: string; mimeType?: string }[]).find(
    (block) => block.type === "image",
  );
  assert(image?.data !== undefined && image.mimeType === "image/png", "no PNG", result.content);
  return { ...out, png: Buffer.from(image.data, "base64") };
}

/** The `reason` of a failed call. */
function reasonOf(result: ToolResult): string {
  assert(result.isError === true, "the call succeeded", result.structuredContent);
  return (result.structuredContent as { error: { reason: string } }).error.reason;
}

/** The pixel at `[x, y]` of a PNG, as `[red, green, blue, alpha]` (premultiplied by alpha). */
function pixel(png: Buffer, x: number, y: number): Pixel {
  const image = nativeImage.createFromBuffer(png);
  const { width } = image.getSize();
  const bitmap = image.toBitmap();
  const at = (y * width + x) * 4;
  const [blue, green, red, alpha] = [bitmap[at], bitmap[at + 1], bitmap[at + 2], bitmap[at + 3]];
  return [red, green, blue, alpha] as Pixel;
}

/** The size of a PNG, from its header. */
function pngSize(png: Buffer): [number, number] {
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
}

/** Runs a constant test script in the render window's page through its CDP session. */
async function inRenderWindow<T>(running: RunningApp, expression: string): Promise<T> {
  const window = running.renderer.window;
  assert(window !== null, "no render window");
  const answer = (await window.webContents.debugger.sendCommand("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })) as { result: { value: T }; exceptionDetails?: unknown };
  assert(answer.exceptionDetails === undefined, "the script failed", answer.exceptionDetails);
  return answer.result.value;
}

/** A solid PNG of `[red, green, blue]`, `size` pixels square, as a `data:` URL. */
function solidPng([red, green, blue]: number[], size: number): string {
  const bitmap = Buffer.alloc(size * size * 4);
  for (let i = 0; i < bitmap.length; i += 4) bitmap.set([blue!, green!, red!, 255], i);
  const png = nativeImage.createFromBitmap(bitmap, { width: size, height: size }).toPNG();
  return `data:image/png;base64,${png.toString("base64")}`;
}

/** Runs a full garbage collection of the main process. */
function collectGarbage(): void {
  // `gc` is only defined in contexts created after the flag is set.
  setFlagsFromString("--expose-gc");
  (runInNewContext("gc") as () => void)();
}

/** A test page: `body`, then a 10×10 element of node `a`. */
function testPage(body: string): string {
  return (
    `<!doctype html><html><body style="margin: 0">${body}` +
    `<div data-od-id="a" style="width: 10px; height: 10px"></div></body></html>`
  );
}

/** A capture request of node `a` on `testPage(body)`. */
function testRequest(body: string) {
  return { html: testPage(body), assets: [], nodeId: "a", scale: 1, background: "white" } as const;
}

/** Within a layout unit (1/64 px) and a half of `b`. */
const near = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) < 1 / 32;

/** Within half a pixel of `b`. */
const within = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) <= 0.5;

/** A 12×8 absolute node, as HTML. */
const pin = (name: string, left: number, top: number) =>
  `<div data-od-name="${name}" style="position: absolute; left: ${left}px; top: ${top}px; ` +
  `width: 12px; height: 8px"></div>`;

/** A block holding `inside`, as HTML. */
const framed = (name: string, style: string, inside: string) =>
  `<div data-od-name="${name}" style="${style}">${inside}</div>`;

const RED: Pixel = [255, 0, 0, 255];
const WHITE: Pixel = [255, 255, 255, 255];
const CLEAR: Pixel = [0, 0, 0, 0];

export async function renderChecks(
  running: RunningApp,
  folder: string,
  fixture: string,
): Promise<void> {
  const { server, window } = running;
  assert(server.running, "the MCP server is off");
  const agent = await connect(server.url, "smoke-render");
  const { call } = agent;

  /** Creates a page and an artboard of `width`×`height`, then inserts `html` into it. */
  const artboard = async (name: string, width: number, height: number, html = "") => {
    const { pageId } = output<{ pageId: string }>(await call("create_page", { name }));
    const { nodeId } = output<{ nodeId: string }>(
      await call("create_artboard", { pageId, name, width, height }),
    );
    if (html !== "") {
      const inserted = output<{ diagnostics: unknown[] }>(
        await call("insert_html", { parent: nodeId, html }),
      );
      assertEqual(inserted.diagnostics, [], `diagnostics of ${name}`);
    }
    return { pageId, board: nodeId };
  };
  /** The ID of each node of the open document, by name. */
  const named = async (): Promise<Record<string, string>> => {
    const doc = await openedDocument(running);
    return Object.fromEntries(Object.entries(doc.nodes).map(([id, node]) => [node.name, id]));
  };

  try {
    await check(
      "a screenshot of the fixture artboard is its size times the scale, at 1 and 2",
      async () => {
        const path = join(folder, "render-sample.opendesign");
        await copyFile(fixture, path);
        assert(await openFile(running, path), "open was refused");
        const doc = await openedDocument(running);
        const [board] = getChildren(doc, getPages(doc)[0] as string);
        assert(board !== undefined, "the fixture has no artboard");
        const { width, height } = doc.nodes[board]!.styles;
        assertEqual([width, height], ["390px", "844px"], "the fixture artboard's size");
        const shots = await Promise.all(
          [1, 2].map(async (scale) => shot(await call("screenshot", { nodeId: board, scale }))),
        );
        for (const [index, taken] of shots.entries()) {
          const scale = index + 1;
          assertEqual(
            [taken.width, taken.height, taken.scale, ...pngSize(taken.png)],
            [390 * scale, 844 * scale, scale, 390 * scale, 844 * scale],
            `size at scale ${scale}`,
          );
          // The artboard's own white background, in a corner.
          assertEqual(pixel(taken.png, 1, taken.height - 2), WHITE, `corner at scale ${scale}`);
        }
      },
    );

    await check(
      "variants of an artboard: one screenshot call returns one image per node, in order",
      async () => {
        const { board } = await artboard(
          "Variants",
          200,
          100,
          `<div data-od-name="Red" style="width: 50px; height: 100px; background-color: red"></div>`,
        );
        const { nodeIds: variants } = output<{ nodeIds: string[] }>(
          await call("create_variants", { artboardId: board, count: 2 }),
        );
        assertEqual(variants.length, 2, "the variants");
        // The second variant is made wider: its image shows it.
        output(
          await call("set_styles", {
            nodeIds: [variants[1]],
            declarations: [{ property: "width", value: "300px" }],
          }),
        );
        const nodeIds = [board, ...variants];
        const result = await call("screenshot", { nodeIds });
        const { screenshots } = output<{
          screenshots: { nodeId: string; width: number; height: number }[];
        }>(result);
        const images = (result.content as { type: string; data?: string }[])
          .filter((block) => block.type === "image")
          .map((block) => Buffer.from(block.data ?? "", "base64"));
        assertEqual(
          screenshots.map(({ nodeId, width, height }) => [nodeId, width, height]),
          [
            [board, 200, 100],
            [variants[0], 200, 100],
            [variants[1], 300, 100],
          ],
          "the sizes, in order",
        );
        assertEqual(
          images.map((png) => [pngSize(png), pixel(png, 10, 50), pixel(png, 150, 50)]),
          [
            [[200, 100], RED, WHITE],
            [[200, 100], RED, WHITE],
            [[300, 100], RED, WHITE],
          ],
          "one PNG per node, in order",
        );
      },
    );

    await check(
      "the render window is offscreen, sandboxed, without Node, preload or IPC, never shown",
      async () => {
        const render = running.renderer.window;
        assert(render !== null, "no render window after a capture");
        assert(!render.isVisible(), "the render window is visible");
        assertEqual(
          RENDER_WEB_PREFERENCES,
          {
            offscreen: true,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webviewTag: false,
            javascript: false,
            spellcheck: false,
            backgroundThrottling: false,
            webgl: false,
            plugins: false,
            navigateOnDragDrop: false,
          },
          "the render window's settings",
        );
        assert(render.webContents.isOffscreen(), "the render window is not offscreen");
        assert(!render.webContents.isPainting(), "the render window paints between captures");
        assert(render.webContents.session !== window.webContents.session, "the editor's session");
        assert(render.webContents.getURL().startsWith(`${RENDER_ORIGIN}/`), "the page's origin");
        assertEqual(
          await inRenderWindow(
            running,
            "({ require: typeof require, process: typeof process, bridge: typeof window.opendesign })",
          ),
          // CDP gives the object's keys sorted.
          { bridge: "undefined", process: "undefined", require: "undefined" },
          "page globals",
        );
        const pid = render.webContents.getOSProcessId();
        if (process.platform === "linux") {
          const status = await readFile(`/proc/${pid}/status`, "utf8");
          assert(/^Seccomp:\s+2$/m.test(status), "the render process is not under seccomp-bpf");
        }
      },
    );

    await check(
      "the render page's CSP, as served; JavaScript off; a script, a stylesheet, an outside image refused",
      async () => {
        let requests = 0;
        const probe = createServer((_request, response) => {
          requests++;
          response.writeHead(200, { "content-type": "image/png" });
          response.end();
        });
        await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
        const { port } = probe.address() as AddressInfo;
        const render = running.renderer.window;
        assert(render !== null, "no render window");
        const cdp = render.webContents.debugger;
        const headers: Record<string, string>[] = [];
        const onMessage = (_event: unknown, method: string, params: Record<string, unknown>) => {
          const response = params.response as { url: string; headers: Record<string, string> };
          if (method === "Network.responseReceived" && response.url.startsWith(RENDER_ORIGIN)) {
            headers.push(response.headers);
          }
        };
        cdp.on("message", onMessage);
        await cdp.sendCommand("Network.enable");
        try {
          // Test-only HTML: the app only ever renders `exportRenderPage`, which holds none of this.
          const hostile =
            `<!doctype html><html><head><style>#t { background-color: #ff0000 !important }</style>` +
            `<link rel="stylesheet" href="http://127.0.0.1:${port}/style.css"></head>` +
            `<body style="margin: 0"><div data-od-id="t" id="t" style="width: 40px; height: 40px; ` +
            `background-color: #ffffff"></div><img src="http://127.0.0.1:${port}/probe.png">` +
            `<script>document.getElementById("t").style.backgroundColor = "#ff0000"</script>` +
            // Rendered only when JavaScript is off: the CSP alone would leave scripting on.
            `<noscript><div data-od-id="off" style="width: 10px; height: 10px"></div></noscript>` +
            `</body></html>`;
          const captured = await running.renderer.capture({
            html: hostile,
            assets: [],
            nodeId: "t",
            scale: 1,
            background: "white",
          });
          assert(captured.ok, "the capture failed", captured);
          assertEqual(pixel(Buffer.from(captured.bytes), 20, 20), WHITE, "the target's color");
          assertEqual(requests, 0, "requests to the probe server");
          const noscript = await running.renderer.capture({
            html: hostile,
            assets: [],
            nodeId: "off",
            scale: 1,
            background: "white",
          });
          assert(noscript.ok, "the noscript content is not rendered: JavaScript is on", noscript);
          assert(headers.length > 0, "no response seen for the render page");
          assertEqual(
            headers.at(-1)?.["content-security-policy"],
            RENDER_CONTENT_SECURITY_POLICY,
            "the CSP header",
          );
          assert(!RENDER_CONTENT_SECURITY_POLICY.includes("script-src"), "a script-src");
        } finally {
          cdp.off("message", onMessage);
          await cdp.sendCommand("Network.disable");
          probe.close();
        }
      },
    );

    await check("the render window refuses navigation, new windows and permissions", async () => {
      const before = running.renderer.window?.webContents.getURL();
      const outcome = await inRenderWindow<Record<string, unknown>>(running, ESCAPE_ATTEMPTS);
      await new Promise((resolve) => setTimeout(resolve, 500));
      assertEqual(
        outcome,
        // CDP gives the object's keys sorted.
        { geolocation: "denied", localFonts: "denied", opened: false, permission: "denied" },
        "what the page got",
      );
      assertEqual(running.renderer.window?.webContents.getURL(), before, "the page's URL");
      assertEqual(
        BrowserWindow.getAllWindows().length,
        2,
        "windows: the editor and the render window",
      );
    });

    await check(
      "a solid node's pixel has its color; a transparent capture is clear where nothing paints",
      async () => {
        assert(await newFile(running, join(folder, "render-pixels.opendesign")), "create failed");
        await openedDocument(running);
        const { board } = await artboard(
          "Pixels",
          200,
          100,
          `<div data-od-name="Red" style="width: 50px; height: 50px; background-color: #ff0000"></div>` +
            `<div data-od-name="Ghost" data-od-hidden="true" style="position: absolute; top: 0; ` +
            `left: 100px; width: 100px; height: 100px; background-color: #ff0000"></div>`,
        );
        // `create_artboard` sets a white background: removed, nothing paints outside the red node.
        output(
          await call("set_styles", {
            nodeIds: [board],
            declarations: [{ property: "background-color", value: null }],
          }),
        );
        const scales = [1, 2];
        const clears = await Promise.all(
          scales.map(async (scale) =>
            shot(await call("screenshot", { nodeId: board, scale, background: "transparent" })),
          ),
        );
        const whites = await Promise.all(
          scales.map(async (scale) => shot(await call("screenshot", { nodeId: board, scale }))),
        );
        for (const [index, scale] of scales.entries()) {
          const clear = clears[index] as Shot;
          const white = whites[index] as Shot;
          assertEqual(pngSize(clear.png), [200 * scale, 100 * scale], `size at ${scale}`);
          assertEqual(pixel(clear.png, 10 * scale, 10 * scale), RED, `red at ${scale}`);
          assertEqual(pixel(clear.png, 60 * scale, 80 * scale), CLEAR, `clear at ${scale}`);
          // The hidden red square does not appear.
          assertEqual(pixel(clear.png, 150 * scale, 50 * scale), CLEAR, `hidden node at ${scale}`);
          assertEqual(pixel(white.png, 60 * scale, 80 * scale), WHITE, `white at ${scale}`);
          assertEqual(
            pixel(white.png, 150 * scale, 50 * scale),
            WHITE,
            `hidden on white at ${scale}`,
          );
        }
        const red = shot(await call("screenshot", { nodeId: (await named()).Red }));
        assertEqual([red.width, red.height], [50, 50], "the red node's capture");
        assertEqual(pixel(red.png, 49, 49), RED, "the red node's corner");
      },
    );

    await check("an image of the library shows in a screenshot", async () => {
      const { src } = output<{ src: string }>(
        await call("add_image", { source: solidPng([0, 0, 255], 8) }),
      );
      const { board } = await artboard(
        "Image",
        100,
        100,
        `<img data-od-name="Blue" src="${src}" style="width: 40px; height: 40px">`,
      );
      const taken = shot(await call("screenshot", { nodeId: board }));
      assertEqual(pixel(taken.png, 20, 20), [0, 0, 255, 255], "the image's color");
      assertEqual(pixel(taken.png, 60, 60), WHITE, "the artboard around it");
    });

    await check(
      "render_modes: the same artboard in two modes differs where the token is used, nowhere else",
      async () => {
        output(await call("set_token", { name: "--smoke-blue", type: "color", value: "#0000ff" }));
        output(await call("set_token", { name: "--smoke-green", type: "color", value: "#00ff00" }));
        output(
          await call("set_token", {
            name: "--smoke-fill",
            type: "color",
            value: "var(--smoke-blue)",
          }),
        );
        output(await call("add_mode", { name: "smoke-dark" }));
        output(
          await call("set_token", {
            name: "--smoke-fill",
            type: "color",
            value: "var(--smoke-green)",
            mode: "smoke-dark",
          }),
        );
        const { board } = await artboard(
          "Modes",
          100,
          100,
          `<div data-od-name="Themed" style="width: 40px; height: 40px; background-color: var(--smoke-fill)"></div>` +
            `<div data-od-name="Fixed" style="width: 40px; height: 40px; background-color: #ff0000"></div>`,
        );
        const result = await call("render_modes", { artboardId: board });
        const { modes } = output<{ modes: { mode: string; width: number; height: number }[] }>(
          result,
        );
        const modeNames = modes.map((entry) => entry.mode);
        assertEqual(modeNames.slice(-1), ["smoke-dark"], "the modes rendered, in order");
        const images = (result.content as { type: string; data?: string }[])
          .filter((block) => block.type === "image")
          .map((block) => nativeImage.createFromBuffer(Buffer.from(block.data ?? "", "base64")));
        assertEqual(images.length, modes.length, "one image per mode");
        const first = images[0]!.toBitmap();
        const last = images.at(-1)!.toBitmap();
        assertEqual(first.length, 100 * 100 * 4, "the first image's size");
        assertEqual(last.length, first.length, "the images' sizes");
        let inside = 0;
        const outside: [number, number][] = [];
        for (let at = 0; at < first.length; at += 4) {
          if (first.subarray(at, at + 4).equals(last.subarray(at, at + 4))) continue;
          const x = (at / 4) % 100;
          const y = Math.floor(at / 400);
          if (x < 40 && y < 40) inside++;
          else outside.push([x, y]);
        }
        assertEqual(inside, 40 * 40, "every pixel of the themed box differs");
        assertEqual(outside.slice(0, 5), [], "pixels that differ outside the themed box");
        const png = (index: number) =>
          Buffer.from(
            (result.content as { type: string; data?: string }[]).filter(
              (block) => block.type === "image",
            )[index]?.data ?? "",
            "base64",
          );
        assertEqual(pixel(png(0), 20, 20), [0, 0, 255, 255], "the themed box in the first mode");
        assertEqual(pixel(png(modes.length - 1), 20, 20), [0, 255, 0, 255], "in smoke-dark");
        assertEqual(pixel(png(0), 20, 60), RED, "the fixed box, the same in both");
        // `screenshot` with `mode` captures the same thing.
        const dark = shot(await call("screenshot", { nodeId: board, mode: "smoke-dark" }));
        assertEqual(pixel(dark.png, 20, 20), [0, 255, 0, 255], "screenshot in smoke-dark");
        output(await call("delete_mode", { name: "smoke-dark" }));
      },
    );

    await check(
      "geometry: an absolute and a percentage child have the same boxes as on the canvas",
      async () => {
        // A new document: its first page, the one the canvas shows, holds the artboard.
        assert(await newFile(running, join(folder, "render-geometry.opendesign")), "create failed");
        await openedDocument(running);
        const { board } = await artboard(
          "Geometry",
          300,
          200,
          `<div data-od-name="Absolute" style="position: absolute; right: 10px; bottom: 20px; ` +
            `width: 30px; height: 40px; background-color: #00ff00"></div>` +
            `<div data-od-name="Percent" style="width: 50%; height: 25%; background-color: #0000ff"></div>`,
        );
        // An artboard with no `position`, as older files hold (#122): the absolute child is placed
        // against the scene's slot, which has the artboard's size, and the render page's alike.
        output(
          await call("set_styles", {
            nodeIds: [board],
            declarations: [{ property: "position", value: null }],
          }),
        );
        const doc = await openedDocument(running);
        await actualSize(running);
        assertEqual(doc.nodes[board]?.styles.position, undefined, "the artboard has no position");
        const canvas = (await running.page.executeJavaScript(SCENE_BOXES)) as Record<
          string,
          { size: number[]; boxes: Record<string, Box> }
        >;
        const taken = shot(await call("screenshot", { nodeId: board }));
        const rendered = await inRenderWindow<
          Record<string, { size: number[]; boxes: Record<string, Box> }>
        >(running, SCENE_BOXES);
        const inCanvas = canvas[board];
        const inRender = rendered[board];
        assert(inCanvas !== undefined && inRender !== undefined, "the artboard is missing", {
          canvas: Object.keys(canvas),
          rendered: Object.keys(rendered),
        });
        assert(sameBox(inCanvas.size, inRender.size), "the artboard's size", {
          inCanvas,
          inRender,
        });
        assertEqual([taken.width, taken.height], [300, 200], "the capture's size");
        const ids = await named();
        for (const name of ["Absolute", "Percent"]) {
          const id = ids[name] as string;
          const a = inCanvas.boxes[id];
          const b = inRender.boxes[id];
          assert(a !== undefined && b !== undefined && sameBox(a, b), `the box of ${name}`, {
            a,
            b,
          });
        }
        assertEqual(inRender.boxes[ids.Absolute as string], [260, 140, 30, 40], "the absolute box");
        assertEqual(inRender.boxes[ids.Percent as string], [0, 0, 150, 50], "the percentage box");
        const absolute = shot(await call("screenshot", { nodeId: ids.Absolute }));
        assertEqual([absolute.width, absolute.height], [30, 40], "the absolute child's capture");
        assertEqual(pixel(absolute.png, 15, 20), [0, 255, 0, 255], "the absolute child's color");
      },
    );

    await check(
      "get_computed_styles: every box of the geometry fixture is the one the canvas reads",
      async () => {
        const path = join(folder, "render-boxes.opendesign");
        await writeGeometry(path);
        assert(await openFile(running, path), "open was refused");
        const doc = await openedDocument(running);
        // Boxes are read through the camera: at 100%, they are the layout's.
        await actualSize(running);
        await waitFor("the missing images to be marked", async () => {
          const images = (await running.page.executeJavaScript(SCENE_IMAGES)) as {
            missing: boolean;
          }[];
          return images.length === 3 && images.every((image) => image.missing) ? true : undefined;
        });
        const canvas = (await running.page.executeJavaScript(SCENE_BOXES)) as Record<
          string,
          { size: number[]; boxes: Record<string, Box> }
        >;
        const [pageId] = getPages(doc);
        const boards = getChildren(doc, pageId as string);
        const nodeIds = boards.flatMap((board) => [
          board,
          ...Object.keys(canvas[board]?.boxes ?? {}),
        ]);
        // A paragraph's inline runs are one Text node since #72: the fixture has 19 nodes.
        assert(nodeIds.length >= 18, "the geometry fixture is too small", nodeIds);
        const { nodes } = output<{ nodes: Measured[] }>(
          await call("get_computed_styles", { nodeIds, properties: ["width", "display"] }),
        );
        assertEqual(
          nodes.map((node) => node.id),
          nodeIds,
          "one entry per node, in order",
        );
        for (const node of nodes) {
          const board = boards.includes(node.id)
            ? node.id
            : boards.find((each) => canvas[each]?.boxes[node.id] !== undefined);
          const inCanvas = canvas[board as string];
          const expected =
            node.id === board ? [0, 0, ...(inCanvas?.size ?? [])] : inCanvas?.boxes[node.id];
          const { box } = node;
          assert(box !== undefined, `no box for ${node.id}`, node);
          assert(
            expected !== undefined && sameBox([box.x, box.y, box.width, box.height], expected),
            `the box of ${node.id}`,
            { measured: box, canvas: expected },
          );
        }
        const byId = new Map(nodes.map((node) => [node.id, node]));
        const [first, second] = boards as [string, string];
        // The first artboard holds a 600px child: its content overflows it. The second clips a
        // child taller and wider than itself: overflowing still.
        assertEqual(byId.get(first)?.overflows, true, "the first artboard overflows");
        assertEqual(byId.get(second)?.overflows, true, "the clipping artboard overflows");
        const [half] = getChildren(doc, first);
        assertEqual(byId.get(half as string)?.styles, { display: "block", width: "195px" }, "50%");
        assertEqual(byId.get(half as string)?.overflows, false, "the 50% child");
        // The next checks go on in the document they started.
        assert(
          await openFile(running, join(folder, "render-geometry.opendesign")),
          "reopen was refused",
        );
        await openedDocument(running);
      },
    );

    await check(
      "a new artboard renders HTML as agents write it: no margin collapse, padding inside, absolute children clipped (#122)",
      async () => {
        const { board } = await artboard(
          "Defaults",
          360,
          300,
          `<div data-od-name="Card" style="margin-top: 24px; width: 100%; height: 40px; background-color: #ff0000"></div>` +
            `<div data-od-name="Badge" style="position: absolute; top: 200px; left: 340px; width: 40px; height: 40px; background-color: #ff0000"></div>`,
        );
        const ids = await named();
        const boxes = async () => {
          const { nodes } = output<{ nodes: Measured[] }>(
            await call("get_computed_styles", {
              nodeIds: [board, ids.Card, ids.Badge],
              properties: ["width"],
            }),
          );
          return nodes.map((node) => node.box);
        };
        // A flex container: the first child's margin stays inside the artboard.
        const [first, card] = await boxes();
        assertEqual(first, { x: 0, y: 0, width: 360, height: 300 }, "the artboard");
        assertEqual(card, { x: 0, y: 24, width: 360, height: 40 }, "the card under its margin");
        // In border-box, a padding stays inside the 360 px, and `width: 100%` fits within it.
        output(
          await call("set_styles", {
            nodeIds: [board],
            declarations: [
              { property: "padding", value: "20px" },
              { property: "overflow", value: "hidden" },
            ],
          }),
        );
        const [padded, inside, badge] = await boxes();
        assertEqual(padded, { x: 0, y: 0, width: 360, height: 300 }, "the padded artboard");
        assertEqual(inside, { x: 20, y: 44, width: 320, height: 40 }, "the card inside it");
        // Positioned against the artboard (`position: relative`), so its `overflow` clips it.
        assertEqual(badge, { x: 340, y: 200, width: 40, height: 40 }, "the badge");
        const capture = shot(
          await call("screenshot", { nodeId: ids.Badge, scale: 1, background: "transparent" }),
        );
        assertEqual(pngSize(capture.png), [40, 40], "the badge's capture");
        assertEqual(pixel(capture.png, 10, 20), RED, "the badge inside the artboard");
        assertEqual(
          pixel(capture.png, 30, 20),
          CLEAR,
          "the badge clipped past the artboard's edge",
        );
      },
    );

    await check(
      "get_computed_styles: overflowing text reports it, and no longer once its node is wider",
      async () => {
        const { board } = await artboard(
          "Overflow",
          300,
          100,
          `<p data-od-name="Word" style="width: 40px; font-size: 16px">Supercalifragilistic</p>` +
            `<div data-od-name="Flex" style="display: flex; width: 200px">` +
            `<div data-od-name="One" style="flex-grow: 1; height: 10px"></div>` +
            `<div data-od-name="Two" style="flex-grow: 2; height: 10px"></div></div>`,
        );
        const ids = await named();
        const measure = async (nodeIds: string[], properties?: string[]) =>
          output<{ nodes: Measured[] }>(
            await call("get_computed_styles", {
              nodeIds,
              ...(properties === undefined ? {} : { properties }),
            }),
          ).nodes;
        const [word] = await measure([ids.Word as string]);
        assertEqual(word?.overflows, true, "the narrow node overflows");
        assertEqual(word?.styles?.width, "40px", "its width");
        assertEqual(word?.styles?.["font-size"], "16px", "an inherited text property, by default");
        output(
          await call("set_styles", {
            nodeIds: [ids.Word],
            declarations: [{ property: "width", value: "280px" }],
          }),
        );
        const [wider] = await measure([ids.Word as string]);
        assertEqual(wider?.overflows, false, "the wider node does not overflow");
        assertEqual(wider?.box?.width, 280, "its width");
        // Flex items get fractional widths: 200 shared 1:2, in layout units of 1/64 px.
        const [one, two] = await measure([ids.One as string, ids.Two as string], ["width"]);
        assert(
          near(one?.box?.width, 200 / 3) &&
            near(two?.box?.x, one?.box?.width ?? 0) &&
            near(two?.box?.width, 400 / 3) &&
            (one?.box?.width ?? 0) % 1 !== 0,
          "the flex items' boxes",
          { one, two },
        );
        // An unknown node is answered alone; an unsupported property refuses the call by name.
        const mixed = await measure(["nope", board], ["height"]);
        assertEqual(mixed[0]?.error?.reason, "unknown-node", "the unknown node");
        assertEqual(mixed[1]?.styles, { height: "100px" }, "the artboard");
        const refused = await call("get_computed_styles", {
          nodeIds: [board],
          properties: ["gap"],
        });
        assertEqual(reasonOf(refused), "unsupported-property", "the unsupported property");
      },
    );

    await check(
      "get_computed_styles: a capture at scale 2 before it changes no measure (#264)",
      async () => {
        // A small text on the baseline of a large one, which density moves by a pixel.
        const sizes = [28, 32, 36, 40, 44];
        const { board } = await artboard(
          "After scale 2",
          400,
          400,
          sizes
            .map(
              (size) =>
                `<div style="display: flex; align-items: baseline; font-family: system-ui, sans-serif">` +
                `<span style="font-size: ${size}px; font-weight: 800">12</span>` +
                `<span data-od-name="Unit ${size}" style="font-size: 15px">/ month</span></div>`,
            )
            .join(""),
        );
        const ids = await named();
        const nodeIds = sizes.map((size) => ids[`Unit ${size}`]);
        const after = async (scale: number) => {
          shot(await call("screenshot", { nodeId: board, scale }));
          const args = { nodeIds, properties: ["width"] };
          const { nodes } = output<{ nodes: Measured[] }>(await call("get_computed_styles", args));
          return nodes.map(({ box }) => box);
        };
        const expected = await after(1);
        assertEqual(await after(2), expected, "the boxes after a capture at scale 2");
      },
    );

    await check(
      "get_computed_styles: a node on a page the canvas does not show is measured",
      async () => {
        const shown = (await snapshot(running)).pages.find((page) => page.current)?.name;
        await artboard(
          "Elsewhere",
          200,
          100,
          `<div data-od-name="Far" style="position: absolute; left: 12.5px; top: 30px; width: 50%; ` +
            `height: 20px"></div><div data-od-name="Shown" style="height: 7px"></div>`,
        );
        assert(
          (await snapshot(running)).pages.find((page) => page.current)?.name === shown &&
            shown !== "Elsewhere",
          "the new page is shown",
        );
        const ids = await named();
        const scene = (await running.page.executeJavaScript(SCENE_BOXES)) as Record<
          string,
          unknown
        >;
        const doc = await openedDocument(running);
        const elsewhere = getPages(doc).find((id) => doc.pages[id]?.name === "Elsewhere");
        const [board] = getChildren(doc, elsewhere as string);
        assert(scene[board as string] === undefined, "the artboard is in the canvas");
        // The render window keeps the scale of its last capture: boxes stay in CSS pixels.
        assertEqual(shot(await call("screenshot", { nodeId: board, scale: 2 })).scale, 2, "scale");
        const { nodes } = output<{ nodes: Measured[] }>(
          await call("get_computed_styles", {
            nodeIds: [ids.Far, ids.Shown],
            properties: ["width"],
          }),
        );
        assertEqual(
          nodes.map((node) => [node.box, node.styles]),
          [
            [{ x: 12.5, y: 30, width: 100, height: 20 }, { width: "100px" }],
            [{ x: 0, y: 0, width: 200, height: 7 }, { width: "200px" }],
          ],
          "the boxes",
        );
      },
    );

    await check(
      "get_computed_styles: offsetBox is where left and top count from, at every depth, and an overlay written from it lands there (#200)",
      async () => {
        const { board } = await artboard(
          "Offsets",
          800,
          700,
          pin("On board", 21.5, 33.25) +
            framed(
              "Positioned",
              "position: relative; margin-left: 17px; width: 200.5px; height: 90px; padding: 9px; border: 3px solid red",
              // A static frame between them does not count.
              framed("Static", "padding: 5px", pin("In positioned", 40.5, 12.25)) +
                `<p data-od-name="Label" style="width: fit-content; font-size: 15px">Some text</p>`,
            ) +
            framed(
              "Scaled",
              "transform: translate(30px, 10px) scale(1.5); margin: 60px; width: 220px; height: 110px; border: 2px solid red",
              framed(
                "In scaled",
                "position: absolute; left: 25.5px; top: 11px; width: 120px; height: 70px; border: 4px solid red",
                pin("Deep", 14.5, 6.25) + `<p data-od-name="Deep label">Deep</p>`,
              ),
            ) +
            framed(
              "Turned",
              "rotate: 30deg; margin: 60px; width: 220px; height: 110px; border: 2px solid red",
              framed(
                "In turned",
                "position: absolute; left: 25px; top: 11px; width: 121px; height: 71px; border: 4px solid red",
                pin("Deep turned", 14.5, 6.25) + `<p data-od-name="Turned label">Deep</p>`,
              ),
            ) +
            // Its second line starts left of the first: `left` counts from the first.
            framed(
              "Wrapping",
              "position: relative; width: 130px; height: 40px; font-size: 16px",
              `<div style="display: inline-block; width: 60px; height: 10px"></div>` +
                `<span data-od-name="Wrapped" style="position: relative"><span data-od-name="Chip" ` +
                `style="display: inline-block">abcdefgh</span> ijklmnop qrstuvwx yz` +
                `<span data-od-name="In wrapped" style="position: absolute; left: 10px; top: 3px; ` +
                `display: block; width: 12px; height: 8px"></span></span>`,
            ) +
            framed(
              "Centered",
              "position: absolute; left: 50%; top: 50%; translate: -50% -50%; width: 101px; height: 31px",
              "Centered",
            ),
        );
        let ids = await named();
        const measure = async (names: string[]) =>
          output<{ nodes: Measured[] }>(
            await call("get_computed_styles", {
              nodeIds: names.map((name) => ids[name]),
              properties: ["left", "top"],
            }),
          ).nodes;
        const pins = [
          ["On board", board],
          ["In positioned", ids.Positioned],
          ["In scaled", ids.Scaled],
          ["Deep", ids["In scaled"]],
          ["In turned", ids.Turned],
          ["Deep turned", ids["In turned"]],
          ["In wrapped", ids.Wrapped],
        ] as [string, string][];
        const measured = await measure(pins.map(([name]) => name));
        for (const [i, [name, expected]] of pins.entries()) {
          const { offsetBox, containingBlock, styles } = measured[i] as Measured;
          assertEqual(containingBlock, expected, `the containing block of ${name}`);
          assert(
            within(offsetBox?.x, Number.parseFloat(styles?.left ?? "")) &&
              within(offsetBox?.y, Number.parseFloat(styles?.top ?? "")),
            `offsetBox of ${name} is its left and top`,
            { offsetBox, styles },
          );
        }
        // A pin at the top right corner of a node, written from its `offsetBox` as the guide says:
        // a text in flow, one in a scaled frame, one in a turned one, and a node its own transform
        // moves. The pin has no size, so that its box is that corner, whatever turns it.
        for (const name of ["Label", "Deep label", "Turned label", "Chip", "Centered"]) {
          // oxlint-disable-next-line no-await-in-loop -- one pin after the other
          const [target] = await measure([name]);
          const at = target?.offsetBox;
          assert(at !== undefined, `no offsetBox for ${name}`, target);
          // oxlint-disable-next-line no-await-in-loop -- one pin after the other
          const inserted = await call("insert_html", {
            parent: target?.containingBlock,
            html:
              `<div data-od-name="Pin of ${name}" style="position: absolute; width: 0px; ` +
              `height: 0px; left: ${at.x + at.width}px; top: ${at.y}px"></div>`,
          });
          assertEqual(output<{ diagnostics: unknown[] }>(inserted).diagnostics, [], "diagnostics");
          // oxlint-disable-next-line no-await-in-loop -- one pin after the other
          ids = await named();
          // oxlint-disable-next-line no-await-in-loop -- one pin after the other
          const [after, placed] = await measure([name, `Pin of ${name}`]);
          assertEqual(after?.box, target?.box, `${name} did not move`);
          const { box } = after as Measured;
          // Turned by 30° clockwise, a text's top right corner is still the furthest right, and
          // its width times sin 30° under the top of the box around it.
          const down = name === "Turned label" ? at.width / 2 : 0;
          assert(
            within(placed?.box?.x, (box?.x ?? 0) + (box?.width ?? 0)) &&
              within(placed?.box?.y, (box?.y ?? 0) + down),
            `the pin of ${name}`,
            { target: after, placed },
          );
        }
      },
    );

    await check(
      "a hidden node, a node in a hidden one, an empty node: nothing to capture",
      async () => {
        await artboard(
          "Nothing",
          100,
          100,
          `<div data-od-name="Hidden" data-od-hidden="true" style="width: 10px; height: 10px">` +
            `<div data-od-name="Inside" style="width: 10px; height: 10px"></div></div>` +
            `<div data-od-name="Empty"></div>`,
        );
        const ids = await named();
        const names = ["Hidden", "Inside", "Empty"];
        const reasons = await Promise.all(
          names.map(async (name) => reasonOf(await call("screenshot", { nodeId: ids[name] }))),
        );
        assertEqual(
          reasons,
          names.map(() => "nothing-to-capture"),
          "reasons",
        );
        assertEqual(reasonOf(await call("screenshot", { nodeId: "nope" })), "unknown-node", "nope");
      },
    );

    await check("past the pixel limit: too-large, before capturing", async () => {
      // 6000×6000 is 36 megapixels at scale 1, past the limit.
      assert(6000 * 6000 > MAX_CAPTURE_PIXELS, "the limit moved");
      const { board } = await artboard("Huge", 6000, 6000);
      assertEqual(
        reasonOf(await call("screenshot", { nodeId: board, maxSize: 6000 })),
        "too-large",
        "huge",
      );
      const { board: tall } = await artboard("Tall", 400, 9000);
      // Past the most on a side, 16,384 px, an image is fitted to it: 18,000 px at scale 2.
      const fitted = shot(
        await call("screenshot", { nodeId: tall, scale: 2, maxSize: MAX_CAPTURE_SIDE }),
      );
      assertEqual(pngSize(fitted.png)[1], MAX_CAPTURE_SIDE, "tall at 2");
      assertEqual(fitted.scale, MAX_CAPTURE_SIDE / 9000, "its scale");
      const taken = shot(await call("screenshot", { nodeId: tall, maxSize: 9000 }));
      assertEqual(pngSize(taken.png), [400, 9000], "tall at 1");
    });

    await check(
      "a tall page: fitted by default with its scale, a region of it at full size, jpeg and webp",
      async () => {
        assert(await newFile(running, join(folder, "render-sizes.opendesign")), "create failed");
        await openedDocument(running);
        // Red down to 5800 px, then a 200 px blue band whose last 100 px, on the right, are green.
        const { board } = await artboard(
          "Landing",
          1440,
          6000,
          `<div style="flex: none; height: 5800px; background-color: #ff0000"></div>` +
            `<div style="flex: none; height: 200px; background-color: #0000ff"></div>` +
            `<div style="position: absolute; left: 1340px; top: 5900px; width: 100px; ` +
            `height: 100px; background-color: #00ff00"></div>`,
        );
        const BLUE: Pixel = [0, 0, 255, 255];
        const GREEN: Pixel = [0, 255, 0, 255];

        const whole = shot(await call("screenshot", { nodeId: board }));
        assertEqual(
          [whole.width, whole.height, whole.scale, ...pngSize(whole.png)],
          [480, 2000, 2000 / 6000, 480, 2000],
          "the size and the scale by default",
        );
        assertEqual(
          [pixel(whole.png, 240, 1000), pixel(whole.png, 240, 1950), pixel(whole.png, 470, 1990)],
          [RED, BLUE, GREEN],
          "the whole page, scaled down",
        );
        // The scale asked is the most: the same image whatever it is.
        const at3 = shot(await call("screenshot", { nodeId: board, scale: 3 }));
        assertEqual([at3.width, at3.height, at3.scale], [480, 2000, 2000 / 6000], "asked at 3");

        const region = { x: 1240, y: 5850, width: 200, height: 150 };
        for (const scale of [0.5, 1, 1.5, 2]) {
          // oxlint-disable-next-line no-await-in-loop -- one scale at a time
          const part = shot(await call("screenshot", { nodeId: board, region, scale }));
          assertEqual(
            [part.width, part.height, part.scale, ...pngSize(part.png)],
            [200 * scale, 150 * scale, scale, 200 * scale, 150 * scale],
            `the region's size at ${scale}`,
          );
          assertEqual(
            [
              pixel(part.png, 20 * scale, 140 * scale),
              pixel(part.png, 180 * scale, 20 * scale),
              pixel(part.png, 180 * scale, 140 * scale),
            ],
            [BLUE, BLUE, GREEN],
            `the region's content at ${scale}`,
          );
        }
        const clipped = output(
          await call("screenshot", {
            nodeId: board,
            region: { x: 1400, y: -20, width: 500, height: 60 },
          }),
        );
        assertEqual(
          clipped,
          { width: 40, height: 40, scale: 1, region: { x: 1400, y: 0, width: 40, height: 40 } },
          "a region past the node's edges",
        );
        const outside = { x: 1440, y: 0, width: 100, height: 100 };
        assertEqual(
          reasonOf(await call("screenshot", { nodeId: board, region: outside })),
          "region-outside",
          "a region outside the node",
        );

        // The region and the formats on the tools that return several images.
        for (const [format, extra] of [
          ["png", {}],
          ["jpeg", { quality: 90 }],
          ["webp", {}],
        ] as const) {
          // oxlint-disable no-await-in-loop -- one format at a time
          const results = [
            await call("screenshot", { nodeId: board, region, format, ...extra }),
            await call("render_modes", { artboardId: board, region, format, ...extra }),
            await call("render_breakpoints", {
              artboardId: board,
              widths: [1440],
              lint: false,
              region,
              format,
              ...extra,
            }),
          ];
          // oxlint-enable no-await-in-loop
          for (const result of results) {
            output(result);
            const [, image] = result.content as { data?: string; mimeType?: string }[];
            const header = readImageHeader(Buffer.from(image?.data ?? "", "base64"));
            assertEqual(image?.mimeType, `image/${format}`, "the image's declared type");
            assertEqual(
              header,
              { ok: true, type: `image/${format}`, width: 200, height: 150 },
              `the ${format} image`,
            );
          }
        }
        // A WebP keeps the transparency asked: its extended header (`VP8X`) has the alpha flag.
        const { board: clear } = await artboard(
          "Clear",
          200,
          100,
          `<div style="width: 50px; height: 50px; background-color: #ff0000"></div>`,
        );
        output(
          await call("set_styles", {
            nodeIds: [clear],
            declarations: [{ property: "background-color", value: null }],
          }),
        );
        const alpha = await Promise.all(
          (["transparent", "white"] as const).map(async (background) => {
            const result = await call("screenshot", {
              nodeId: clear,
              format: "webp",
              background,
            });
            output(result);
            const [, image] = result.content as { data?: string }[];
            const bytes = Buffer.from(image?.data ?? "", "base64");
            return bytes.toString("latin1", 12, 16) === "VP8X" && (bytes[20]! & 0x10) !== 0;
          }),
        );
        assertEqual(alpha, [true, false], "alpha in a transparent and in a white webp");
        // A WebP holds at most 16,383 px on a side: fitted to it, not refused.
        const { board: tallest } = await artboard("Tallest", 100, MAX_CAPTURE_SIDE);
        const webp = output<{ width: number; height: number }>(
          await call("screenshot", { nodeId: tallest, format: "webp", maxSize: MAX_CAPTURE_SIDE }),
        );
        assertEqual([webp.width, webp.height], [100, 16_383], "the tallest webp");
        // Far past the limits of a capture: the fitted image is all that is made.
        const { board: vast } = await artboard(
          "Vast",
          20_000,
          20_000,
          `<div style="position: absolute; right: 0; bottom: 0; width: 1000px; height: 1000px; ` +
            `background-color: #ff0000"></div>`,
        );
        const small = shot(await call("screenshot", { nodeId: vast }));
        assertEqual(pngSize(small.png), [2000, 2000], "the vast artboard");
        assertEqual(
          [pixel(small.png, 1800, 1800), pixel(small.png, 1950, 1950)],
          [WHITE, RED],
          "its content",
        );
      },
    );

    await check(
      "a node on a page the window is not showing is captured, and the window is left as is",
      async () => {
        // A tall artboard on the shown page, the camera moved, then one on another page.
        assert(await newFile(running, join(folder, "render-quiet.opendesign")), "create failed");
        await openedDocument(running);
        await artboard("Shown", 1200, 3000);
        const { board: away } = await artboard(
          "Away",
          120,
          80,
          `<div style="width: 120px; height: 80px; background-color: #ff0000"></div>`,
        );
        // From 100%, whether the page was fitted before or after its artboards came.
        await actualSize(running);
        menuAction("zoom-in");
        const moved = await waitForCamera(running, "zoomed in", (state) => state.zoom === 2);
        const before = {
          camera: moved,
          pages: (await snapshot(running)).pages,
          focused: BrowserWindow.getFocusedWindow()?.id ?? null,
          windowFocused: window.isFocused(),
          bounds: window.getBounds(),
        };
        assertEqual(
          before.pages.map((entry) => entry.current),
          [true, false],
          "the first page is shown",
        );
        const taken = shot(await call("screenshot", { nodeId: away, scale: 2 }));
        assertEqual(pngSize(taken.png), [240, 160], "the size of the artboard away");
        assertEqual(pixel(taken.png, 100, 100), RED, "its content");
        const after = {
          camera: await cameraState(running),
          pages: (await snapshot(running)).pages,
          focused: BrowserWindow.getFocusedWindow()?.id ?? null,
          windowFocused: window.isFocused(),
          bounds: window.getBounds(),
        };
        assertEqual(after, before, "the main window");
        assert(running.renderer.window?.isVisible() === false, "the render window was shown");
      },
    );

    await check("captures run one at a time, each with its own result", async () => {
      const { board } = await artboard("Queue", 64, 32);
      const results = await Promise.all(
        [1, 2, 3, 1, 2].map(async (scale) => {
          const taken = shot(await call("screenshot", { nodeId: board, scale }));
          const [width, height] = pngSize(taken.png);
          return [scale, width, height];
        }),
      );
      assertEqual(
        results,
        [1, 2, 3, 1, 2].map((scale) => [scale, 64 * scale, 32 * scale]),
        "sizes",
      );
    });

    await check("a node left of and above the page is captured with its pixels", async () => {
      assert(await newFile(running, join(folder, "render-edges.opendesign")), "create failed");
      await openedDocument(running);
      // 100 px left of and above its artboard: past the 80 px around the artboards.
      await artboard(
        "Overhang",
        100,
        100,
        `<div data-od-name="Out" style="position: absolute; left: -100px; top: -100px; ` +
          `width: 50px; height: 50px; background-color: #ff0000"></div>`,
      );
      const ids = await named();
      const out = shot(await call("screenshot", { nodeId: ids.Out, scale: 2 }));
      assertEqual(pngSize(out.png), [100, 100], "the overhanging node's size");
      assertEqual(pixel(out.png, 2, 2), RED, "its top left corner");
      assertEqual(pixel(out.png, 97, 97), RED, "its bottom right corner");
    });

    await check("a node 200 levels deep is captured, alone and in its artboard", async () => {
      const deep = 200;
      const { board } = await artboard(
        "Deep",
        100,
        100,
        `${"<div>".repeat(deep)}<div data-od-name="Core" style="width: 10px; height: 10px; ` +
          `background-color: #ff0000"></div>${"</div>".repeat(deep)}`,
      );
      const ids = await named();
      const core = shot(await call("screenshot", { nodeId: ids.Core }));
      assertEqual(pngSize(core.png), [10, 10], "the deep node's size");
      assertEqual(pixel(core.png, 5, 5), RED, "the deep node's color");
      const whole = shot(await call("screenshot", { nodeId: board }));
      assertEqual(pixel(whole.png, 5, 5), RED, "the deep node in its artboard");
    });

    await check(
      "a stuck capture ends with timeout, the captures queued behind it within their time without running; then the same renderer works",
      async () => {
        const hash = "ab".repeat(32);
        // A library whose one image never arrives: a page that shows it never gets ready. Its
        // reads are held until the end, as the file system holds a stalled one: a promise nothing
        // holds is collected with the `protocol.handle` callback waiting on it, and Electron then
        // aborts the request, so the image fails and the page gets ready (#92).
        const pending: (() => void)[] = [];
        const stuck: RenderResources = {
          families: async () => [],
          font: async () => null,
          image: () => {
            // A garbage collection while the read is pending: the image stays stuck through it.
            setTimeout(collectGarbage, 100);
            return new Promise((resolve) => pending.push(() => resolve(null)));
          },
        };
        const timeoutMs = 1500;
        const slow = createRenderWindow({
          session: session.fromPartition("smoke-render-timeout"),
          resources: stuck,
          timeoutMs,
        });
        // Every window the app creates from here on: the render windows of `slow` are the only ones.
        let created = 0;
        const count = () => created++;
        app.on("browser-window-created", count);
        try {
          const outcomes: (string | undefined)[] = [];
          const ended = (result: { ok: boolean; reason?: string }) => {
            const outcome = result.ok ? "ok" : result.reason;
            outcomes.push(outcome);
            return outcome;
          };
          const queued = 20;
          const captures = Promise.all([
            slow.capture(testRequest(`<img src="asset://${hash}">`)).then(ended),
            ...Array.from({ length: queued }, () => slow.capture(testRequest("")).then(ended)),
          ]);
          // All end within their time, counted from the call. A timer as long as theirs, set after them, goes
          // off after them however busy the machine is; then what they do as they end.
          await new Promise((resolve) => setTimeout(() => setImmediate(resolve), timeoutMs));
          assertEqual(outcomes.length, 1 + queued, "captures ended within their time");
          const [first, ...behind] = await captures;
          assertEqual(first, "timeout", "the stuck capture");
          assertEqual(
            behind,
            behind.map(() => "timeout"),
            "the captures queued behind it",
          );
          // The stuck capture's window only: an expired capture never opens one.
          assertEqual(created, 1, "windows created by the timed-out captures");
          assertEqual(slow.window, null, "the stuck window is gone");
          const after = await slow.capture(testRequest(""));
          assert(after.ok, "the same renderer failed after a timeout", after);
          assertEqual([after.width, after.height], [10, 10], "its capture");
          assertEqual(created, 2, "windows created, with the one that replaced the stuck one");
        } finally {
          app.off("browser-window-created", count);
          slow.close();
          for (const end of pending) end();
        }
        const closed = await slow.capture(testRequest(""));
        assertEqual(closed.ok ? "ok" : closed.reason, "render-failed", "after close");
      },
    );
  } finally {
    await agent.close();
  }
}
