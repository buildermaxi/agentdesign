// Drives the page of a browser, its host 150 ms away (#267), with real input, in real Electron: see
// `scripts/latency.ts`. For each round-trip time it loads the page again, does each scenario, checks
// that both sides end the same, and reads from the page's trace when things were painted.

import { app, BrowserWindow, type WebContents } from "electron";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LatencyPage, TraceEvent } from "../../../../scripts/latency-page.ts";
import { click, key, type Modifier, sendEvents, typeText } from "../smoke/input.ts";

const DIST = dirname(fileURLToPath(import.meta.url));
const RTTS_MS = [0, 150];
const WORDS = "Typed over the wire";
/** Between two keys: a fast typist, so that several fall in one round trip. */
const KEY_MS = 25;
const MOVES = 40;
const MOVE_PX = 3;
const MOVE_MS = 16;
/** Longer than any wait here: every answer has come. */
const DEADLINE_MS = 10_000;
/** ⌘ on a Mac, Ctrl elsewhere: a click with it selects the deepest node. */
const DEEP: Modifier = process.platform === "darwin" ? "meta" : "control";

type Measured = {
  /** A round trip: nothing the host says of the gesture could be here before. */
  roundTripMs: number;
  /** In the first one: the edits already on screen, the frames, and the longest gap between two. */
  editsPainted: number;
  frames: number;
  worstFrameMs: number;
  /** Over the whole gesture, from an input to the second frame after the edit it made. */
  edits: number;
  medianPaintMs: number;
  worstPaintMs: number;
  /** What the gesture sent to the host before it ended, and the size of its commit. */
  sentDuring: string[];
  commitBytes: number;
};
type Scenario = { name: string; rttMs: number; measured: Measured | null; trace: TraceEvent[] };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value: number) => Math.round(value * 10) / 10;

function assert(condition: unknown, message: string): asserts condition {
  if (condition !== true) throw new Error(message);
}

/** Reads `latency` in the page, or calls it. */
async function ask<K extends keyof LatencyPage>(
  contents: WebContents,
  name: K,
  ...args: LatencyPage[K] extends (...args: infer A) => unknown ? A : []
): Promise<LatencyPage[K] extends (...args: never) => infer R ? R : LatencyPage[K]> {
  const list = args.map((arg) => JSON.stringify(arg)).join(", ");
  return contents.executeJavaScript(
    `typeof latency.${name} === "function" ? latency.${name}(${list}) : latency.${name}`,
  );
}

async function until(what: string, probe: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  // oxlint-disable-next-line no-await-in-loop -- polling: one probe after the other
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    // oxlint-disable-next-line no-await-in-loop -- polling: one probe after the other
    await sleep(10);
  }
}

/** The center of node `id` on screen. */
async function centerOf(contents: WebContents, id: string): Promise<[number, number]> {
  return contents.executeJavaScript(`(() => {
    const box = document.querySelector('[data-od-id="${id}"]').getBoundingClientRect();
    return [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)];
  })()`);
}

/** Every operation answered, and the two sides the same. Returns the design. */
async function settled(contents: WebContents) {
  await until("the host's answers", async () => (await ask(contents, "view")).pending === 0);
  await until("the end of the gesture", async () => !(await ask(contents, "host")).reserved);
  // The selection is the last message sent.
  const selection = JSON.stringify(await ask(contents, "selection"));
  await until(
    "the host to have the selection",
    async () => JSON.stringify((await ask(contents, "host")).selection) === selection,
  );
  const [view, host] = [await ask(contents, "view"), await ask(contents, "host")];
  assert(view.text === host.text, "The view and the host do not hold the same document.");
  return { ...host, drafts: view.drafts };
}

/** How many texts of the design are exactly `words`. */
const newTexts = (text: string, words: string) => text.split(JSON.stringify(words)).length - 1;

/** What the trace of one gesture says. */
function measure(trace: readonly TraceEvent[], rttMs: number): Measured {
  const frames = trace.filter((event) => event.kind === "frame").map(({ at }) => at);
  const links = trace.filter((event) => event.kind === "link");
  const begun = links.find(({ type, what }) => type === "reserve" && what === "sent")?.at;
  const commit = links.find(({ type, what }) => type === "operation" && what === "sent");
  // What changes later is no input's: a mark on the canvas, the text left.
  const edits = trace.filter(({ at, kind }) => kind === "edit" && at <= (commit?.at ?? 0));
  // Nothing answers a reservation: the first answer there could have been.
  if (begun === undefined || commit === undefined || edits.length === 0) {
    throw new Error("The trace has no reservation, no commit or no edit.");
  }
  const answer = begun + rttMs;
  const paintedAt = (edit: number) => frames.filter((at) => at >= edit)[1] ?? Infinity;
  const paints = edits.map(({ at }) => {
    const input = trace.findLast((event) => event.kind === "input" && event.at <= at);
    return paintedAt(at) - (input?.at ?? at);
  });
  const during = [begun, ...frames.filter((at) => at > begun && at < answer), answer];
  const gaps = during.slice(1).map((at, i) => at - during[i]!);
  return {
    roundTripMs: rttMs,
    editsPainted: edits.filter(({ at }) => paintedAt(at) < answer).length,
    frames: during.length - 2,
    worstFrameMs: round(Math.max(...gaps)),
    edits: edits.length,
    medianPaintMs: round(paints.toSorted((a, b) => a - b)[Math.floor(paints.length / 2)]!),
    worstPaintMs: round(Math.max(...paints)),
    sentDuring: links
      .filter(({ what, to, at }) => what === "sent" && to === "host" && at < commit.at)
      .map(({ type }) => type),
    commitBytes: commit.bytes,
  };
}

async function openText(contents: WebContents, below: readonly number[]): Promise<void> {
  await key(contents, "t");
  await click(contents, [below[0]!, below[1]! + 40]);
  assert((await ask(contents, "view")).editing, "The new text is not being edited.");
}

async function scenarios(contents: WebContents, rttMs: number): Promise<Scenario[]> {
  const done: Scenario[] = [];
  const ids = await ask(contents, "ids");
  const title = await centerOf(contents, ids.title);
  const record = async (name: string, timed: boolean) => {
    const trace = await ask(contents, "trace");
    done.push({ name, rttMs, measured: timed ? measure(trace, rttMs) : null, trace });
  };
  await ask(contents, "trace");
  await openText(contents, title);
  for (const letter of WORDS) {
    // oxlint-disable-next-line no-await-in-loop -- one key after the other, as a person types
    await typeText(contents, letter);
    // oxlint-disable-next-line no-await-in-loop -- one key after the other, as a person types
    await sleep(KEY_MS);
  }
  await key(contents, "Escape");
  let host = await settled(contents);
  await record("a new text", true);
  assert(newTexts(host.text, WORDS) === 1, "The host does not have the new text.");
  assert((await ask(contents, "entries")) === 1, "Typing is not one history entry.");

  const [x, y] = await centerOf(contents, ids.card);
  await click(contents, [x, y], [DEEP]);
  await settled(contents);
  await ask(contents, "trace");
  const button = { button: "left", clickCount: 1 } as const;
  await sendEvents(contents, [
    { type: "mouseMove", x, y, modifiers: ["alt"] },
    { type: "mouseDown", x, y, ...button, modifiers: ["alt"] },
  ]);
  for (let i = 1; i <= MOVES; i++) {
    const modifiers: ("alt" | "leftbuttondown")[] = ["alt", "leftbuttondown"];
    contents.sendInputEvent({ type: "mouseMove", x: x + i * MOVE_PX, y, modifiers });
    // oxlint-disable-next-line no-await-in-loop -- events spaced in time, as a pointer sends them
    await sleep(MOVE_MS);
  }
  await sendEvents(contents, [
    { type: "mouseUp", x: x + MOVES * MOVE_PX, y, ...button, modifiers: ["alt"] },
  ]);
  host = await settled(contents);
  await record("an Alt-drag", true);
  assert(host.selection.length === 1 && host.selection[0] !== ids.card, "No copy is selected.");
  assert((await ask(contents, "entries")) === 2, "The Alt-drag is not one history entry.");

  const { revision } = host;
  await openText(contents, title);
  await key(contents, "Escape");
  await openText(contents, title);
  await typeText(contents, "again");
  await key(contents, "Escape");
  host = await settled(contents);
  await record("a creation cancelled, then another", false);
  assert(host.revision === revision + 1, "The cancelled creation reached the host.");
  assert(newTexts(host.text, "again") === 1, "The text made after a cancelled one is not there.");
  assert((await ask(contents, "entries")) === 3, "Escape left a history entry.");

  await openText(contents, title);
  const declarations = [{ property: "background-color", value: "#ef4444" }];
  await ask(contents, "agent", "setStyles", { nodeIds: [ids.card], declarations });
  await typeText(contents, "with an agent");
  await key(contents, "Escape");
  host = await settled(contents);
  await record("an agent's write before the reservation", false);
  assert(newTexts(host.text, "with an agent") === 1, "The text typed beside an agent is lost.");
  assert(host.text.includes("ef4444"), "The agent's write is lost.");
  assert(host.drafts.length === 0, "A write elsewhere made a draft.");

  await openText(contents, title);
  await typeText(contents, "once");
  const before = host.revision;
  await key(contents, "Escape");
  // In the page, at the moment the host has it: its answer is on its way.
  await contents.executeJavaScript(`new Promise((resolve) => {
    const cut = () => {
      if (latency.host().revision === ${before}) return setTimeout(cut, 0);
      resolve(latency.drop());
    };
    cut();
  })`);
  await sleep(300);
  await ask(contents, "restore");
  host = await settled(contents);
  await record("the link cut after the commit", false);
  assert(host.revision === before + 1, "The commit ran again once connected.");
  assert(newTexts(host.text, "once") === 1, "There is not exactly one text after the cut.");
  return done;
}

async function run(): Promise<void> {
  const out = process.argv.find((arg) => arg.startsWith("--out="))?.slice("--out=".length);
  if (out === undefined) throw new Error("No --out.");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  await app.whenReady();
  const window = new BrowserWindow({ width: 1280, height: 800 });
  const { webContents: contents } = window;
  const all: Scenario[] = [];
  for (const rtt of RTTS_MS) {
    // oxlint-disable-next-line no-await-in-loop -- one run at a time: two would measure each other
    await window.loadFile(join(DIST, "latency/index.html"), {
      query: { rtt: String(rtt) },
      hash: encodeURIComponent("/designs/latency.opendesign"),
    });
    window.focus();
    contents.focus();
    // oxlint-disable-next-line no-await-in-loop -- one run at a time
    await until("the design", () =>
      contents.executeJavaScript(`document.querySelector("[data-od-id]") !== null`),
    );
    // The camera, and the fonts of the first texts.
    // oxlint-disable-next-line no-await-in-loop -- one run at a time
    await sleep(500);
    // oxlint-disable-next-line no-await-in-loop -- one run at a time
    all.push(...(await scenarios(contents, rtt)));
  }
  await writeFile(out, `${JSON.stringify(all, null, 1)}\n`);
  for (const { name, rttMs, measured } of all) {
    console.log(`✓ ${rttMs} ms · ${name}`);
    if (measured !== null) console.log(`  ${JSON.stringify(measured)}`);
    // The point of it all: with the host away, what the person did shows before it answers.
    if (measured === null || rttMs === 0) continue;
    assert(measured.editsPainted >= 2, `${name}: nothing was painted before an answer could come.`);
    assert(measured.worstPaintMs < rttMs, `${name}: an edit waited for the network.`);
  }
  console.log(`Trace: ${out}`);
}

run().then(
  () => app.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    app.exit(1);
  },
);
