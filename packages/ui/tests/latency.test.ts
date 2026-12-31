// Editing from a page whose host is 150 ms away (#267), on a clock the test moves: the page of a
// browser and its client as they are, and a host in memory by the rules of the server. What each
// part shows: `docs/shared-editing.md`; `bun run latency` measures the paints.

import { afterEach, describe, expect, test } from "bun:test";
import {
  AGENT_WAIT_MS,
  type Author,
  canonicalJson,
  type CommandName,
  createDocument,
  createSession,
  type Document,
  getChildren,
  type JsonValue,
  type NodeId,
  openDocument,
  serializeDocument,
  type SyncChange,
  validateDocument,
} from "@opendesign/core";
import { seededRandom } from "@opendesign/core/testing";
import type { Window } from "happy-dom";
import { GESTURE_IDLE_MS, type Renderer, startRenderer } from "../src/app.ts";
import type { Rect } from "../src/camera.ts";
import { EMPTY_METRICS } from "../src/metrics.ts";
import { createScene } from "../src/scene.ts";
import { manualTimers, page, settle } from "./helpers.ts";
import { createHost } from "./latency/host.ts";
import { createLink, type LinkEvent } from "./latency/link.ts";
import { localHost } from "./local-host.ts";
import { createView, PATH, type View } from "./latency/view.ts";

const RTT_MS = 150;
const STEP_MS = 5;
const AGENT: Author = { kind: "agent", id: "claude" };

const started: Renderer[] = [];
afterEach(() => {
  // Ends the text being edited: ProseMirror looks at its page 20 ms after a focus, and it closes now.
  for (const renderer of started.splice(0)) renderer.leave();
  // ProseMirror reads `window` and `document` as globals: they are the test's page, for the test.
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");
});

/**
 * Artboard A (0, 0, 300 × 200) holding Title, a Text (10, 10, 100 × 20), Card and Other, two
 * absolute frames of 40 × 40 at (10, 100) and (100, 100), Card holding Inner; and artboard B at
 * (400, 0).
 */
function sample(): { text: string; ids: Record<string, NodeId>; pageId: string } {
  const session = createSession({ document: createDocument(), sessionSuffix: "sample" });
  const run = (name: CommandName, input: unknown): Record<string, string> => {
    const result = session.execute(name, input, { author: AGENT, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return result.output as Record<string, string>;
  };
  const pageId = run("createPage", { name: "Home" }).pageId!;
  const ids: Record<string, NodeId> = {};
  for (const [name, x] of [
    ["A", 0],
    ["B", 400],
  ] as const) {
    const position = { x, y: 0 };
    ids[name] = run("createArtboard", { pageId, name, width: 300, height: 200, position }).nodeId!;
  }
  const node = (parent: string, type: string, name: string, text?: string) => {
    const input = { parent: ids[parent], type, tag: "div", name, text };
    ids[name] = run("createNode", input).nodeId!;
  };
  node("A", "Text", "Title", "Hello");
  for (const [name, left] of [
    ["Card", 10],
    ["Other", 100],
  ] as const) {
    node("A", "Frame", name);
    const place = { position: "absolute", left: `${left}px`, top: "100px", width: "40px" };
    const declarations = Object.entries(place).map(([property, value]) => ({ property, value }));
    run("setStyles", { nodeIds: [ids[name]], declarations });
  }
  node("Card", "Frame", "Inner");
  return { text: serializeDocument(session.document), ids, pageId };
}

const LAYOUT: Record<string, Rect> = {
  A: { x: 0, y: 0, width: 300, height: 200 },
  B: { x: 400, y: 0, width: 300, height: 200 },
  Title: { x: 10, y: 10, width: 100, height: 20 },
  Card: { x: 10, y: 100, width: 40, height: 40 },
  Inner: { x: 12, y: 102, width: 5, height: 5 },
  Other: { x: 100, y: 100, width: 40, height: 40 },
};

/** Boxes and metrics by node name: happy-dom lays nothing out. A new text is under Title. */
function geometry(document: () => Document) {
  const boxOf = (id: NodeId): Rect =>
    LAYOUT[document().nodes[id]?.name ?? ""] ?? { x: 10, y: 60, width: 40, height: 20 };
  return {
    isMac: false,
    measure: (_layer: Element, elements: ReadonlyMap<NodeId, Element>) =>
      new Map([...elements.keys()].map((id) => [id, boxOf(id)] as const)),
    metrics: (id: NodeId) => ({
      ...EMPTY_METRICS,
      placement: { block: { width: 300, height: 200 }, box: boxOf(id) },
    }),
  };
}

/** The input of a person on `container`: the same on the page and on the app. */
function hands(window: Window, container: HTMLElement) {
  Object.assign(globalThis, { window, document: window.document });
  const pointer = (type: string, [x, y]: readonly [number, number], init: object = {}) => {
    const at = { clientX: x, clientY: y, button: 0, pointerId: 1, bubbles: true, cancelable: true };
    container
      .querySelector(".od-viewport")!
      .dispatchEvent(new window.PointerEvent(`pointer${type}`, { ...at, ...init }) as never);
  };
  const typing = () => container.querySelector<HTMLElement>(".od-text");
  let scrubbed: Element | null = null;
  return {
    pointer,
    typing,
    click(at: readonly [number, number], init: object = {}) {
      pointer("down", at, init);
      pointer("up", at, init);
    },
    /** A key on the canvas, or in the text being edited. */
    key(key: string, init: object = {}) {
      const target = typing() ?? window;
      for (const type of ["keydown", "keyup"]) {
        const event = new window.KeyboardEvent(type, {
          key,
          bubbles: true,
          cancelable: true,
          ...init,
        });
        target.dispatchEvent(event as never);
      }
    },
    /** Drags the label of the first number of the panel to `x`, wherever the panel puts it then. */
    scrub(type: string, x: number) {
      const at = { clientX: x, clientY: 0, button: 0, pointerId: 1, bubbles: true };
      if (type === "down") {
        scrubbed = container.querySelector(".od-cell-icon[data-scrub], .od-label[data-scrub]");
      }
      scrubbed!.dispatchEvent(new window.PointerEvent(`pointer${type}`, at) as never);
    },
    /** A paste on the canvas. */
    paste(html: string) {
      const event = new window.Event("paste", { bubbles: true, cancelable: true });
      const getData = (type: string) => (type === "text/html" ? html : "");
      Object.defineProperty(event, "clipboardData", { value: { getData, files: [] } });
      window.document.dispatchEvent(event as never);
    },
    /** Text put in at the caret: a paste, which happy-dom has, is the transaction a key makes. */
    type(text: string) {
      const event = new window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
      typing()!.dispatchEvent(event as never);
    },
  };
}

async function remote() {
  const { window, container } = page();
  window.happyDOM.setURL(`http://127.0.0.1:7431/#${encodeURIComponent(PATH)}`);
  const start = sample();
  const clock = manualTimers();
  let time = 0;
  const events: LinkEvent[] = [];
  const now = () => time;
  const { timers } = clock;
  const source = openDocument(start.text);
  if (!source.ok) throw new Error(source.message);
  const host = createHost({ document: source.document, sessionSuffix: "view00", timers, now });
  const link = createLink({
    delayMs: RTT_MS / 2,
    timers,
    host,
    onEvent: (event) => events.push(event),
  });
  const view: View = createView({
    container,
    link,
    timers,
    now,
    suffix: "view01",
    editor: { ...geometry(() => view.document), timers },
  });
  started.push(view.renderer);
  const pass = (ms: number) => {
    for (let passed = 0; passed < ms; passed += STEP_MS) {
      time += STEP_MS;
      clock.advance(STEP_MS);
    }
  };
  // The document comes by a promise, once: what follows is all on the clock.
  for (let trips = 0; trips < 4; trips++) {
    pass(RTT_MS);
    // oxlint-disable-next-line no-await-in-loop -- in the order of the clock
    await settle();
  }
  events.length = 0;
  const { ids } = start;
  const agent = (name: CommandName, input: unknown) => {
    const write = host.write(AGENT, name, input);
    if (write.result?.ok === false) throw new Error(write.result.message);
    return write;
  };
  const arrived = (type: string) =>
    events.filter(({ what, message }) => what === "arrived" && message.type === type);
  return {
    window,
    container,
    ...hands(window, container),
    ...start,
    host,
    view,
    link,
    events,
    pass,
    /** An agent's write, which the document must accept, at once or later. */
    agent,
    style: (name: string, property: string, value: string) =>
      agent("setStyles", {
        nodeIds: [ids[name]],
        declarations: [{ property, value }],
      }),
    /** The messages of `type` that reached `to`. */
    arrived,
    /** The link is back, and the view just said so: the host has not answered. */
    back() {
      const hellos = arrived("hello").length;
      link.restore();
      for (let ms = 0; arrived("hello").length === hellos; ms += STEP_MS) {
        if (ms > 30_000) throw new Error("The view did not come back.");
        pass(STEP_MS);
      }
    },
    /** The new nodes, in the document shown and in the host's: they must be the same. */
    created() {
      return { shown: madeIn(view.document), held: madeIn(host.session.document) };
    },
    /** Everything answered: the two sides hold the same document and the same selection. */
    settled() {
      pass(3 * RTT_MS);
      // A link that was cut is made again when the client tries.
      for (let ms = 0; ms < 30_000 && view.shared.client.status.state !== "live"; ms += RTT_MS) {
        pass(3 * RTT_MS);
      }
      expect(view.pending).toBe(0);
      expect(host.reserved).toBe(false);
      expect(json(view.document)).toBe(json(host.session.document));
      expect(validateDocument(host.session.document).ok).toBe(true);
      expect(canvasOf(container.querySelector(".od-canvas")!)).toEqual(
        canvasOf(drawn(host.session.document)),
      );
      expect(json(view.shared.client.document!)).toBe(json(host.session.document));
      expect(host.selection()).toEqual([...view.selection()]);
    },
    /** How many times the host's history can be undone. */
    entries() {
      const { session } = host;
      let count = 0;
      while (session.undo().ok) count++;
      for (let i = 0; i < count; i++) session.redo();
      return count;
    },
  };
}

/** The nodes on the canvas of a page: what the patches it was told made of them. */
const canvasOf = (container: Element) =>
  Array.from(container.querySelectorAll("[data-od-id]"), (element) => ({
    id: element.getAttribute("data-od-id"),
    in: element.parentElement?.closest("[data-od-id]")?.getAttribute("data-od-id"),
    style: element.getAttribute("style"),
    text: element.children.length === 0 ? element.textContent : "",
  }));
/** A canvas that never showed anything else than `doc`. */
function drawn(doc: Document): HTMLElement {
  const { container } = page();
  createScene(container, doc);
  return container;
}

type Remote = Awaited<ReturnType<typeof remote>>;

/** The nodes that are not the sample's. */
const madeIn = (doc: Document) =>
  Object.keys(doc.nodes)
    .filter((id) => !id.endsWith("-sample"))
    .toSorted();
const json = (doc: Document) => canonicalJson(doc as unknown as JsonValue);
const textOf = (doc: Document, id: NodeId) =>
  (doc.nodes[id] as { text?: string } | undefined)?.text;
const ALT = { altKey: true };

/** The `T` tool, then a click under Title. */
function createText(p: Pick<ReturnType<typeof hands>, "key" | "click">) {
  p.key("t");
  p.click([60, 60]);
}

describe("nothing waits for the network", () => {
  test("a text is created and typed in before the first reply", async () => {
    const p = await remote();
    createText(p);
    expect(p.view.selection()).toEqual(["1-view011"]);
    for (const letter of "Hey") p.type(letter);
    expect(textOf(p.view.document, "1-view011")).toBe("Hey");
    // No time went by: the host has not even heard of it.
    expect(p.host.reserved).toBe(false);
    p.key("Escape");
    p.pass(RTT_MS / 2);
    expect(textOf(p.host.session.document, "1-view011")).toBe("Hey");
    p.settled();
    expect(p.host.selection()).toEqual(["1-view011"]);
    expect(p.entries()).toBe(1);
  });

  test("Alt-drag moves its copy at every move, and sends nothing while it does", async () => {
    const p = await remote();
    p.click([200, 150]);
    p.click([30, 130], { ctrlKey: true });
    expect(p.view.selection()).toEqual([p.ids.Card!]);
    p.pass(RTT_MS);
    p.events.length = 0;
    p.pointer("down", [30, 130], ALT);
    const lefts: string[] = [];
    for (let x = 35; x <= 60; x += 5) {
      p.pointer("move", [x, 130], { ...ALT, ctrlKey: true });
      const [copy] = p.view.selection();
      lefts.push(p.view.document.nodes[copy!]!.styles.left!);
    }
    expect(lefts).toEqual(["15px", "20px", "25px", "30px", "35px", "40px"]);
    // The reservation, and the copy selected: the moves stay here.
    expect(p.events.map(({ message }) => message.type)).toEqual(["reserve", "selection"]);
    p.pointer("up", [60, 130], ALT);
    p.settled();
    // Card and Inner, in the order the command makes them.
    expect(p.created().held).toEqual(["1-view011", "2-view011"]);
    expect(p.host.session.document.nodes["1-view011"]!.styles.left).toBe("40px");
    expect(p.host.session.document.nodes[p.ids.Card!]!.styles.left).toBe("10px");
    expect(p.entries()).toBe(1);
  });

  test("a new text is dragged with Alt before the host has it", async () => {
    const p = await remote();
    createText(p);
    p.type("Note");
    p.key("Escape");
    p.pointer("down", [30, 70], ALT);
    p.pointer("move", [30, 95], ALT);
    p.pointer("up", [30, 95], ALT);
    expect(p.host.revision).toBe(0);
    expect(p.view.pending).toBe(2);
    p.settled();
    expect(p.created().held).toEqual(["1-view011", "1-view012"]);
    expect(p.created().held.map((id) => textOf(p.host.session.document, id))).toEqual([
      "Note",
      "Note",
    ]);
    expect(p.host.selection()).toEqual(["1-view012"]);
    expect(p.entries()).toBe(2);
  });

  test("typing goes on in a text whose creation was committed idle, before its answer", async () => {
    const p = await remote();
    createText(p);
    p.type("One");
    p.pass(GESTURE_IDLE_MS);
    expect(p.view.pending).toBe(1);
    p.type(" two");
    p.key("Escape");
    p.settled();
    expect(textOf(p.host.session.document, "1-view011")).toBe("One two");
    expect(p.entries()).toBe(2);
  });
});

/** The same design with nothing between the hand and the document: what every other view must equal. */
function local() {
  const { window, container } = page();
  const start = sample();
  const clock = manualTimers();
  const host = localHost(() => renderer, { now: () => 0, timers: clock.timers, suffix: "view011" });
  let doc = createDocument();
  const renderer: Renderer = startRenderer({
    container,
    now: () => 0,
    timers: clock.timers,
    editor: { ...geometry(() => doc), timers: clock.timers },
    bridge: { send: () => {}, onMessage: () => {} },
  });
  started.push(renderer);
  const parsed = openDocument(start.text);
  if (!parsed.ok) throw new Error(parsed.message);
  doc = parsed.document;
  host.load(start.text);
  return { ...hands(window, container), host };
}

type Hands = ReturnType<typeof hands>;
const selectCard = (p: Hands) => p.click([30, 130], { ctrlKey: true });

/** What a person does with one hand, each up to its last move: `end` lets go. */
const GESTURES: readonly [string, (p: Hands) => void | Promise<void>, (p: Hands) => void][] = [
  [
    "a new text",
    (p) => {
      createText(p);
      p.type("Hello");
    },
    (p) => p.key("Escape"),
  ],
  [
    "an Alt-drag of an artboard",
    (p) => {
      p.click([200, 150]);
      p.pointer("down", [200, 150], ALT);
      for (const y of [200, 333, 460]) p.pointer("move", [210, y], ALT);
    },
    (p) => p.pointer("up", [210, 460], ALT),
  ],
  [
    "an Alt-drag in the flow",
    (p) => {
      p.click([30, 20], { ctrlKey: true });
      p.pointer("down", [30, 20], ALT);
      p.pointer("move", [30, 90], ALT);
    },
    (p) => p.pointer("up", [30, 90], ALT),
  ],
  [
    "a drag",
    (p) => {
      selectCard(p);
      p.pointer("down", [30, 130]);
      for (const x of [40, 60, 77]) p.pointer("move", [x, 135], { ctrlKey: true });
    },
    (p) => p.pointer("up", [77, 135]),
  ],
  [
    "a resize",
    (p) => {
      selectCard(p);
      p.pointer("down", [50, 140]);
      for (const x of [60, 70, 83]) p.pointer("move", [x, 171], { ctrlKey: true });
    },
    (p) => p.pointer("up", [83, 171]),
  ],
  [
    "a scrub of a property",
    async (p) => {
      selectCard(p);
      await settle();
      p.scrub("down", 0);
      for (const x of [1, 2, 9]) p.scrub("move", x);
    },
    (p) => p.scrub("up", 9),
  ],
];

describe("the result is the app's, on screen before the host heard of it", () => {
  test.each([
    ...GESTURES.map(
      ([name, act, end]) =>
        [
          name,
          async (p: Hands) => {
            await act(p);
            end(p);
          },
        ] as const,
    ),
    [
      "nudges",
      (p: Hands) => {
        selectCard(p);
        for (let i = 0; i < 3; i++) p.key("ArrowRight");
        p.key("Escape");
      },
    ] as const,
    [
      "a deletion",
      (p: Hands) => {
        selectCard(p);
        p.key("Delete");
      },
    ] as const,
    [
      "a paste",
      async (p: Hands) => {
        selectCard(p);
        p.paste("<p style='color: red'>Pasted</p>");
        await settle();
      },
    ] as const,
  ])("%s", async (_name, act) => {
    const app = local();
    await act(app);
    // One save: one gesture.
    expect(app.host.made).toBe(1);
    const p = await remote();
    await act(p);
    expect(p.host.revision).toBe(0);
    expect(serializeDocument(p.view.document)).toBe(serializeDocument(app.host.last));
    p.settled();
    expect(serializeDocument(p.host.session.document)).toBe(serializeDocument(app.host.last));
    expect(p.entries()).toBe(1);
  });
});

// In the flow, only the end of a drag changes anything.
const LEFT_HALF_WAY = GESTURES.filter(([name]) => name !== "an Alt-drag in the flow");
test.each(LEFT_HALF_WAY)("%s, left by an undo half way, never was", async (_name, act, end) => {
  const p = await remote();
  await act(p);
  expect(serializeDocument(p.view.document)).not.toBe(p.text);
  p.pass(RTT_MS);
  expect(p.host.reserved).toBe(true);
  p.view.renderer.history("undo");
  expect(serializeDocument(p.view.document)).toBe(p.text);
  end(p);
  p.settled();
  expect(p.host.revision).toBe(0);
  expect(p.arrived("operation")).toEqual([]);
});

describe("a drag in the panel stopped while the pointer is down goes no further", () => {
  test.each([
    ["by an undo", (p: Remote) => p.view.renderer.history("undo"), 0],
    ["by an agent's change of the same thing", (p: Remote) => p.pass(RTT_MS / 2), 1],
  ])("%s", async (_name, stop, drafts) => {
    const p = await remote();
    selectCard(p);
    await settle();
    p.pass(RTT_MS);
    p.scrub("down", 0);
    p.scrub("move", 9);
    const [property] = Object.entries(p.view.document.nodes[p.ids.Card!]!.styles).find(
      ([name, value]) => p.host.session.document.nodes[p.ids.Card!]!.styles[name] !== value,
    )!;
    if (drafts > 0) p.style("Card", property, "42px");
    stop(p);
    const before = serializeDocument(p.view.document);
    p.scrub("move", 12);
    p.scrub("move", 15);
    expect(serializeDocument(p.view.document)).toBe(before);
    p.scrub("up", 15);
    p.settled();
    expect(serializeDocument(p.host.session.document)).toBe(before);
    expect(p.view.drafts).toHaveLength(drafts);
    // The next one is another.
    p.scrub("down", 0);
    p.scrub("move", 20);
    p.scrub("up", 20);
    p.settled();
    expect(serializeDocument(p.host.session.document)).not.toBe(before);
  });
});

const leaves = (p: Remote) => {
  const event = new p.window.Event("beforeunload", { cancelable: true });
  p.window.dispatchEvent(event);
  return !event.defaultPrevented;
};
const closeTab = (p: Remote) =>
  p.container.querySelector<HTMLElement>('.od-tabs [aria-label^="Close"]')!.click();
/** Its `confirm`, which happy-dom has not. */
const dialogs = (p: Remote) => p.window as unknown as { confirm(message?: string): boolean };
const isOpen = (p: Remote) => p.container.querySelector(".od-tab-label") !== null;

describe("leaving", () => {
  test("the page is asked about for as long as the host did not say that it has everything", async () => {
    const p = await remote();
    expect(leaves(p)).toBe(true);
    createText(p);
    p.type("Not sent");
    expect(leaves(p)).toBe(false);
    p.key("Escape");
    p.pass(RTT_MS / 2);
    expect(p.host.revision).toBe(1);
    expect(leaves(p)).toBe(false);
    p.settled();
    expect(leaves(p)).toBe(true);
  });

  test("a tab closes once what was being typed in it is made, without a question", async () => {
    const p = await remote();
    dialogs(p).confirm = () => {
      throw new Error("Asked.");
    };
    createText(p);
    p.type("Last words");
    closeTab(p);
    expect(isOpen(p)).toBe(true);
    p.pass(RTT_MS + STEP_MS);
    await settle();
    expect(isOpen(p)).toBe(false);
    expect(
      madeIn(p.host.session.document).map((id) => textOf(p.host.session.document, id)),
    ).toEqual(["Last words"]);
  });

  test("a tab whose last change is refused stays, with the draft; one with no link asks", async () => {
    const p = await remote();
    const asked: string[] = [];
    let answer = false;
    dialogs(p).confirm = (message?: string) => {
      asked.push(message ?? "");
      return answer;
    };
    p.agent("setText", { nodeId: p.ids.Title, text: "Agent's" });
    editTitle(p, "Mine");
    closeTab(p);
    p.pass(2 * RTT_MS);
    await settle();
    expect(asked).toHaveLength(1);
    expect(isOpen(p)).toBe(true);
    expect(p.view.drafts).toMatchObject([{ texts: ["Mine"] }]);
    p.view.shared.client.discard(p.view.shared.client.drafts[0]!.n);

    p.link.drop();
    p.pass(STEP_MS);
    createText(p);
    p.type("No link");
    closeTab(p);
    expect(asked).toHaveLength(2);
    expect(isOpen(p)).toBe(true);
    answer = true;
    closeTab(p);
    await settle();
    expect(isOpen(p)).toBe(false);
  });
});

describe("a creation cancelled", () => {
  test("leaves nothing, and the one after it gets the same IDs on both sides", async () => {
    const p = await remote();
    // Cancelled before the host heard of it, then again, then kept.
    for (let i = 0; i < 2; i++) {
      createText(p);
      p.key("Escape");
      expect(p.created().shown).toEqual([]);
    }
    createText(p);
    p.type("Kept");
    p.key("Escape");
    p.settled();
    expect(p.created()).toEqual({ shown: ["1-view013"], held: ["1-view013"] });
    expect(textOf(p.host.session.document, "1-view013")).toBe("Kept");
    expect(p.host.selection()).toEqual(["1-view013"]);
    expect(p.entries()).toBe(1);
  });

  test("an Alt-drag left with Escape keeps the original, its selection and the history", async () => {
    const p = await remote();
    p.click([200, 150]);
    p.pointer("down", [200, 150], ALT);
    p.pointer("move", [210, 460], ALT);
    expect(p.created().shown).not.toEqual([]);
    p.pass(RTT_MS);
    expect(p.host.reserved).toBe(true);
    p.key("Escape");
    p.settled();
    expect(p.created()).toEqual({ shown: [], held: [] });
    expect(p.host.selection()).toEqual([p.ids.A!]);
    expect(p.host.revision).toBe(0);
    expect(p.entries()).toBe(0);
    p.pointer("up", [210, 460]);
    p.pointer("down", [200, 150], ALT);
    p.pointer("move", [210, 460], ALT);
    p.pointer("up", [210, 460], ALT);
    p.settled();
    expect(p.created().held).toContain("1-view012");
    expect(p.entries()).toBe(1);
  });

  test("Undo while typing cancels the text; after it, it takes the whole gesture back", async () => {
    const p = await remote();
    createText(p);
    p.type("Gone");
    p.key("z", { ctrlKey: true });
    p.settled();
    expect(p.created().shown).toEqual([]);
    expect(p.entries()).toBe(0);
    createText(p);
    for (const letter of "Hey") p.type(letter);
    p.key("Escape");
    p.view.renderer.history("undo");
    p.settled();
    expect(p.created()).toEqual({ shown: [], held: [] });
    p.view.renderer.history("redo");
    p.settled();
    expect(textOf(p.view.document, "1-view012")).toBe("Hey");
  });
});

describe("an agent writes before the reservation", () => {
  test("elsewhere: both stay, and the text being typed is not disturbed", async () => {
    const p = await remote();
    createText(p);
    p.type("Mi");
    const typing = p.typing();
    p.style("Card", "background-color", "red");
    // Beside the new text too, so its place among its siblings is made again.
    p.agent("createNode", { parent: p.ids.A, index: 1, type: "Text", tag: "div", text: "Agent" });
    p.pass(RTT_MS);
    expect(p.view.document.nodes[p.ids.Card!]!.styles["background-color"]).toBeDefined();
    expect(p.typing()).toBe(typing);
    p.type("ne");
    p.key("Escape");
    p.settled();
    expect(p.view.drafts).toEqual([]);
    expect(textOf(p.host.session.document, "1-view011")).toBe("Mine");
    expect(p.host.selection()).toEqual(["1-view011"]);
    expect(getChildren(p.host.session.document, p.ids.A!)).toHaveLength(5);
  });

  test("once the gesture holds the document, agents wait for its end, or are told it is busy", async () => {
    const p = await remote();
    createText(p);
    p.pass(RTT_MS / 2);
    const waits = p.style("Card", "background-color", "red");
    expect(waits.result).toBe(null);
    p.type("Mine");
    p.key("Escape");
    p.settled();
    expect(waits.result).toMatchObject({ ok: true });

    createText(p);
    p.pass(RTT_MS);
    const late = p.style("Card", "background-color", "blue");
    for (let passed = 0; passed <= AGENT_WAIT_MS; passed += 1000) {
      p.type("a");
      p.pass(1000);
    }
    expect(late.result).toMatchObject({ ok: false, reason: "busy" });
    p.key("Escape");
    p.settled();
    // The first agent's stands: the late one never landed.
    expect(p.host.session.document.nodes[p.ids.Card!]!.styles["background-color"]).toBe("red");
  });

  test("on the same text: the agent's stays, what was typed is kept as a draft", async () => {
    const p = await remote();
    p.click([30, 20], { ctrlKey: true });
    p.key("Enter");
    p.type("My words");
    p.agent("setText", { nodeId: p.ids.Title, text: "Agent's" });
    p.pass(RTT_MS / 2);
    expect(p.view.drafts).toMatchObject([{ reason: "conflict", texts: ["My words"] }]);
    // The editor stays open on the agent's text: typing on is a new gesture, over what is seen.
    expect(textOf(p.view.document, p.ids.Title!)).toBe("Agent's");
    p.key("Escape");
    p.settled();
    expect(textOf(p.host.session.document, p.ids.Title!)).toBe("Agent's");
    expect(p.view.drafts).toHaveLength(1);
    expect(p.entries()).toBe(1);
  });

  test("a gesture over before the change came: the host refuses it, by the same rule", async () => {
    const p = await remote();
    p.click([30, 20], { ctrlKey: true });
    p.key("Enter");
    p.type("My words");
    p.agent("setText", { nodeId: p.ids.Title, text: "Agent's" });
    p.key("Escape");
    p.settled();
    expect(p.view.drafts).toMatchObject([{ reason: "conflict", texts: ["My words"] }]);
    expect(textOf(p.view.document, p.ids.Title!)).toBe("Agent's");
  });

  test("the frame of a new text deleted: the words are a draft, with those typed after", async () => {
    const p = await remote();
    createText(p);
    p.type("My words");
    p.pass(GESTURE_IDLE_MS - STEP_MS);
    // The creation was held for the whole wait: the agent comes after it, before the next gesture.
    p.pass(STEP_MS);
    p.type(", more");
    p.pass(RTT_MS / 2);
    expect(p.host.revision).toBe(1);
    p.key("Escape");
    p.settled();
    createText(p);
    p.type("Other words");
    p.agent("deleteNodes", { nodeIds: [p.ids.A] });
    p.pass(RTT_MS / 2);
    expect(p.typing()).toBe(null);
    expect(p.view.drafts).toMatchObject([{ reason: "rejected", texts: ["Other words"] }]);
    p.settled();
    expect(p.host.session.document.nodes[p.ids.A!]).toBeUndefined();
  });

  test("the original of a copy restyled: the copy follows, and goes on with the pointer", async () => {
    const p = await remote();
    p.click([200, 150]);
    p.pointer("down", [200, 150], ALT);
    p.pointer("move", [210, 460], ALT);
    p.style("A", "opacity", "0.5");
    p.pass(RTT_MS);
    p.pointer("move", [260, 500], ALT);
    p.pointer("up", [260, 500], ALT);
    p.settled();
    const doc = p.host.session.document;
    expect(p.view.drafts).toEqual([]);
    expect(doc.nodes["1-view011"]!.styles.opacity).toBe("0.5");
    expect(doc.relations["1-view011"]!.position).toEqual({ x: 60, y: 350 });
  });

  test("a copy whose number would change is a draft: the moves never go to another node", async () => {
    const p = await remote();
    p.click([200, 150]);
    p.click([600, 150], { shiftKey: true });
    p.pointer("down", [200, 150], ALT);
    p.pointer("move", [200, 460], ALT);
    const [, second] = p.view.selection();
    // One more node in the first original: the second copy would not be `second` any more.
    p.agent("createNode", { parent: p.ids.A, type: "Frame", tag: "div" });
    p.pass(RTT_MS / 2);
    expect(second).toBe("6-view011");
    expect(p.view.drafts).toMatchObject([{ reason: "conflict" }]);
    // The agent's node alone.
    expect(p.created().shown).toEqual(["1-view00"]);
    p.pointer("move", [200, 480], ALT);
    p.pointer("up", [200, 480], ALT);
    p.settled();
    expect(p.entries()).toBe(1);
  });

  test("on the artboard being dragged: it goes where the agent put it, and the drag ends", async () => {
    const p = await remote();
    p.click([200, 150]);
    p.pointer("down", [200, 150]);
    p.pointer("move", [200, 300]);
    const position = { x: -500, y: -500 };
    p.agent("setArtboardPositions", { positions: [{ nodeId: p.ids.A, ...position }] });
    p.pass(RTT_MS / 2);
    expect(p.view.document.relations[p.ids.A!]!.position).toEqual(position);
    p.pointer("move", [200, 320]);
    p.pointer("up", [200, 320]);
    p.settled();
    expect(p.host.session.document.relations[p.ids.A!]!.position).toEqual(position);
    expect(p.view.drafts).toHaveLength(1);
  });

  test("an Undo asked before the agent's change was seen does not take it back", async () => {
    const p = await remote();
    createText(p);
    p.type("Mine");
    p.key("Escape");
    p.settled();
    p.style("Card", "background-color", "red");
    p.view.renderer.history("undo");
    p.settled();
    expect(p.host.revision).toBe(2);
    p.view.renderer.history("undo");
    p.settled();
    expect(p.host.revision).toBe(3);
    expect(p.created().held).toEqual(["1-view011"]);
  });
});

describe("the link is cut", () => {
  test("after the commit, before its answer: connected again, there is one text", async () => {
    const p = await remote();
    createText(p);
    p.type("Once");
    p.key("Escape");
    p.pass(RTT_MS / 2);
    expect(p.host.revision).toBe(1);
    p.link.drop();
    expect(p.view.pending).toBe(1);
    p.pass(1000);
    p.back();
    p.settled();
    expect(p.created()).toEqual({ shown: ["1-view011"], held: ["1-view011"] });
    expect(p.host.revision).toBe(1);
    expect(p.entries()).toBe(1);
  });

  test("before the commit arrives: it is sent again, once", async () => {
    const p = await remote();
    createText(p);
    p.type("Once");
    p.pass(RTT_MS);
    p.key("Escape");
    p.pass(STEP_MS);
    p.link.drop();
    p.pass(1000);
    expect(p.host.revision).toBe(0);
    expect(p.host.reserved).toBe(false);
    p.back();
    p.settled();
    expect(p.created().held).toEqual(["1-view011"]);
    expect(p.entries()).toBe(1);
  });

  test("an edit that arrives twice is made once", async () => {
    const p = await remote();
    createText(p);
    p.type("Once");
    p.key("Escape");
    const { message } = p.arrived("operation").at(-1) ?? p.events.at(-1)!;
    p.settled();
    p.host.receive(message);
    p.settled();
    expect(p.host.revision).toBe(1);
    expect(p.created().held).toEqual(["1-view011"]);
  });

  test("after an Undo, before its answer: connected again, only one was made", async () => {
    const p = await remote();
    for (const word of ["One", "Two"]) {
      createText(p);
      p.type(word);
      p.key("Escape");
    }
    p.settled();
    p.view.renderer.history("undo");
    p.pass(RTT_MS / 2);
    expect(p.host.revision).toBe(3);
    p.link.drop();
    p.back();
    p.settled();
    expect(p.host.revision).toBe(3);
    expect(p.created().held).toEqual(["1-view011"]);
  });

  test("an agent wrote the same text meanwhile: its text stays, the person's is a draft", async () => {
    const p = await remote();
    p.click([30, 20], { ctrlKey: true });
    p.key("Enter");
    p.type("My words");
    p.pass(RTT_MS);
    p.key("Escape");
    p.link.drop();
    // The reservation went with the link: the agent does not wait for someone who may be gone.
    expect(p.agent("setText", { nodeId: p.ids.Title, text: "Agent's" }).result?.ok).toBe(true);
    p.back();
    p.settled();
    expect(p.view.drafts).toMatchObject([{ reason: "conflict", texts: ["My words"] }]);
    expect(textOf(p.view.document, p.ids.Title!)).toBe("Agent's");
  });

  test("while typing: the text goes on, and is committed once connected", async () => {
    const p = await remote();
    createText(p);
    p.type("On");
    p.pass(RTT_MS);
    p.link.drop();
    p.style("Card", "background-color", "red");
    p.type("ce");
    p.back();
    p.pass(2 * RTT_MS);
    expect(p.host.reserved).toBe(true);
    p.key("Escape");
    p.settled();
    expect(textOf(p.host.session.document, "1-view011")).toBe("Once");
    expect(p.view.drafts).toEqual([]);
  });
});

/** A text of the T tool, typed, then left: its own gesture. */
function writeText(p: Remote, words: string) {
  createText(p);
  p.type(words);
  p.key("Escape");
}

/** Title, edited to `words`: its own gesture. */
function editTitle(p: Remote, words: string) {
  p.click([200, 150]);
  p.click([30, 20], { ctrlKey: true });
  p.key("Enter");
  p.type(words);
  p.key("Escape");
}

describe("operations made before the answer to the one before", () => {
  test("each Undo and Redo of a quick series counts", async () => {
    const p = await remote();
    for (const words of ["One", "Two", "Three"]) writeText(p, words);
    p.settled();
    for (let i = 0; i < 3; i++) {
      p.view.renderer.history("undo");
      p.pass(40);
    }
    p.view.renderer.history("redo");
    p.settled();
    expect(p.created().held).toEqual(["1-view011"]);
    // The same made while the link is cut.
    p.link.drop();
    p.view.renderer.history("redo");
    p.view.renderer.history("redo");
    p.back();
    p.settled();
    expect(p.created().held).toHaveLength(3);
  });

  test("a text committed is not taken for a change unseen by the Undo after it", async () => {
    const p = await remote();
    writeText(p, "One");
    p.view.renderer.history("undo");
    p.view.renderer.history("redo");
    p.settled();
    expect(p.created().held).toEqual(["1-view011"]);
  });

  test("what is done just after the link is back never passes what was lost in the cut", async () => {
    const p = await remote();
    editTitle(p, "First");
    p.link.drop();
    p.back();
    p.pass(20);
    editTitle(p, "Second");
    p.settled();
    expect(textOf(p.host.session.document, p.ids.Title!)).toBe("Second");

    writeText(p, "Old");
    p.settled();
    writeText(p, "New");
    p.link.drop();
    p.back();
    p.pass(20);
    p.view.renderer.history("undo");
    p.settled();
    const texts = p.created().held.map((id) => textOf(p.host.session.document, id));
    expect(texts).toEqual(["Old"]);
    expect(p.view.drafts).toEqual([]);
  });

  test.each([0, 60, 120])(
    "an agent's text is shown at once, over a commit it beat: %i ms later, an edit is over it",
    async (ms) => {
      const p = await remote();
      p.agent("setText", { nodeId: p.ids.Title, text: "Agent's" });
      editTitle(p, "Mine");
      p.pass(RTT_MS / 2);
      expect(textOf(p.view.document, p.ids.Title!)).toBe("Agent's");
      p.pass(ms);
      editTitle(p, "Seen, then changed");
      p.settled();
      expect(textOf(p.host.session.document, p.ids.Title!)).toBe("Seen, then changed");
      expect(p.view.drafts).toMatchObject([{ reason: "conflict", texts: ["Mine"] }]);
    },
  );

  test("a commit that was beaten stays hidden when another change comes before the refusal", async () => {
    const p = await remote();
    p.agent("setText", { nodeId: p.ids.Title, text: "Agent's" });
    editTitle(p, "Mine");
    p.pass(25);
    p.style("Card", "background-color", "red");
    p.pass(RTT_MS / 2 - 25);
    for (let ms = 0; ms < RTT_MS; ms += STEP_MS) {
      p.pass(STEP_MS);
      expect(textOf(p.view.document, p.ids.Title!)).toBe("Agent's");
    }
    p.settled();
    expect(p.view.drafts).toMatchObject([{ reason: "conflict", texts: ["Mine"] }]);
  });

  test.each([
    ["the text still open", false],
    ["the text left", true],
  ])(
    "a refusal lost in a cut, then a commit of one's own, is no conflict: %s",
    async (_name, left) => {
      const p = await remote();
      p.agent("setText", { nodeId: p.ids.Title, text: "Agent's" });
      editTitle(p, "Mine");
      writeText(p, "One");
      p.pass(RTT_MS / 2);
      // The host refused the first and made the second: both answers are lost.
      expect(p.host.revision).toBe(2);
      p.link.drop();
      p.key("Enter");
      p.type("Two");
      if (left) p.key("Escape");
      p.back();
      for (let ms = 0; ms < 2 * RTT_MS; ms += STEP_MS) {
        p.pass(STEP_MS);
        expect(textOf(p.view.document, "1-view012")).toContain("Two");
      }
      expect(p.view.drafts.map(({ texts }) => texts)).toEqual([["Mine"]]);
      p.key("Escape");
      p.settled();
      expect(textOf(p.host.session.document, "1-view012")).toContain("Two");
      expect(p.view.drafts).toHaveLength(1);
    },
  );

  test("a text edited before its Undo is shown is a draft: it was typed over what is gone", async () => {
    const p = await remote();
    editTitle(p, "One");
    p.settled();
    p.view.renderer.history("undo");
    editTitle(p, "Two");
    p.settled();
    expect(textOf(p.host.session.document, p.ids.Title!)).toBe("Hello");
    expect(p.view.drafts).toMatchObject([{ reason: "conflict", texts: ["Two"] }]);
  });

  test.each([
    [
      "a new child",
      (p: Remote) =>
        p.agent("createNode", { parent: p.ids.A, type: "Text", tag: "p", text: "New", index: 0 }),
    ],
    [
      "another order",
      (p: Remote) => p.agent("moveNodes", { nodeIds: [p.ids.Card], parent: p.ids.A, index: 0 }),
    ],
  ])("an edit inside a copy never lands on another node of it: %s", async (_name, change) => {
    const p = await remote();
    p.link.drop();
    p.click([200, 150]);
    p.pointer("down", [200, 150], ALT);
    p.pointer("move", [210, 460], ALT);
    p.pointer("up", [210, 460], ALT);
    const title = p.created().shown.find((id) => textOf(p.view.document, id) === "Hello")!;
    // The copy is over its original here: every node has the box of its name.
    p.click([30, 20], { ctrlKey: true });
    expect(p.view.selection()).toEqual([title]);
    p.key("Enter");
    p.type("Mine");
    p.key("Escape");
    // In the original: made again, the copy would give its nodes the IDs of one another.
    change(p);
    p.back();
    p.settled();
    const { document } = p.host.session;
    expect(Object.keys(document.nodes).filter((id) => textOf(document, id) === "Mine")).toEqual([]);
    expect(p.view.drafts.map(({ texts }) => texts)).toEqual([[], ["Mine"]]);
  });
});

/** 40 runs of 25 random steps: gestures cut anywhere, agents, Undo, links cut. They always meet. */
test("whatever happens, both sides end with the same document, and nothing typed is lost", async () => {
  let drafted = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const random = seededRandom(seed);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
    // oxlint-disable-next-line no-await-in-loop -- one run at a time: its page is a global
    const p = await remote();
    /** An agent's, refused when what it names is gone. */
    const write = (name: CommandName, input: unknown) => void p.host.write(AGENT, name, input);
    let words = 0;
    /** Every word typed in a gesture that was kept. */
    const kept = new Set<string>();
    const steps: (() => void)[] = [
      () => {
        createText(p);
        if (p.typing() === null) return;
        const word = `word${++words}.`;
        p.type(word);
        if (random() < 0.3) return p.key("z", { ctrlKey: true });
        kept.add(word);
        p.pass(pick([0, 30, 100, 200]));
        p.key("Escape");
      },
      () => {
        const word = `edit${++words}.`;
        p.key("Escape");
        p.click([200, 150]);
        p.click([30, 20], { ctrlKey: true });
        p.key("Enter");
        if (p.typing() === null) return;
        p.type(word);
        kept.add(word);
        p.pass(pick([0, 30, 100]));
        p.key("Escape");
      },
      () => write("setText", { nodeId: p.ids.Title, text: `agent${++words}` }),
      () => {
        for (let i = pick([1, 2]); i > 0; i--) p.view.renderer.history(pick(["undo", "redo"]));
      },
      () => {
        const at = pick([
          [200, 150],
          [600, 150],
        ] as const);
        p.click(at);
        p.pointer("down", at, ALT);
        for (const y of [250, 300, 460]) {
          p.pointer("move", [at[0], y], ALT);
          p.pass(pick([0, 40]));
        }
        if (random() < 0.4) p.key("Escape");
        p.pointer("up", [at[0], 460], ALT);
      },
      () => {
        const nodes = Object.keys(p.host.session.document.nodes);
        if (nodes.length === 0) return;
        write("setStyles", {
          nodeIds: [pick(nodes)],
          declarations: [{ property: "opacity", value: pick(["0.2", "0.5"]) }],
        });
      },
      () => {
        // A drag, or a resize from the corner, left by an undo at times.
        const from = pick([
          [30, 130],
          [50, 140],
        ] as const);
        p.key("Escape");
        p.click([30, 130], { ctrlKey: true });
        p.pointer("down", from);
        for (const by of [20, 31, 47]) {
          p.pointer("move", [from[0] + by, from[1]]);
          p.pass(pick([0, 40]));
        }
        if (random() < 0.3) p.key("z", { ctrlKey: true });
        p.pointer("up", [from[0] + 47, from[1]]);
      },
      () => {
        // Commands of their own, that may be merged.
        p.key("Escape");
        p.click(pick([[30, 130] as const, [30, 20] as const]), { ctrlKey: true });
        for (let i = pick([1, 3]); i > 0; i--) {
          p.key(pick(["ArrowRight", "ArrowDown"]), { shiftKey: random() < 0.5 });
          p.pass(pick([0, 40]));
        }
        if (random() < 0.2) p.key("Delete");
      },
      () => write("createNode", { parent: p.ids.A, index: 0, type: "Frame", tag: "div" }),
      () => {
        if (random() < 0.2) write("deleteNodes", { nodeIds: [pick([p.ids.A, p.ids.B])] });
      },
      () => {
        p.link.drop();
        p.pass(pick([0, 100]));
        p.back();
      },
      () => p.pass(pick([20, 75, 150, 400])),
    ];
    for (let i = 0; i < 25; i++) pick(steps)();
    p.key("Escape");
    p.settled();
    drafted += p.view.drafts.length;
    const { events } = p;
    const changes = events.flatMap(({ message }) =>
      message.type === "change" ? [(message as unknown as { change: SyncChange }).change] : [],
    );
    // In the document at some time (an Undo or an agent may have taken it since), or a draft.
    const found = JSON.stringify([changes, p.view.drafts]);
    for (const word of kept) {
      expect({ seed, word, found: found.includes(word) }).toEqual({ seed, word, found: true });
    }
    // The operations took effect in the order they were made, each once.
    const order = new Map(changes.map(({ revision, n }) => [revision, n]));
    const numbers = [...order.keys()]
      .toSorted((a, b) => a - b)
      .flatMap((revision) => order.get(revision) ?? []);
    expect(numbers).toEqual([...new Set(numbers)].toSorted((a, b) => a - b));
  }
  // The runs went through conflicts too.
  expect(drafted).toBeGreaterThan(10);
}, 60_000);
