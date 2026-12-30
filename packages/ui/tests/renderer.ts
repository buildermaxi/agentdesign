import {
  type Author,
  type BridgeApi,
  type Document,
  getChildren,
  type MainMessage,
  type MenuAction,
  type RendererMessage,
} from "@opendesign/core";
import type { Rect } from "../src/camera.ts";
import { type Renderer, startRenderer } from "../src/app.ts";
import type { ReadImage } from "../src/layer-copy.ts";
import { EMPTY_METRICS, type NodeMetrics } from "../src/metrics.ts";
import { manualTimers, page, settle } from "./helpers.ts";
import { type Asked, localHost } from "./local-host.ts";

export const AGENT: Author = { kind: "agent", id: "claude" };

/**
 * A renderer on a fake bridge, with an open document built by an agent: artboards A (0, 0) and
 * D (200, 0), 100 × 100; in A, Card (10, 10, 50 × 50) holding Inner (20, 20, 10 × 10). Boxes come
 * from `layout`, by node name, not from happy-dom, which lays nothing out; the camera stays at
 * 100% at the origin, since the viewport has no size.
 */
export function editorOn(
  boxes: Record<string, Rect> = {},
  options: {
    animations?: boolean;
    metrics?: Record<string, Partial<NodeMetrics>>;
    blocks?: Record<string, Rect>;
    /** The images that load: happy-dom loads none. */
    images?: readonly string[];
    /** While `away`, the server answers nothing about the changes; `readOnly`, the person may only look. */
    link?: { away: boolean; readOnly?: boolean };
    /** Gives the bytes of an image of the design, to copy it: none does by default. */
    readImage?: (address: string) => Promise<ReadImage>;
    /** Whether the computer has a font: all of them by default. */
    installed?: (family: string) => boolean;
  } = {},
) {
  const { window, container } = page();
  // Without Web Animations, the camera shown is a plain style: a test can read it.
  if (options.animations === false) {
    Object.defineProperty(window.HTMLElement.prototype, "animate", { value: undefined });
  }
  const sent: RendererMessage[] = [];
  let listener: ((message: unknown) => void) | undefined;
  const bridge: BridgeApi = {
    send: (message) => sent.push(structuredClone(message)),
    onMessage: (callback) => {
      listener = callback;
    },
  };
  const layout: Record<string, Rect> = {
    A: { x: 0, y: 0, width: 100, height: 100 },
    D: { x: 200, y: 0, width: 100, height: 100 },
    Card: { x: 10, y: 10, width: 50, height: 50 },
    Inner: { x: 20, y: 20, width: 10, height: 10 },
    Copy: { x: 10, y: 10, width: 50, height: 50 },
    ...boxes,
  };
  const names = new Map<string, string>();
  const clock = manualTimers();
  let time = 0;
  const host = localHost(() => renderer, {
    now: () => time,
    timers: clock.timers,
    link: options.link,
  });
  const renderer: Renderer = startRenderer({
    bridge,
    container,
    now: () => time,
    timers: clock.timers,
    readImage: options.readImage ?? (async () => null),
    installed: options.installed ?? (() => true),
    editor: {
      isMac: false,
      timers: clock.timers,
      imageSize: async (address) =>
        options.images?.includes(address) === true ? { width: 10, height: 10 } : null,
      // happy-dom computes no style: each node has none, unless the test gives some by name. A
      // node given a containing block (its padding box in the scene, unscaled) is placed in it
      // where `layout` shows it.
      metrics: (id) => {
        const name = names.get(id) ?? "";
        const block = options.blocks?.[name];
        const box = layout[name];
        const placement =
          block === undefined || box === undefined
            ? null
            : {
                block: { width: block.width, height: block.height },
                box: { ...box, x: box.x - block.x, y: box.y - block.y },
              };
        return { ...EMPTY_METRICS, placement, ...options.metrics?.[name] };
      },
      measure: (_layer, elements) =>
        new Map(
          [...elements.keys()].flatMap((id) => {
            const box = layout[names.get(id) ?? ""];
            return box === undefined ? [] : [[id, box] as const];
          }),
        ),
    },
  });
  const deliver = (message: MainMessage) => listener?.(message);
  const layoutOf = layout;
  host.load();
  const ask = (asked: Asked) => host.ask(asked);
  const run = (name: string, input: unknown, author: Author = AGENT): Record<string, string> => {
    const result = ask({ kind: "execute", name, input, author });
    if (result.ok !== true) throw new Error(`${name} failed: ${JSON.stringify(result)}`);
    return result.output as Record<string, string>;
  };
  const pageId = run("createPage", { name: "Home" }).pageId!;
  type Name = "A" | "D" | "Card" | "Inner" | "Second";
  const ids = {} as Record<Name, string>;
  const artboard = (name: Name) => {
    ids[name] = run("createArtboard", { pageId, name, width: 100, height: 100 }).nodeId!;
    names.set(ids[name], name);
  };
  const frame = (parent: string, name: string) => {
    const nodeId = run("createNode", { parent, type: "Frame", tag: "div", name }).nodeId!;
    (ids as Record<string, string>)[name] = nodeId;
    names.set(nodeId, name);
    return nodeId;
  };
  artboard("A");
  artboard("D");
  frame(ids.A, "Card");
  frame(ids.Card, "Inner");
  // Past any merge window: the setup is one history entry of its own.
  time += 3_600_000;

  const viewport = container.querySelector<HTMLElement>(".od-viewport")!;
  const pointer = (
    type: string,
    x: number,
    y: number,
    init: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; button?: number } = {},
  ) =>
    viewport.dispatchEvent(
      new window.PointerEvent(type, {
        clientX: x,
        clientY: y,
        button: init.button ?? 0,
        pointerId: 1,
        bubbles: true,
        cancelable: true,
        shiftKey: init.shiftKey ?? false,
        ctrlKey: init.ctrlKey ?? false,
        altKey: init.altKey ?? false,
      }) as unknown as Event,
    );
  const keyEvent = (type: string, key: string, init: { shiftKey?: boolean } = {}) =>
    window.dispatchEvent(
      new window.KeyboardEvent(type, { key, cancelable: true, shiftKey: init.shiftKey ?? false }),
    );
  return {
    window,
    container,
    ids,
    names,
    clock,
    layout: layoutOf,
    ask,
    deliver,
    request: host.request,
    now: () => time,
    replyTo: host.replyTo,
    keyEvent,
    advance(ms: number) {
      time += ms;
      clock.advance(ms);
    },
    /** How many changes of the document were made so far. */
    saves: () => host.made,
    /** What each change so far did, and whose it is. */
    changes: () => host.changes,
    /** Shows another document, or none. */
    load: host.load,
    unload: renderer.leave,
    /** Node `name` as the document has it now. */
    node(name: string) {
      const read = ask({ kind: "read" }) as { document: Document };
      const id = (ids as Record<string, string>)[name] ?? name;
      return { ...read.document.nodes[id]!, relation: read.document.relations[id]! };
    },
    /** The children of node `name`, by name, in document order. */
    childNames(name: string) {
      const read = ask({ kind: "read" }) as { document: Document };
      const id = (ids as Record<string, string>)[name]!;
      return getChildren(read.document, id).map((child) => names.get(child) ?? child);
    },
    run,
    sent,
    pointer,
    /** Shows token mode `mode` on the canvas, from the buttons of the Tokens tab. */
    async showMode(mode: string) {
      await settle();
      container.querySelector<HTMLElement>('.od-panel-tab[data-panel-tab="tokens"]')!.click();
      await settle();
      container
        .querySelector<HTMLElement>(`[aria-label="Mode shown on the canvas: ${mode}"]`)!
        .click();
      await settle();
    },
    frame,
    /** A press and release at (x, y), on screen. */
    click(x: number, y: number, init: { shiftKey?: boolean; ctrlKey?: boolean } = {}) {
      pointer("pointerdown", x, y, init);
      pointer("pointerup", x, y, init);
    },
    drag(
      from: [number, number],
      to: [number, number],
      init: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {},
    ) {
      pointer("pointerdown", ...from, init);
      pointer("pointermove", ...to, init);
      pointer("pointerup", ...to, init);
    },
    /** Two presses and releases, then `dblclick`: the whole sequence a double-click sends. */
    doubleClick(x: number, y: number) {
      for (let i = 0; i < 2; i++) {
        pointer("pointerdown", x, y);
        pointer("pointerup", x, y);
      }
      viewport.dispatchEvent(
        new window.MouseEvent("dblclick", {
          clientX: x,
          clientY: y,
          bubbles: true,
        }) as unknown as Event,
      );
    },
    key(key: string) {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key, cancelable: true }));
      window.dispatchEvent(new window.KeyboardEvent("keyup", { key }));
    },
    menu(action: MenuAction) {
      deliver({ type: "menu", action });
    },
    release: renderer.release,
    /** The camera shown, read from the camera container's transform (without animations). */
    shownCamera() {
      const layer = container.querySelector<HTMLElement>(".od-camera")!;
      const values = /matrix3d\((.*)\)/.exec(layer.style.transform)![1]!.split(",").map(Number);
      return { zoom: values[0]!, x: values[12]!, y: values[13]! };
    },
    wheel(x: number, y: number, init: { deltaY: number; ctrlKey?: boolean }) {
      const event = new window.WheelEvent("wheel", {
        deltaY: init.deltaY,
        bubbles: true,
        cancelable: true,
      });
      // happy-dom's WheelEvent keeps neither the position nor the modifiers it is given.
      Object.defineProperties(event, {
        clientX: { value: x },
        clientY: { value: y },
        ctrlKey: { value: init.ctrlKey ?? false },
      });
      viewport.dispatchEvent(event as unknown as Event);
    },
    /** The selection as node names. */
    selected(): string[] {
      const result = ask({ kind: "selection" });
      return (result.nodeIds as string[]).map((id) => names.get(id) ?? id);
    },
  };
}
