// What the smoke test's checks share: reporting, assertions, and reading the app's window.

import {
  type Author,
  createDocument,
  createSession,
  type Document,
  getChildren,
  type NodeId,
  parseSvg,
  serializeDocument,
  serializeInlineStyle,
  SVG_NAMESPACE,
} from "@opendesign/core";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { ipcMain, Menu, type WebContents } from "electron";
import { TO_MAIN } from "../../src/channels.ts";
import { documentUrl, placeOrigin } from "../../src/renderer-protocol.ts";
import type { RunReport } from "../../../../scripts/smoke-report.ts";
import type { RunningApp } from "../driver.ts";
import { broughtToFront, frontState, watchFront } from "./front.ts";
import { processesLately } from "./processes.ts";
import { CAMERA_STATE, FOCUSED_VALUE, HOME_SHOWN, NEXT_FRAMES, SNAPSHOT } from "./scripts.ts";

export const AGENT: Author = { kind: "agent", id: "smoke" };
/** The pages of the designs of this machine: it is the first place the window has. */
export const LOCAL_ORIGIN = placeOrigin(1);
export const DOCUMENT_URL = documentUrl(1);
/** Layout boxes may differ by sub-pixel rounding, never by more. */
export const TOLERANCE_PX = 0.01;

export type Snapshot = {
  nodes: {
    id: string;
    tag: string;
    namespace: string | null;
    style: string | null;
    text: string | null;
    parent: string | null;
    children: (string | null)[];
    attributes: string[];
    src: string | null;
  }[];
  pages: { name: string; current: boolean }[];
  status: string | null;
  notice: string | null;
  empty: boolean;
};
export type Box = [number, number, number, number];

/** What `scripts/smoke.ts` reads of this run, written again at each step (`--report=<file>`). */
const report: RunReport = {
  phase: "starting",
  groups: [],
  current: null,
  checks: [],
  versions: { electron: process.versions.electron ?? "", chromium: process.versions.chrome ?? "" },
};
let reportFile: string | undefined;

/** From now on, the report is written to `path`. */
export function reportTo(path: string | undefined): void {
  reportFile = path;
  saveReport();
}

function saveReport(): void {
  // At once: a crash leaves what was written last.
  if (reportFile !== undefined) writeFileSync(reportFile, JSON.stringify(report));
}

/** The checks from here on are of the group `name`, which runs if `wanted`. */
export function startGroup(name: string, wanted = true): void {
  report.groups.push({ name, wanted });
  saveReport();
}

/** Ends the report, `thrown` being what no check caught. Whether every check passed, and one ran. */
export function endReport(thrown?: unknown): boolean {
  const { checks } = report;
  const failed = checks.filter(({ error }) => error !== undefined).length;
  if (thrown === undefined) {
    report.phase = "ended";
    console.log(`\n${checks.length - failed} passed, ${failed} failed`);
  } else {
    report.thrown = messageOf(thrown);
  }
  saveReport();
  return thrown === undefined && failed === 0 && checks.length > 0;
}

const messageOf = (thrown: unknown) =>
  thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown);

/**
 * The longest a check may run: the whole main run takes about a minute. A check stuck past it
 * (a renderer hung for good) fails with its name, and the run goes on, instead of hanging.
 */
const CHECK_MS = 120_000;

let skipping = false;
/** Leaves out the checks from here on, or no longer (`--only`). */
export function skipChecks(skip: boolean): void {
  skipping = skip;
}

export async function check(name: string, body: () => Promise<void>): Promise<void> {
  if (skipping) return;
  const group = report.groups.at(-1)?.name;
  if (group === undefined) throw new Error(`"${name}" is in no group of checks.`);
  report.phase = "checks";
  report.current = { group, check: name };
  saveReport();
  await broughtToFront();
  const error = await failureOf(body);
  report.current = null;
  report.checks.push({
    group,
    check: name,
    ...(error === undefined ? {} : { error, front: frontState(), processes: processesLately() }),
  });
  saveReport();
  if (error === undefined) {
    console.log(`  ✓ ${name}`);
  } else {
    console.log(`  ✗ ${name}\n${error.replaceAll(/^/gm, "      ")}`);
  }
}

/**
 * Runs `body` as a check, and tells its failure, or `undefined`. The failure of one whose window
 * was covered, hidden or left meanwhile starts with that.
 */
export async function failureOf(body: () => Promise<void>): Promise<string | undefined> {
  const front = watchFront();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let error: string | undefined;
  try {
    await Promise.race([
      body(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`The check did not end within ${CHECK_MS / 1000} s.`)),
          CHECK_MS,
        );
      }),
    ]);
  } catch (thrown) {
    error = messageOf(thrown);
  } finally {
    clearTimeout(timer);
  }
  const away = front.end();
  return error === undefined || away === undefined ? error : `${away}\n${error}`;
}

export function assert(condition: unknown, message: string, detail?: unknown): asserts condition {
  if (!condition) {
    const shown = detail === undefined ? "" : `\n${JSON.stringify(detail, null, 2)}`;
    throw new Error(`${message}${shown}`);
  }
}

export function assertEqual(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, message, { actual, expected });
}

export function sameBox(a: readonly number[], b: readonly number[]): boolean {
  return (
    a.length === b.length &&
    a.every((value, i) => Math.abs(value - (b[i] as number)) <= TOLERANCE_PX)
  );
}

/** Text boxes with those that touch on one line made one: a line cut into several text nodes. */
export function merged(boxes: readonly Box[]): Box[] {
  const out: Box[] = [];
  for (const box of boxes) {
    const before = out.at(-1);
    if (
      before !== undefined &&
      sameBox([before[0] + before[2], before[1], before[3]], [box[0], box[1], box[3]])
    ) {
      out[out.length - 1] = [before[0], before[1], before[2] + box[2], before[3]];
    } else {
      out.push(box);
    }
  }
  return out;
}

export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  deadline = Date.now() + 10_000,
): Promise<T> {
  const value = await probe();
  if (value !== undefined) return value;
  if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  return waitFor(what, probe, deadline);
}

/**
 * Types `text` in the focused field, in place of its selection, and waits until the field holds
 * it: `insertText` reaches the page by another way than input events, so a key sent right after
 * it may arrive first.
 */
export async function typed(contents: WebContents, text: string): Promise<void> {
  const before = (await contents.executeJavaScript(FOCUSED_VALUE)) as string | null;
  assert(before !== null, "no text field has the focus");
  await contents.insertText(text);
  await waitFor(`the field to hold ${JSON.stringify(text)}`, async () =>
    ((await contents.executeJavaScript(FOCUSED_VALUE)) as string | null)?.includes(text) === true
      ? true
      : undefined,
  );
}

export type CameraState = { settled: boolean; zoom: number; x: number; y: number };

export async function cameraState(running: RunningApp): Promise<CameraState> {
  const state = (await running.page.executeJavaScript(CAMERA_STATE)) as CameraState | null;
  assert(state !== null, "no camera container in the window");
  return state;
}

/** Waits for the camera to be at rest and to pass `test`. */
export async function waitForCamera(
  running: RunningApp,
  what: string,
  test: (state: CameraState) => boolean = () => true,
): Promise<CameraState> {
  return waitFor(`the camera: ${what}`, async () => {
    const state = await cameraState(running);
    return state.settled && test(state) ? state : undefined;
  });
}

/**
 * What `read` gives at each use: the page and the controller of the tab shown change as files open
 * and close, and a check keeps one name for them.
 */
export function live<T extends object>(read: () => T): T {
  return new Proxy({} as T, {
    get(_target, key) {
      const now = read();
      const value: unknown = Reflect.get(now, key, now);
      return typeof value === "function" ? value.bind(now) : value;
    },
  });
}

/** Opens the file at `path` and closes every other tab: most checks are about one document. */
export async function openFile(running: RunningApp, path: string): Promise<boolean> {
  const opened = await running.tabs.open(path);
  return (await closeOthers(running)) && opened && (await drawn(running));
}

/** As `openFile`, a new empty document written at `path` first, over the file of a check before. */
export async function newFile(running: RunningApp, path: string): Promise<boolean> {
  await writeFile(path, serializeDocument(createDocument()));
  return openFile(running, path);
}

/**
 * Waits for the first frames of the tab shown. A document answers as soon as its page loaded it,
 * before the camera goes to its place in the page's first frame: what a check measured until then
 * would be somewhere else a moment later.
 */
export async function drawn(running: RunningApp): Promise<true> {
  await running.page.executeJavaScript(NEXT_FRAMES);
  return true;
}

/** Goes to the tab of the file at `path`, as a person does: what an agent opens stays behind (#94). */
export async function goTo({ tabs, agree }: RunningApp, path: string): Promise<void> {
  const tab = tabs.at(path);
  assert(tab !== undefined && tabs.activate(tab.id), `${path} has no tab`);
  await agree(tab);
}

/** Closes every tab but the one shown. */
export async function closeOthers({ tabs }: RunningApp): Promise<boolean> {
  const others = tabs.list().filter((tab) => tab !== tabs.active);
  return (await Promise.all(others.map((tab) => tabs.close(tab.id)))).every(Boolean);
}

/**
 * Closes every tab, and waits until Home shows. The tabs are gone before the window's page is told,
 * and until then Home takes no focus: keys would go nowhere (#221).
 */
export async function closeAll({ tabs, window }: RunningApp): Promise<boolean> {
  const closed = (await Promise.all(tabs.list().map((tab) => tabs.close(tab.id)))).every(Boolean);
  if (closed) {
    await waitFor("Home to show", async () =>
      (await window.webContents.executeJavaScript(HOME_SHOWN)) === true ? true : undefined,
    );
  }
  return closed;
}

/**
 * Resizes the window's content, and waits until its page has that size. Until then the page has its
 * old layout, and what a check reads of it, the place of a card to click, is soon wrong (#214).
 */
export async function resizeContent(
  { window }: RunningApp,
  width: number,
  height: number,
): Promise<void> {
  window.setContentSize(width, height);
  await waitFor(`the window at ${width} × ${height}`, async () => {
    const size = (await window.webContents.executeJavaScript(`[innerWidth, innerHeight]`)) as [
      number,
      number,
    ];
    return size[0] === width && size[1] === height ? true : undefined;
  });
}

/**
 * Runs `body`, which resizes the window (`resizeContent`), then gives the window its size back. A
 * failure of `body` is not waited on: it is what the check reports.
 */
export async function restoringSize(
  running: RunningApp,
  body: (width: number, height: number) => Promise<void>,
): Promise<void> {
  const [width, height] = running.window.getContentSize() as [number, number];
  try {
    await body(width, height);
  } catch (error) {
    running.window.setContentSize(width, height);
    throw error;
  }
  await resizeContent(running, width, height);
}

/** Clicks the menu item of a renderer action (its ID is the action). */
export function menuAction(action: string): void {
  const item = Menu.getApplicationMenu()?.getMenuItemById(action);
  assert(item !== null && item !== undefined, `no menu item ${action}`);
  item.click();
}

/**
 * View → Zoom to 100%, then waits for the camera to be there: the boxes the scene shows are then
 * its layout's, for checks that compare them with a page that has no camera.
 */
export async function actualSize(running: RunningApp): Promise<void> {
  await openedDocument(running);
  menuAction("zoom-to-100");
  await waitForCamera(running, "at 100%", (state) => state.zoom === 1);
}

export async function snapshot(running: RunningApp): Promise<Snapshot> {
  return (await running.page.executeJavaScript(SNAPSHOT)) as Snapshot;
}

/** The document the renderer has open, once it has one. */
export async function openedDocument(running: RunningApp): Promise<Document> {
  return waitFor("the document to open", async () => {
    // The file given at the start opens on its own.
    if (running.tabs.active === null) return undefined;
    const read = await running.controller.host.read();
    return read.ok ? read.document : undefined;
  });
}

/** Counts the changes the pages ask of the server: each is one history entry, saved once. */
export function countChanges(): { readonly count: number; stop(): void } {
  let count = 0;
  const listener = (_event: unknown, message: { type?: unknown; text?: unknown }) => {
    if (message.type !== "link-text" || typeof message.text !== "string") return;
    if ((JSON.parse(message.text) as { type: string }).type === "operation") count++;
  };
  ipcMain.on(TO_MAIN, listener);
  return {
    get count() {
      return count;
    },
    stop: () => void ipcMain.removeListener(TO_MAIN, listener),
  };
}

export async function execute(
  running: RunningApp,
  name: string,
  input: unknown,
): Promise<Record<string, unknown>> {
  const result = await running.controller.host.execute(name as "createPage", input, AGENT);
  assert(result.ok, `${name} failed`, result);
  return result.output as Record<string, unknown>;
}

/** Checks that the scene shows exactly the nodes of the document's shown page, as the document says. */
export function assertSceneMatches(doc: Document, scene: Snapshot, pageId: string): void {
  const expected: NodeId[] = [];
  const stack = getChildren(doc, pageId).toReversed();
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    expected.push(id);
    stack.push(...getChildren(doc, id).toReversed());
  }
  assertEqual(
    scene.nodes.map((node) => node.id),
    expected,
    "the scene's elements, in document order",
  );
  for (const element of scene.nodes) {
    const node = doc.nodes[element.id];
    assert(node !== undefined, `unknown node ${element.id}`);
    const style = serializeInlineStyle(node.styles);
    const shown = node.hidden
      ? `${style === "" ? "" : `${style}; `}display: none !important`
      : style;
    assertEqual(element.tag, node.tag, `tag of ${element.id}`);
    assertEqual(element.style ?? "", shown, `style of ${element.id}`);
    // An Svg's root also carries its markup's root attributes, and its children are the markup's.
    const markup = node.type === "Svg" ? parseSvg(node.markup) : undefined;
    assert(node.type !== "Svg" || markup !== undefined, `markup of ${element.id} does not parse`);
    assertEqual(
      element.namespace,
      node.type === "Svg" ? SVG_NAMESPACE : "http://www.w3.org/1999/xhtml",
      `namespace of ${element.id}`,
    );
    // `data-od-missing` is the scene's mark of an image that failed to load, not the document's.
    assertEqual(
      element.attributes
        .filter((name) => name !== "style" && name !== "data-od-missing")
        .toSorted(),
      node.type === "Image"
        ? ["alt", "data-od-id", "src"]
        : ["data-od-id", ...(markup?.attributes.map(([name]) => name) ?? [])].toSorted(),
      `attributes of ${element.id}`,
    );
    if (node.type === "Text") assertEqual(element.text, node.text, `text of ${element.id}`);
    if (node.type === "Image") {
      // Its address on the page's own origin, by the same hash.
      const { pathname } = new URL(element.src ?? "", "app://renderer");
      const hash = pathname.startsWith("/sync/") ? pathname.split("/").at(-1) : undefined;
      assertEqual(`asset://${hash}`, node.src, `src of ${element.id}`);
    }
    assertEqual(
      element.children,
      markup === undefined ? getChildren(doc, element.id) : markup.children.map(() => null),
      `children of ${element.id}`,
    );
  }
}

/**
 * Puts a new artboard back in block flow: it is a flex column (#122), and checks that compare its
 * content with HTML laid out at the top of a blank page need the flow of that page.
 */
export function inBlockFlow(
  exec: (name: string, input: unknown) => Record<string, string>,
  board: string,
): void {
  exec("setStyles", { nodeIds: [board], declarations: [{ property: "display", value: null }] });
}

/**
 * Builds a document with commands, as the app would, and writes it to `path`. Two written with the
 * same `suffix` share their IDs, as a file and its copy do.
 */
export async function writeDocument(
  path: string,
  build: (exec: (name: string, input: unknown) => Record<string, string>) => void,
  suffix = "smoke",
): Promise<Document> {
  const doc = createDocument();
  const session = createSession({ document: doc, sessionSuffix: suffix });
  let time = 0;
  build((name, input) => {
    const result = session.execute(name, input, { author: AGENT, time: (time += 1000) });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as Record<string, string>;
  });
  await writeFile(path, serializeDocument(doc));
  return doc;
}

/** Presses what is named `label` in a page, or in its dialog, once it may be. */
export const press = (page: WebContents, label: string) =>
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

/** The words of `selector` in a page, empty while it does not show. */
export const textOf = (page: WebContents, selector: string) =>
  page.executeJavaScript(
    `(() => {
      const found = document.querySelector(${JSON.stringify(selector)});
      return found !== null && found.checkVisibility() ? found.textContent : "";
    })()`,
  ) as Promise<string>;

/** Waits for `selector` of a page to say `text`, and gives all it says. */
export const says = (page: WebContents, selector: string, text: string) =>
  waitFor(`“${text}” in ${selector}`, async () => {
    const said = await textOf(page, selector);
    return said.includes(text) ? said : undefined;
  });
