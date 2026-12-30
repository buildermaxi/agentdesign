import { describe, expect, test } from "bun:test";
import type { BridgeApi, MainMessage, RendererMessage } from "@opendesign/core";
import { startRenderer } from "../src/app.ts";
import {
  createSwipeTracker,
  SWIPE_GAP_MS,
  SWIPE_PX,
  type SwipeInput,
  type SwipeStep,
} from "../src/swipe.ts";
import { page, settle } from "./helpers.ts";

// Written, not recorded: no Mac was at hand. Events come 60 to 120 times a second, those of the fingers
// first, then the momentum, which slows down.
const FRAME_MS = 16;
type Moves = readonly (readonly [dx: number, dy: number])[];
type Part = Moves | { momentum: Moves } | { other: Moves } | { wait: number };

/** The steps that `parts` make, one after the other. */
function steps(...parts: Part[]): SwipeStep[] {
  const track = createSwipeTracker();
  let time = 1000;
  const made: SwipeStep[] = [];
  const send = (moves: Moves, of: Partial<SwipeInput> = {}) => {
    for (const [dx, dy] of moves) {
      time += FRAME_MS;
      const step = track({ time, dx, dy, momentum: false, other: false, ...of });
      if (step !== null) made.push(step);
    }
  };
  for (const part of parts) {
    if ("wait" in part) time += part.wait;
    else if ("momentum" in part) send(part.momentum, { momentum: true });
    else if ("other" in part) send(part.other, { other: true });
    else send(part);
  }
  return made;
}
const times = (count: number, dx: number, dy: number): Moves =>
  Array.from({ length: count }, () => [dx, dy] as const);
/** A quick swipe: slow at first, and never quite straight. */
const swipe = (way: 1 | -1): Moves => [
  [way, 0],
  [way * 4, 1],
  [way * 12, 0],
  [way * 25, -2],
  [way * 34, 1],
  [way * 30, 0],
  [way * 18, 0],
];
const momentum = (way: 1 | -1) => ({
  momentum: Array.from({ length: 60 }, (_, i) => [Math.round(way * 40 * 0.93 ** i), 0] as const),
});

describe("which wheel events are a swipe", () => {
  test("what scrolls to the left goes back, to the right forward", () => {
    expect(steps(swipe(-1))).toEqual(["back"]);
    expect(steps(swipe(1))).toEqual(["forward"]);
  });

  test("one swipe is one step, its momentum and all the way it goes on included", () => {
    expect(steps(swipe(-1), momentum(-1))).toEqual(["back"]);
    expect(steps(times(40, -30, 0), momentum(-1))).toEqual(["back"]);
    // Back again before the fingers leave: it is done.
    expect(steps(times(10, -20, 0), times(20, 20, 0))).toEqual(["back"]);
  });

  test("two in a row are two, the first one's momentum cut by the second or not", () => {
    expect(steps(swipe(-1), momentum(-1), swipe(-1), momentum(-1))).toEqual(["back", "back"]);
    expect(steps(swipe(-1), momentum(-1), swipe(1))).toEqual(["back", "forward"]);
    expect(steps(swipe(-1), { momentum: times(3, -30, 0) }, swipe(-1))).toEqual(["back", "back"]);
    // Fingers that stopped before they left.
    expect(steps(swipe(-1), { wait: SWIPE_GAP_MS + 1 }, swipe(-1))).toEqual(["back", "back"]);
  });

  test("the fingers have to go far enough: momentum does not do the rest", () => {
    const short = times(3, -(SWIPE_PX / 4), 0);
    expect(steps(short)).toEqual([]);
    expect(steps(short, momentum(-1))).toEqual([]);
    expect(steps(times(4, -(SWIPE_PX / 4), 0))).toEqual(["back"]);
    // Two short ones do not add up, nor what goes and comes back.
    expect(steps(short, { wait: SWIPE_GAP_MS + 1 }, short)).toEqual([]);
    expect(steps(short, momentum(-1), short)).toEqual([]);
    expect(steps(short, times(3, SWIPE_PX / 4, 0), short)).toEqual([]);
  });

  test("a vertical scroll never is, however long, nor one that turns", () => {
    expect(steps(times(50, 0, 30), { momentum: times(50, 0, 20) })).toEqual([]);
    expect(steps(times(50, -3, -30))).toEqual([]);
    expect(steps(times(5, 0, 20), times(20, -30, 0))).toEqual([]);
  });

  test("a diagonal is not, a swipe that is not straight is", () => {
    expect(steps(times(30, -20, 20))).toEqual([]);
    expect(steps(times(30, -20, -16))).toEqual([]);
    expect(steps(times(30, -20, 8))).toEqual(["back"]);
    // The first events have the least of the direction.
    expect(steps([[-1, 4]], [[-2, 3]], times(8, -20, 1))).toEqual(["back"]);
  });

  test("a pinch or a scroll of something else is not, even once it goes on as a swipe", () => {
    expect(steps({ other: times(20, -30, 0) })).toEqual([]);
    expect(steps({ other: times(1, -2, 0) }, times(20, -30, 0))).toEqual([]);
    expect(steps({ other: times(20, -30, 0) }, { wait: SWIPE_GAP_MS + 1 }, swipe(-1))).toEqual([
      "back",
    ]);
  });

  test("momentum that comes from elsewhere is not", () => {
    expect(steps(momentum(-1))).toEqual([]);
  });
});

async function open(options: { isMac?: boolean; page?: "document" } = {}) {
  const { window, container } = page();
  let listener: ((message: MainMessage) => void) | undefined;
  const sent: RendererMessage[] = [];
  const bridge: BridgeApi = {
    send: (message) => sent.push(message),
    onMessage: (callback) => (listener = callback),
  };
  startRenderer({
    bridge,
    container,
    editor: { isMac: options.isMac ?? true },
    ...(options.page === undefined ? {} : { page: options.page }),
  });
  listener?.({
    type: "projects",
    report: { folder: "/f", home: "/", projects: [] },
    message: null,
  });
  await settle();
  /** Scrolls to the left over `selector`, and gives what the page asked for. */
  const scroll = (selector: string, init: Record<string, boolean> = {}) => {
    sent.length = 0;
    let taken = false;
    for (let i = 0; i < 8; i++) {
      const event = new window.WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaX: -20,
      });
      // happy-dom's has no modifiers.
      for (const key of ["ctrlKey", "shiftKey", "momentum"]) {
        Object.defineProperty(event, key, { value: init[key] === true });
      }
      container.querySelector(selector)!.dispatchEvent(event as unknown as Event);
      taken ||= event.defaultPrevented;
    }
    expect(taken).toBe(false);
    return sent.filter(({ type }) => type === "swipe");
  };
  return { container, scroll, deliver: (message: MainMessage) => listener?.(message) };
}
describe("on the window's page", () => {
  const BACK = [{ type: "swipe", to: "back" }];

  test("a swipe on Home and on Settings asks the main process, once", async () => {
    const home = await open();
    expect<unknown>(home.scroll(".od-home")).toEqual(BACK);
    const settings = await open();
    settings.deliver({ type: "settings", settings: { appearance: "system" } });
    await settle();
    expect<unknown>(settings.scroll(".od-settings")).toEqual(BACK);
  });

  test("not over the tab bar, nor with Ctrl (a pinch) or Shift (a mouse's wheel)", async () => {
    expect((await open()).scroll(".od-tab-home")).toEqual([]);
    expect((await open()).scroll(".od-home", { ctrlKey: true })).toEqual([]);
    expect((await open()).scroll(".od-home", { shiftKey: true })).toEqual([]);
    // Nor what the system scrolls by itself, once the fingers left.
    expect((await open()).scroll(".od-home", { momentum: true })).toEqual([]);
  });

  test("not over what scrolls sideways, whichever way it can still go", async () => {
    for (const [name, style, scrolls] of [
      ["div", "overflow-x: auto", true],
      ["div", "overflow-x: scroll", true],
      ["input", "", true],
      ["div", "overflow-x: hidden", false],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      const { container, scroll } = await open();
      const wide = container.ownerDocument.createElement(name);
      wide.style.cssText = style;
      wide.className = "wide";
      Object.defineProperties(wide, { scrollWidth: { value: 300 }, clientWidth: { value: 100 } });
      container.querySelector(".od-home")!.append(wide);
      expect<unknown>(scroll(".wide")).toEqual(scrolls ? [] : BACK);
    }
  });

  test("not in a design, whose canvas pans, nor elsewhere than on a Mac", async () => {
    expect((await open({ page: "document" })).scroll(".od-stage")).toEqual([]);
    expect((await open({ isMac: false })).scroll(".od-home")).toEqual([]);
  });
});
