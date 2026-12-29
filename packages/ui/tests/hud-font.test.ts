import { expect, test } from "bun:test";
import { createLabelFont, drawHud, type HudView } from "../src/hud.ts";

const FONT = `"opendesign UI", system-ui`;

/** A HUD's canvas on a page whose font is loaded or not, as a browser tells it. */
function canvasOn(loaded: boolean) {
  const asked: string[] = [];
  const timers: (() => void)[] = [];
  let [come, fail] = [() => {}, () => {}];
  const loading = new Promise<void>((resolve, reject) => {
    [come, fail] = [resolve, () => reject(new Error("no file"))];
  });
  const canvas = {
    ownerDocument: {
      fonts: {
        check: () => loaded,
        load(font: string) {
          asked.push(font);
          return loading;
        },
      },
      defaultView: {
        getComputedStyle: () => ({ fontFamily: `"opendesign UI", system-ui` }),
        setTimeout: (run: () => void) => timers.push(run),
      },
    },
  } as unknown as HTMLCanvasElement;
  return { canvas, asked, timers, come: () => come(), fail: () => fail() };
}

test("the labels wait for the interface's font, then are drawn again", async () => {
  for (const end of ["come", "fail"] as const) {
    const page = canvasOn(false);
    let redrawn = 0;
    const font = createLabelFont(page.canvas, () => redrawn++);
    expect([font(), font()]).toEqual([null, null]);
    expect(page.asked).toEqual([`13px ${FONT}`]);
    page[end]();
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await Bun.sleep(0);
    expect([redrawn, font()]).toEqual([1, FONT]);
  }
});

test("a file that never answers leaves the canvas with no label for a moment only", () => {
  const page = canvasOn(false);
  let redrawn = 0;
  const font = createLabelFont(page.canvas, () => redrawn++);
  expect(font()).toBeNull();
  for (const run of page.timers) run();
  expect([redrawn, font()]).toEqual([1, FONT]);
});

test("a font already loaded is used at once", () => {
  const page = canvasOn(true);
  expect(createLabelFont(page.canvas, () => {})()).toBe(FONT);
  expect(page.asked).toEqual([]);
});

/** A context that notes what is called on it, and what a text said in which font. */
function recorder() {
  const drawn: string[] = [];
  const context = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) =>
      target[key] ??
      ((text: unknown) => {
        drawn.push(key);
        if (key === "fillText") drawn.push(String(text), String(target.font));
        return { width: 10 };
      }),
  }) as unknown as CanvasRenderingContext2D;
  return { context, drawn };
}

test("with no font yet, the shapes are drawn and no text is", () => {
  const { context, drawn } = recorder();
  const box = { x: 0, y: 0, width: 50, height: 50 };
  const view: HudView = {
    camera: { x: 0, y: 40, zoom: 1 },
    size: { width: 100, height: 100 },
    devicePixelRatio: 1,
    artboards: [{ id: "a", name: "Home", box, selected: false }],
    working: [{ id: "a", agents: ["claude"] }],
    hover: null,
    selection: [box],
    selectionBounds: box,
    marquee: null,
    handles: [],
    guides: [],
    drop: null,
    spacing: { rect: box, label: "8" },
    message: { text: "No", at: { x: 1, y: 1 } },
    text: null,
    colors: {} as HudView["colors"],
    font: null,
  };
  expect(drawHud(context, view)).toEqual([]);
  expect(drawn).toContain("strokeRect");
  expect(drawn).not.toContain("fillText");
  expect(drawn).not.toContain("measureText");
  expect(drawHud(context, { ...view, font: FONT })).toHaveLength(1);
  for (const text of ["Home", "claude is editing", "50 × 50", "8", "No"])
    expect(drawn).toContain(text);
  // The name and its size, and one text for each of the four others.
  expect(drawn.filter((one) => one.endsWith(FONT))).toHaveLength(6);
});

/** An artboard that has its ID for a name. */
const named = (id: string, x: number, y: number, width: number) => ({
  id,
  name: id,
  box: { x, y, width, height: 50 },
  selected: false,
});

test("a name out of sight, or with no room for its icon, costs no text", () => {
  const { context, drawn } = recorder();
  const labels = drawHud(context, {
    camera: { x: 0, y: 0, zoom: 1 },
    size: { width: 400, height: 300 },
    devicePixelRatio: 1,
    artboards: [
      named("shown", 10, 40, 200),
      named("partly", -100, 40, 200),
      named("tiny", 300, 40, 9),
      named("left", -300, 40, 200),
      named("right", 401, 40, 200),
      named("above", 10, 0, 200),
      named("below", 10, 400, 200),
    ],
    working: [],
    hover: null,
    selection: [],
    selectionBounds: null,
    marquee: null,
    handles: [],
    guides: [],
    drop: null,
    spacing: null,
    message: null,
    text: null,
    colors: {} as HudView["colors"],
    font: FONT,
  });
  // The tiny one is still taken by a press above it.
  expect(labels.map(({ id, rect }) => [id, rect.width])).toEqual([
    ["shown", 31],
    ["partly", 31],
    ["tiny", 9],
  ]);
  const texts = drawn.filter((_, i) => drawn[i - 1] === "fillText");
  expect(texts).toEqual(["shown", "200 × 50", "partly", "200 × 50"]);
  expect(drawn.filter((one) => one === "measureText")).toHaveLength(4);
});
