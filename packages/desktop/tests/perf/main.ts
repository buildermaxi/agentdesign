// The perf measurements, in real Electron: `bun run perf` runs this entry once per test file, each in
// a fresh app, with `--file=<name>` (one of `PERF_FILES`) and `--out=<path>`, where it writes what it
// measured as JSON (`FileMeasurements`, or only its `Opening` with `--open-only`). All it writes goes in
// `--folder`, deleted by who gave it: Electron still writes in its data as it ends. It starts the app through `startApp`, as the smoke test
// does, opens the generated file as an agent would, and drives the window and the MCP server.
//
// Times are milliseconds. A time measured from the main process to the renderer reads both clocks
// as `performance.timeOrigin + performance.now()`: the same wall clock, in two processes.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  type Document,
  type NodeId,
  type RendererMessage,
  serializeDocument,
} from "@opendesign/core";
import { PERF_FILES, perfDocument } from "@opendesign/core/testing";
import { app, ipcMain, Menu, session, webContents } from "electron";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import {
  type FileMeasurements,
  type FrameStats,
  type Opening,
  openingOf,
} from "../../../../scripts/perf-report.ts";
import { TO_MAIN } from "../../src/channels.ts";
import { documentUrl } from "../../src/renderer-protocol.ts";
import { type RunningApp, startApp } from "../driver.ts";
import { runEntry } from "../entry.ts";
import { checkLayout, LOD_SHOWN_PX, SETTLED } from "../culling-check.ts";
import { click, key, type Modifier, sendEvents } from "../smoke/input.ts";

/** `dist/`, where this file is bundled as `perf.mjs`. */
const DIST = dirname(fileURLToPath(import.meta.url));
/** Distinct images in the library, for the `images` file: each one is decoded on its own. */
const IMAGE_COUNT = 60;
/** Calls of each MCP measurement after a first one that warms up; the median is kept. */
const RUNS = 5;
/** Wheel events of a scripted zoom or pan, one per `WHEEL_INTERVAL_MS`. */
const WHEEL_EVENTS = 40;
const WHEEL_INTERVAL_MS = 16;
/** The pan across the file at 100%: wheel events, and wheel pixels per event. */
const CROSS_EVENTS = 60;
const CROSS_DELTA = 120;
/** What is typed in a text, one key after the other: the first one warms up. */
const TYPED = " typed by the perf run";
/** The moves of a dragged artboard, one per `WHEEL_INTERVAL_MS`, and the pixels of each. */
const DRAG_MOVES = 40;
const DRAG_STEP_PX = 3;
/** ⌘ on a Mac, Ctrl elsewhere: a click with it selects the deepest node. */
const PLATFORM: Modifier = process.platform === "darwin" ? "meta" : "control";
const POLL_TIMEOUT_MS = 60_000;

function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const now = () => performance.timeOrigin + performance.now();
const median = (values: readonly number[]) => percentile(values, 0.5);

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] as number;
}

const round = (value: number) => Math.round(value * 10) / 10;

/** A PNG chunk: length, type, data and CRC. */
function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A `width`×`height` PNG, plain RGB, colored from `seed`: distinct bytes for each seed. */
function png(width: number, height: number, seed: number): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      rows[row + 1 + x * 3] = (x * 255) / width;
      rows[row + 2 + x * 3] = (y * 255) / height;
      rows[row + 3 + x * 3] = (seed * 37) % 256;
    }
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", new Uint8Array()),
  ]);
}

/**
 * A preload of the documents' pages, there before their first frame: it notes when each frame was painted
 * since one showed an artboard, and where the camera was. `FIRST_FRAME` ends it.
 */
const FRAMES_PRELOAD = `
const { contextBridge } = require("electron");
const frames = [];
let ended = false;
const showsArtboard = () => {
  const root = document.querySelector(".od-camera > div");
  if (root === null) return false;
  const view = document.querySelector(".od-viewport").getBoundingClientRect();
  return [...root.children].some((slot) => {
    const box = slot.querySelector("[data-od-id]")?.getBoundingClientRect();
    return box !== undefined && box.width > 0 && box.height > 0 && box.right > view.left &&
      box.bottom > view.top && box.left < view.right && box.top < view.bottom;
  });
};
// Its message comes once the frame that sent it had its style, its layout and its paint.
const frame = new MessageChannel();
frame.port1.onmessage = () => {
  const at = performance.timeOrigin + performance.now();
  if (frames.length === 0 && !showsArtboard()) return;
  frames.push({ at, camera: getComputedStyle(document.querySelector(".od-camera")).transform });
};
const tick = () => {
  if (ended) return;
  frame.port2.postMessage(null);
  requestAnimationFrame(tick);
};
if (location.search === "?document") requestAnimationFrame(tick);
contextBridge.exposeInMainWorld("__odPerfFramesOfOpening", () => {
  ended = true;
  return frames;
});
`;

/**
 * When the first useful frame was painted: it showed an artboard, and the camera has not moved since (a
 * large file is framed again once it is measured). `null` when no frame was.
 */
const FIRST_FRAME = `(() => {
  const frames = window.__odPerfFramesOfOpening();
  const moved = frames.findLastIndex(({ camera }) => camera !== frames.at(-1).camera);
  return frames[moved + 1]?.at ?? null;
})()`;

/**
 * Resolves once the canvas settled, fonts are ready, every image of the scene loaded or failed, and
 * two frames went, with when each of these waits ended.
 */
const PAINTED = `(async () => {
  const now = () => performance.timeOrigin + performance.now();
  const watched = now();
  await ${SETTLED};
  const settled = now();
  await document.fonts.ready;
  const images = Array.from(document.querySelectorAll("img[data-od-id]"));
  await Promise.all(images.map((image) => image.complete ? null : new Promise((resolve) => {
    image.addEventListener("load", resolve, { once: true });
    image.addEventListener("error", resolve, { once: true });
  })));
  const resources = now();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return { watched, settled, resources, painted: now(), images: images.length,
    broken: images.filter((image) => image.naturalWidth === 0).length,
    elements: document.querySelectorAll("[data-od-id]").length };
})()`;

/**
 * Records each frame's time until `FRAMES_TAKE`, and how many artboards in the window it showed
 * unmounted (a placeholder or an empty slot: culling has not caught up), so `FRAMES_TAKE` returns
 * `{ times, blank }`. `WHEELED` is how far the wheel events received since then went.
 */
const FRAMES_START = `(() => {
  const frames = { times: [], blank: [] };
  window.__odPerfFrames = frames;
  const wheeled = window.__odPerfWheeled = [0, 0];
  const onWheel = (event) => {
    if (window.__odPerfWheeled !== wheeled) return removeEventListener("wheel", onWheel, true);
    wheeled[0] += event.deltaX;
    wheeled[1] += event.deltaY;
  };
  addEventListener("wheel", onWheel, { capture: true, passive: true });
  const root = document.querySelector(".od-camera > div");
  const view = document.querySelector(".od-viewport").getBoundingClientRect();
  const blank = () => {
    let count = 0;
    for (const slot of root?.children ?? []) {
      if (slot.firstElementChild?.hasAttribute("data-od-id")) continue;
      const box = slot.getBoundingClientRect();
      // Too small to show is the level of detail, not culling late.
      if (Math.max(box.width, box.height) < ${LOD_SHOWN_PX}) continue;
      if (box.right > view.left && box.bottom > view.top && box.left < view.right &&
        box.top < view.bottom) count++;
    }
    return count;
  };
  const tick = (time) => {
    if (window.__odPerfFrames !== frames) return;
    frames.times.push(time);
    frames.blank.push(blank());
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return true;
})()`;
const FRAMES_TAKE = `(() => {
  const frames = window.__odPerfFrames ?? { times: [], blank: [] };
  window.__odPerfFrames = null;
  return frames;
})()`;

const WHEELED = `window.__odPerfWheeled`;

const CAMERA_MATRIX = `getComputedStyle(document.querySelector(".od-camera")).transform`;
const CAMERA_SETTLED = `(() => {
  const layer = document.querySelector(".od-camera");
  return layer !== null && !layer.getAnimations().some((a) => a.playState === "running" || a.pending);
})()`;
const MEMORY = `(() => ({ heap: performance.memory?.usedJSHeapSize ?? 0 }))()`;

/** Watches the style of node `id`: `STYLE_TAKE` returns when it changed and when that was painted. */
function styleWatch(id: NodeId): string {
  return `(() => {
  window.__odPerfStyle = null;
  const element = document.querySelector(${JSON.stringify(`[data-od-id="${id}"]`)});
  if (element === null) return false;
  const observer = new MutationObserver(() => {
    observer.disconnect();
    const changed = performance.timeOrigin + performance.now();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      window.__odPerfStyle = { changed, painted: performance.timeOrigin + performance.now() };
    }));
  });
  observer.observe(element, { attributes: true, attributeFilter: ["style"] });
  return true;
})()`;
}
const STYLE_TAKE = `window.__odPerfStyle`;

/** The first node of the scene, in DOM order, whose box is inside the window. */
const VISIBLE_NODE = `(() => {
  for (const element of document.querySelectorAll("[data-od-id]")) {
    const box = element.getBoundingClientRect();
    if (box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 &&
      box.right <= innerWidth && box.bottom <= innerHeight) return element.getAttribute("data-od-id");
  }
  return null;
})()`;

/**
 * The texts of the scene from the nearest to the center of what the panels leave of the canvas, each
 * with three points to press on it: another node may lie over one. `shown`: well inside of it, out of the way of the bars, with room
 * for a drag to the right. `away`: from the center to the nearest one or, while no artboard is close enough
 * to be mounted, to the nearest artboard.
 */
const TEXTS = `(() => {
  const view = document.querySelector(".od-canvas-free").getBoundingClientRect();
  const center = [view.left + view.width / 2, view.top + view.height / 2];
  const texts = [];
  for (const element of document.querySelectorAll("[data-od-id]")) {
    if (element.children.length > 0 || element.textContent.trim() === "") continue;
    const box = element.getBoundingClientRect();
    if (box.width < 20 || box.height < 8) continue;
    const inset = Math.min(box.width / 2, 12);
    for (const x of new Set([box.left + inset, box.left + box.width / 2, box.right - inset])) {
      const at = [x, box.top + box.height / 2];
      texts.push({ at, away: at.map((value, axis) => value - center[axis]) });
    }
  }
  texts.sort((a, b) => Math.hypot(...a.away) - Math.hypot(...b.away));
  const shown = texts.filter(({ at: [x, y] }) => x > view.left + 20 && y > view.top + 80 &&
    x < view.right - ${DRAG_MOVES * DRAG_STEP_PX + 40} && y < view.bottom - 120);
  const artboards = [...document.querySelector(".od-camera > div").children].map((slot) => {
    const { left, right, top, bottom } = slot.getBoundingClientRect();
    return [[left, right], [top, bottom]].map(([from, to], axis) =>
      Math.min(Math.max(center[axis], from), to) - center[axis]);
  });
  artboards.sort((a, b) => Math.hypot(...a) - Math.hypot(...b));
  return { shown: shown.map(({ at }) => at), away: texts[0]?.away ?? artboards[0] ?? null };
})()`;

/**
 * Armed before a key: `KEY_PAINTED` returns when what the key typed was painted, or `null` when it
 * typed nothing for 10 s.
 */
const KEY_WATCH = `(() => {
  window.__odPerfKey = new Promise((resolve) => {
    const late = setTimeout(() => resolve(null), 10000);
    addEventListener("input", () => {
      clearTimeout(late);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve(performance.timeOrigin + performance.now());
      }));
    }, { capture: true, once: true });
  });
  return true;
})()`;
const KEY_PAINTED = `window.__odPerfKey`;

async function poll<T>(
  what: string,
  probe: () => Promise<T | null | undefined>,
  everyMs = 10,
): Promise<T> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling: one probe after the other
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    // oxlint-disable-next-line no-await-in-loop -- polling: one probe after the other
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

type Frames = { times: number[]; blank: number[] };

function frameStats({ times }: Frames): FrameStats {
  const deltas = times.slice(1).map((time, i) => time - (times[i] as number));
  return {
    frames: deltas.length,
    medianMs: round(median(deltas)),
    p95Ms: round(percentile(deltas, 0.95)),
    worstMs: round(Math.max(0, ...deltas)),
  };
}

/** The most frames in a row that showed an artboard in the canvas unmounted. */
function blankRun({ blank }: Frames): number {
  let streak = 0;
  let most = 0;
  for (const count of blank) {
    streak = count > 0 ? streak + 1 : 0;
    most = Math.max(most, streak);
  }
  return most;
}

/** Sends `WHEEL_EVENTS` wheel events at the window's center and records the frames meanwhile. */
async function scripted(
  running: RunningApp,
  delta: (i: number) => { deltaX: number; deltaY: number },
  modifiers: ("control" | "meta")[],
  events = WHEEL_EVENTS,
): Promise<Frames> {
  const contents = running.page;
  const [width, height] = running.window.getContentSize() as [number, number];
  await contents.executeJavaScript(FRAMES_START);
  const before = (await contents.executeJavaScript(CAMERA_MATRIX)) as string;
  const sent: Point = [0, 0];
  for (let i = 0; i < events; i++) {
    // Halfway, the camera must have moved: else the events measured nothing.
    if (
      i === Math.floor(events / 2) &&
      // oxlint-disable-next-line no-await-in-loop -- read once, between two spaced events
      (await contents.executeJavaScript(CAMERA_MATRIX)) === before
    ) {
      throw new Error("The wheel events did not move the camera.");
    }
    const { deltaX, deltaY } = delta(i);
    sent[0] += deltaX;
    sent[1] += deltaY;
    contents.sendInputEvent({
      type: "mouseWheel",
      x: Math.round(width / 2),
      y: Math.round(height / 2),
      deltaX,
      deltaY,
      modifiers,
    });
    // oxlint-disable-next-line no-await-in-loop -- events are spaced in time, as a wheel sends them
    await new Promise((resolve) => setTimeout(resolve, WHEEL_INTERVAL_MS));
  }
  // A busy page gets the last ones late, several as one: they would move the view after what comes
  // next. The DOM's deltas are the opposite of an input event's.
  await poll("the wheel events", async () => {
    const wheeled = (await contents.executeJavaScript(WHEELED)) as Point;
    return wheeled.every((length, axis) => Math.abs(length + sent[axis]!) < 1);
  });
  await poll("the camera to settle", () => contents.executeJavaScript(CAMERA_SETTLED));
  return (await contents.executeJavaScript(FRAMES_TAKE)) as Frames;
}

type ToolResult = { isError?: boolean; structuredContent?: unknown; content?: unknown };

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = (await client.callTool({ name, arguments: args })) as ToolResult;
  if (result.isError === true) {
    throw new Error(
      `${name} failed: ${JSON.stringify(result.structuredContent ?? result.content)}`,
    );
  }
  return result.structuredContent;
}

/** Times `body` `RUNS` times after one warm-up call; the median. */
async function timed(body: () => Promise<unknown>): Promise<number> {
  await body();
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const start = now();
    // oxlint-disable-next-line no-await-in-loop -- one call at a time, or they would queue
    await body();
    times.push(now() - start);
  }
  return round(median(times));
}

/** Runs `gesture`, whose change is saved once it ends, and times from its end to the disk. */
async function savedAfter(
  running: RunningApp,
  gesture: () => Promise<void>,
): Promise<{ savedMs: number; doc: Document }> {
  const { controller, inside } = running;
  const path = controller.path as string;
  const before = await inside.revision(path);
  const start = now();
  await gesture();
  await poll("the change of the gesture", async () => (await inside.revision(path)) > before, 1);
  const saved = await inside.save(path);
  const written = now();
  if (!saved.ok) throw new Error(`The save failed: ${saved.message}`);
  const doc = JSON.parse(await readFile(path, "utf8")) as Document;
  return { savedMs: round(written - start), doc };
}

type Point = [x: number, y: number];

/** Where the texts on screen are, the nearest to the center first: without one, the canvas goes to it. */
async function textsOnScreen(running: RunningApp): Promise<Point[]> {
  const contents = running.page;
  const [width, height] = running.window.getContentSize() as [number, number];
  const at = { x: Math.round(width / 2), y: Math.round(height / 2) };
  return poll("a text on screen at 100%", async () => {
    const { shown, away } = (await contents.executeJavaScript(TEXTS)) as {
      shown: Point[];
      away: Point | null;
    };
    if (shown.length > 0) return shown;
    if (away === null) throw new Error("The file has no artboard.");
    const [deltaX, deltaY] = away.map((distance) => -Math.round(distance)) as Point;
    contents.sendInputEvent({ type: "mouseWheel", ...at, deltaX, deltaY });
    await poll("the camera to settle", () => contents.executeJavaScript(CAMERA_SETTLED));
    await contents.executeJavaScript(SETTLED);
    return undefined;
  });
}

/**
 * Selects a text on screen with a click. The one selected may not be the one looked for: another
 * node can lie over it.
 */
async function selectText(running: RunningApp, doc: Document): Promise<{ id: NodeId; at: Point }> {
  const contents = running.page;
  contents.focus();
  for (const at of await textsOnScreen(running)) {
    // oxlint-disable-next-line no-await-in-loop -- one click after the other
    await click(contents, at, [PLATFORM]);
    // oxlint-disable-next-line no-await-in-loop -- one click after the other
    const selection = await running.controller.host.selection();
    const [id] = selection.ok ? selection.nodeIds : [];
    if (id !== undefined && doc.nodes[id]?.type === "Text") return { id, at };
  }
  throw new Error("No click on a text on screen selected one.");
}

/** Types in a text on screen, with real keys: each to its paint, then the edit to the disk. */
async function measureTyping(
  running: RunningApp,
  document: Document,
): Promise<FileMeasurements["typing"]> {
  const contents = running.page;
  const { id } = await selectText(running, document);
  await key(contents, "Enter");
  await poll("the text editor", () =>
    contents.executeJavaScript(`document.activeElement?.closest(".od-text") != null`),
  );
  const times: number[] = [];
  for (const character of TYPED) {
    const keyCode = character === " " ? "Space" : character;
    // oxlint-disable-next-line no-await-in-loop -- one key at a time, each measured alone
    await contents.executeJavaScript(KEY_WATCH);
    const start = now();
    contents.sendInputEvent({ type: "keyDown", keyCode });
    contents.sendInputEvent({ type: "char", keyCode: character });
    contents.sendInputEvent({ type: "keyUp", keyCode });
    // oxlint-disable-next-line no-await-in-loop -- one key at a time, each measured alone
    const painted = (await contents.executeJavaScript(KEY_PAINTED)) as number | null;
    if (painted === null) throw new Error(`The key ${JSON.stringify(character)} typed nothing.`);
    times.push(painted - start);
  }
  const { savedMs, doc } = await savedAfter(running, () => key(contents, "Escape"));
  const node = doc.nodes[id];
  if (node?.type !== "Text" || !node.text.includes(TYPED.trim())) {
    throw new Error(`The text ${id} does not hold what was typed.`);
  }
  // The first one warms up.
  const keys = times.slice(1);
  return { keyMs: round(median(keys)), worstMs: round(Math.max(...keys)), savedMs };
}

/** Drags the artboard of a text on screen with the pointer: the frames meanwhile, then the disk. */
async function measureDrag(running: RunningApp): Promise<FileMeasurements["drag"]> {
  const contents = running.page;
  const before = await running.controller.host.read();
  if (!before.ok) throw new Error(before.message);
  const { id, at } = await selectText(running, before.document);
  // A press with no modifier takes the outermost node there.
  let artboard = id;
  for (;;) {
    const parent = before.document.relations[artboard]?.parent;
    if (parent === undefined) throw new Error(`Node ${artboard} has no parent.`);
    if (Object.hasOwn(before.document.pages, parent)) break;
    artboard = parent as NodeId;
  }
  const [x, y] = at.map(Math.round) as [number, number];
  const button = { button: "left", clickCount: 1 } as const;
  // The press would take what is selected in the artboard, or a handle of it: Escape selects the
  // parent, up to the artboard.
  await poll("the artboard to be selected, or nothing", async () => {
    const selection = await running.controller.host.selection();
    if (selection.ok && selection.nodeIds.every((selected) => selected === artboard)) return true;
    await key(contents, "Escape");
    return undefined;
  });
  await sendEvents(contents, [
    { type: "mouseMove", x, y },
    { type: "mouseDown", x, y, ...button },
  ]);
  await contents.executeJavaScript(FRAMES_START);
  for (let i = 1; i <= DRAG_MOVES; i++) {
    const to = { x: x + i * DRAG_STEP_PX, y };
    contents.sendInputEvent({ type: "mouseMove", ...to, modifiers: ["leftbuttondown"] });
    // oxlint-disable-next-line no-await-in-loop -- events are spaced in time, as a pointer sends them
    await new Promise((resolve) => setTimeout(resolve, WHEEL_INTERVAL_MS));
  }
  const frames = (await contents.executeJavaScript(FRAMES_TAKE)) as Frames;
  const end = { x: x + DRAG_MOVES * DRAG_STEP_PX, y };
  const { savedMs, doc } = await savedAfter(running, () =>
    sendEvents(contents, [{ type: "mouseUp", ...end, ...button }]),
  );
  const moved =
    (doc.relations[artboard]?.position?.x ?? 0) -
    (before.document.relations[artboard]?.position?.x ?? 0);
  // About the pointer's way: the artboard may have snapped, and never moved by a step alone.
  if (moved < (DRAG_MOVES * DRAG_STEP_PX) / 2) {
    throw new Error(`The artboard ${artboard} moved by ${moved} px.`);
  }
  return { ...frameStats(frames), savedMs };
}

/** The page of the next tab waits, loaded: Home was at rest, as when a person picks a design there. */
const nextPageWaits = async () =>
  webContents
    .getAllWebContents()
    .some((contents) => contents.getURL() === documentUrl(1) && !contents.isLoading());

/** Writes the file `name` in `folder` and opens it from Home. */
async function openFile(
  running: RunningApp,
  folder: string,
  name: string,
): Promise<{ open: Opening; nodes: number; doc: Document; text: string; path: string }> {
  const spec = PERF_FILES.find((file) => file.name === name);
  if (spec === undefined) throw new Error(`No perf file named ${name}.`);
  const images: string[] = [];
  if (spec.shape === "images") {
    for (let i = 0; i < IMAGE_COUNT; i++) {
      // oxlint-disable-next-line no-await-in-loop -- the library adds one image at a time anyway
      const added = await running.inside.addImage(png(320, 240, i));
      if (!added.ok) throw new Error(`The library refused an image: ${added.message}`);
      images.push(added.src);
    }
  }
  const doc: Document = perfDocument({ ...spec, images });
  const text = serializeDocument(doc);
  const path = join(folder, `${name}.opendesign`);
  await writeFile(path, text);
  await running.page.executeJavaScript(PAINTED);
  await poll("the page of the next tab", nextPageWaits);

  // Loaded: the page has the document, and says that what needs one may run.
  const loaded = new Promise<number>((resolve) => {
    const listen = (_event: unknown, message: RendererMessage) => {
      if (message.type !== "availability" || !message.available.includes("zoom-to-100")) return;
      ipcMain.removeListener(TO_MAIN, listen);
      resolve(now());
    };
    ipcMain.on(TO_MAIN, listen);
  });
  const openStart = now();
  if (!(await running.tabs.open(path))) throw new Error("The file did not open.");
  const loadedAt = await loaded;
  // The page of its tab.
  const contents = running.page;
  const painted = (await contents.executeJavaScript(PAINTED)) as {
    watched: number;
    settled: number;
    resources: number;
    painted: number;
    images: number;
    broken: number;
    elements: number;
  };
  if (painted.broken > 0)
    throw new Error(`${painted.broken} of ${painted.images} images did not load.`);
  if (painted.elements === 0) throw new Error("The scene shows no node.");
  const firstFrame = (await contents.executeJavaScript(FIRST_FRAME)) as number | null;
  if (firstFrame === null) throw new Error("No frame showed an artboard.");
  const open = openingOf({
    loaded: loadedAt - openStart,
    firstFrame: firstFrame - openStart,
    watched: painted.watched - openStart,
    settled: painted.settled - openStart,
    resources: painted.resources - openStart,
    painted: painted.painted - openStart,
  });
  return { open, nodes: spec.nodes, doc, text, path };
}

async function measure(
  running: RunningApp,
  folder: string,
  name: string,
): Promise<FileMeasurements> {
  const { open, nodes, doc, text, path } = await openFile(running, folder, name);
  const contents = running.page;
  const metrics = app.getAppMetrics().find((entry) => entry.pid === contents.getOSProcessId());
  const { heap } = (await contents.executeJavaScript(MEMORY)) as { heap: number };
  // With the renderer's: once the file is open, before the measurements below add their own.
  const mainHeap = process.memoryUsage().heapUsed;
  const serverHeap = await running.inside.heap();

  // From the whole page in view: zoom in then out at the window's center, as a pinch would (an
  // input event's positive `deltaY` is the DOM's negative one: in), then pan.
  const zoom = frameStats(
    await scripted(running, (i) => ({ deltaX: 0, deltaY: i < WHEEL_EVENTS / 2 ? 20 : -20 }), [
      process.platform === "darwin" ? "meta" : "control",
    ]),
  );
  const pan = frameStats(
    await scripted(running, (i) => ({ deltaX: i % 2 === 0 ? 0 : -40, deltaY: -40 }), []),
  );
  const menu = async (id: string) => {
    Menu.getApplicationMenu()?.getMenuItemById(id)?.click();
    await poll("the camera to settle", () => contents.executeJavaScript(CAMERA_SETTLED));
  };

  // Culling moves no box, with the whole page in view and at 100%, where most of it is culled.
  await menu("zoom-to-fit");
  let checked = await checkLayout(contents, "fit");
  await menu("zoom-to-100");
  checked += await checkLayout(contents, "100%");
  // At 100%, across the file: fast, sideways, so artboards keep coming into the window.
  const crossed = await scripted(
    running,
    () => ({ deltaX: -CROSS_DELTA, deltaY: 0 }),
    [],
    CROSS_EVENTS,
  );
  const cross = { ...frameStats(crossed), blankFrames: blankRun(crossed) };
  await menu("zoom-to-fit");
  // The tools are measured on a canvas at rest, as after opening.
  await contents.executeJavaScript(SETTLED);

  const server = running.server;
  if (!server.running) throw new Error("The MCP server is off.");
  const client = new Client({ name: "perf", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));

  // A node near the middle of the document.
  const ids = Object.keys(doc.nodes);
  const middle = ids[Math.floor(ids.length / 2)] as NodeId;
  const getTreeMs = await timed(() => call(client, "get_tree", {}));
  const getNodeMs = await timed(() => call(client, "get_node", { nodeId: middle }));

  // `set_styles` from the agent: its answer, the canvas, then the disk.
  // A node on screen: an edit off screen paints nothing, and would measure less than one in view.
  const target = (await contents.executeJavaScript(VISIBLE_NODE)) as NodeId | null;
  if (target === null) throw new Error("No node is on screen after zoom to fit.");
  const answers: number[] = [];
  const canvas: number[] = [];
  const disk: number[] = [];
  const colors = ["#ef4444", "#22c55e", "#3b82f6", "#eab308", "#a855f7", "#14b8a6"];
  for (const [i, color] of colors.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- one write at a time, each measured alone
    if (!(await contents.executeJavaScript(styleWatch(target)))) {
      throw new Error(`Node ${target} is not in the scene.`);
    }
    const start = now();
    // oxlint-disable-next-line no-await-in-loop -- one write at a time, each measured alone
    await call(client, "set_styles", {
      nodeIds: [target],
      declarations: [{ property: "background-color", value: color }],
    });
    const answered = now();
    // oxlint-disable-next-line no-await-in-loop -- one write at a time, each measured alone
    const flushed = await running.inside.save(path);
    const written = now();
    if (!flushed.ok) throw new Error(`The save failed: ${flushed.message}`);
    // oxlint-disable-next-line no-await-in-loop -- one write at a time, each measured alone
    const style = await poll("the style to be painted", async () => {
      const value = (await contents.executeJavaScript(STYLE_TAKE)) as {
        changed: number;
        painted: number;
      } | null;
      return value;
    });
    // Each edit must be in the file on disk: else the times above measured less.
    // oxlint-disable-next-line no-await-in-loop -- one write at a time, each measured alone
    if (!(await readFile(path, "utf8")).includes(color))
      throw new Error(`Edit ${i} is not on disk.`);
    // The first one warms up.
    if (i === 0) continue;
    answers.push(answered - start);
    canvas.push(style.painted - start);
    disk.push(written - start);
  }
  await client.close();

  // The human's own edits, last, so that nothing above is measured after them: at 100%, where one
  // works on a design, in the text and the artboard at the center of the file.
  await menu("zoom-to-100");
  await contents.executeJavaScript(SETTLED);
  const typing = await measureTyping(running, doc);
  const drag = await measureDrag(running);

  return {
    file: name,
    nodes,
    fileBytes: Buffer.byteLength(text),
    open,
    memory: {
      rendererMB: round((metrics?.memory.workingSetSize ?? 0) / 1024),
      rendererHeapMB: round(heap / 1024 / 1024),
      mainHeapMB: round(mainHeap / 1024 / 1024),
      serverHeapMB: round(serverHeap / 1024 / 1024),
    },
    zoom,
    pan,
    cross,
    layoutChecked: checked,
    setStyles: {
      answerMs: round(median(answers)),
      canvasMs: round(median(canvas)),
      diskMs: round(median(disk)),
    },
    getTreeMs,
    getNodeMs,
    typing,
    drag,
  };
}

async function run(): Promise<boolean> {
  const out = argument("out");
  if (out === undefined) throw new Error("No --out.");
  if (process.argv.includes("--list")) {
    await writeFile(out, JSON.stringify(PERF_FILES.map((file) => file.name)));
    return true;
  }
  const name = argument("file");
  if (name === undefined) throw new Error("No --file.");
  const within = argument("folder");
  if (within === undefined) throw new Error("No --folder.");
  // Synchronous until `startApp`: it must run before the app is ready.
  const folder = realpathSync(mkdtempSync(join(within, "app-")));
  const preload = join(folder, "frames.cjs");
  writeFileSync(preload, FRAMES_PRELOAD);
  // Before the app makes its first page.
  app.once("ready", () => {
    session.defaultSession.registerPreloadScript({ type: "frame", filePath: preload });
  });
  const running = await startApp({
    distDir: DIST,
    file: null,
    // Never the user's own: their settings, and the server the window was last on.
    dataDir: join(folder, "data"),
    assetsDir: join(folder, "assets"),
    fontsDir: join(folder, "fonts"),
    googleFonts: { cssUrl: "http://127.0.0.1:1/css2", fileOrigins: [] },
    mcpPort: 0,
    // Home's folders: never the user's own.
    projectsDir: join(folder, "projects"),
    projectsRecord: join(folder, "projects.json"),
    thumbnailsDir: join(folder, "thumbnails"),
  });
  try {
    const measured = process.argv.includes("--open-only")
      ? (await openFile(running, folder, name)).open
      : await measure(running, folder, name);
    await writeFile(out, `${JSON.stringify(measured, null, 2)}\n`);
  } finally {
    await running.tabs.prepareToQuit();
  }
  return true;
}

void runEntry(app, run);
