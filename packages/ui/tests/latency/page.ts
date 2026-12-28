// The page of `bun run latency`: the page of a browser on real timers, its host in it, with a trace of
// what the person did, what was painted and what crossed the link. `packages/desktop/tests/latency`
// drives it, and reads it through `window.latency`.

import {
  type Author,
  type CommandName,
  createDocument,
  createSession,
  type Document,
  serializeDocument,
  type Timers,
} from "@opendesign/core";
import { createHost } from "./host.ts";
import { createLink } from "./link.ts";
import type { LatencyPage, TraceEvent } from "../../../../scripts/latency-page.ts";
import { createView } from "./view.ts";

const AGENT: Author = { kind: "agent", id: "claude" };

/** A screen of 400 × 300 with a title in its flow, and a card placed in it. */
function sample(): { document: Document; ids: LatencyPage["ids"] } {
  const { document, execute } = createSession({
    document: createDocument(),
    sessionSuffix: "sample",
  });
  const run = (name: CommandName, input: unknown): Record<string, string> => {
    const result = execute(name, input, { author: AGENT, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return result.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "Home" });
  const style = "padding: 24px";
  const screen = run("createArtboard", { pageId, name: "Screen", width: 400, height: 300, style });
  const parent = screen.nodeId!;
  const title = run("createNode", { parent, type: "Text", tag: "p", text: "Title" }).nodeId!;
  const card = run("createNode", { parent, type: "Frame", tag: "div", name: "Card" }).nodeId!;
  const place = {
    position: "absolute",
    left: "40px",
    top: "160px",
    width: "80px",
    height: "80px",
    "background-color": "#3b82f6",
  };
  const declarations = Object.entries(place).map(([property, value]) => ({ property, value }));
  run("setStyles", { nodeIds: [card], declarations });
  return { document, ids: { screen: parent, title, card } };
}

const timers: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};
let trace: TraceEvent[] = [];
const at = () => performance.now();
for (const type of ["keydown", "pointerdown", "pointermove", "pointerup"]) {
  addEventListener(type, () => trace.push({ at: at(), kind: "input", type }), true);
}
const frame = () => {
  trace.push({ at: at(), kind: "frame" });
  requestAnimationFrame(frame);
};
requestAnimationFrame(frame);

const { document: start, ids } = sample();
const now = () => Date.now();
const host = createHost({ document: start, sessionSuffix: "view00", timers, now });
const link = createLink({
  delayMs: Number(new URLSearchParams(location.search).get("rtt")) / 2,
  timers,
  host,
  onEvent: ({ what, to, message: { type }, bytes }) =>
    trace.push({ at: at(), kind: "link", what, to, type, bytes }),
});
const view = createView({ container: document.body, link, timers, now, suffix: "view01" });
// What the person did reached the canvas: told right after the event that did it.
new MutationObserver(() => trace.push({ at: at(), kind: "edit" })).observe(
  document.querySelector(".od-document")!,
  { subtree: true, childList: true, characterData: true, attributes: true },
);

const latency: LatencyPage = {
  ids,
  trace() {
    const taken = trace;
    trace = [];
    return taken;
  },
  selection: () => [...view.selection()],
  host: () => ({
    text: serializeDocument(host.session.document),
    selection: host.selection(),
    revision: host.revision,
    reserved: host.reserved,
  }),
  view: () => ({
    text: serializeDocument(view.document),
    pending: view.pending,
    drafts: view.drafts.map((draft) => draft.texts),
    editing: document.querySelector(".od-text") !== null,
  }),
  entries() {
    let count = 0;
    while (host.session.undo().ok) count++;
    for (let i = 0; i < count; i++) host.session.redo();
    return count;
  },
  agent(name: CommandName, input) {
    const { result } = host.write(AGENT, name, input);
    if (result?.ok === false) throw new Error(result.message);
  },
  drop: () => link.drop(),
  restore: () => link.restore(),
};
Object.assign(window, { latency });
