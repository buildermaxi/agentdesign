import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_CAPTURE_SIDE, MAX_PRINT_SIDE } from "@opendesign/mcp";
import {
  borderBox,
  type Box,
  boxModelFailure,
  MAX_CAPTURE_PIXELS,
  MAX_WEBP_SIDE,
  nodeSelector,
  overhang,
  planCapture,
  planPrint,
  readAccessibility,
  readCapture,
  readElementId,
  readReady,
  readSnapshot,
  snapshotParams,
} from "../src/capture.ts";

const PNG = readFileSync(join(import.meta.dir, "../../core/tests/fixtures/images/image.png"));
const JPEG = readFileSync(join(import.meta.dir, "../../core/tests/fixtures/images/image.jpg"));

describe("nodeSelector", () => {
  test("an attribute selector for a node ID of letters, digits and -", () => {
    expect(nodeSelector("12-ab3")).toBe('[data-od-id="12-ab3"]');
  });

  test.each(['a"]', "a b", "", "a\\b", "a'", "é"])("none for %p: never built from it", (id) => {
    expect(nodeSelector(id)).toBeUndefined();
  });
});

describe("readElementId", () => {
  test("the node of a DOM.querySelector answer; 0 or anything else is none", () => {
    expect(readElementId({ nodeId: 7 })).toBe(7);
    for (const answer of [{ nodeId: 0 }, { nodeId: -1 }, { nodeId: "7" }, {}, null, 7]) {
      expect(readElementId(answer)).toBeUndefined();
    }
  });
});

describe("readReady", () => {
  test("true when the expression resolved to true", () => {
    expect(readReady({ result: { type: "boolean", value: true } })).toBeUndefined();
  });

  test.each([
    ["an exception", { result: { type: "object" }, exceptionDetails: { text: "Uncaught" } }],
    ["another value", { result: { type: "boolean", value: false } }],
    ["no result", {}],
    ["no answer", null],
  ])("render-failed for %s", (_, answer) => {
    expect(readReady(answer)).toMatchObject({ ok: false, reason: "render-failed" });
  });
});

describe("boxModelFailure", () => {
  const unrendered = new Error("Could not compute box model.");

  test("nothing-to-capture only for Chrome's unrendered element, in a live window", () => {
    expect(boxModelFailure(unrendered, true)).toMatchObject({ reason: "nothing-to-capture" });
  });

  test("render-failed when the window is gone, or for any other error", () => {
    expect(boxModelFailure(unrendered, false)).toMatchObject({ reason: "render-failed" });
    expect(boxModelFailure(new Error("Target closed."), true)).toMatchObject({
      reason: "render-failed",
    });
    expect(boxModelFailure("odd", true)).toMatchObject({ reason: "render-failed" });
  });
});

describe("borderBox", () => {
  test("the box of a border quad", () => {
    expect(borderBox({ model: { border: [80, 80, 470, 80, 470, 380, 80, 380] } })).toEqual({
      x: 80,
      y: 80,
      width: 390,
      height: 300,
    });
  });

  test("the box around a rotated quad", () => {
    expect(borderBox({ model: { border: [50, 0, 100, 50, 50, 100, 0, 50] } })).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    });
  });

  test.each([
    ["no model", {}],
    ["no answer", null],
    ["a short quad", { model: { border: [0, 0, 1, 1] } }],
    ["a text value", { model: { border: [0, 0, 1, 0, 1, "1", 0, 1] } }],
    ["an infinite value", { model: { border: [0, 0, Infinity, 0, 1, 1, 0, 1] } }],
  ])("none for %s", (_, answer) => {
    expect(borderBox(answer)).toBeUndefined();
  });
});

describe("overhang", () => {
  test("how far a box sits left of and above the page, rounded up", () => {
    expect(overhang({ x: 10, y: 0, width: 5, height: 5 })).toEqual({ left: 0, top: 0 });
    expect(overhang({ x: -20.5, y: -3, width: 5, height: 5 })).toEqual({ left: 21, top: 3 });
  });
});

/** A box of this size at the page's corner. */
const box = (width: number, height: number): Box => ({ x: 0, y: 0, width, height });

describe("planCapture", () => {
  /** An artboard where the render page puts it. */
  const PAGE: Box = { x: 80, y: 80, width: 1440, height: 6000 };

  test("the whole box at the scale asked, when nothing is fitted", () => {
    expect(planCapture(PAGE, { scale: 1 })).toEqual({ ok: true, clip: PAGE, scale: 1 });
    expect(planCapture(box(390, 844.5), { scale: 1.5 })).toMatchObject({ ok: true, scale: 1.5 });
  });

  test("`maxSize` brings the scale down until the long side fits, and never up", () => {
    const tall = planCapture(PAGE, { scale: 1, maxSize: 2000 });
    expect(tall).toEqual({ ok: true, clip: PAGE, scale: 2000 / 6000 });
    expect(planCapture(box(6000, 1440), { scale: 3, maxSize: 2000 })).toMatchObject({
      scale: 2000 / 6000,
    });
    // It fits at 2, not at 3.
    expect(planCapture(box(390, 844), { scale: 2, maxSize: 2000 })).toMatchObject({ scale: 2 });
    expect(planCapture(box(390, 844), { scale: 3, maxSize: 2000 })).toMatchObject({
      scale: 2000 / 844,
    });
    expect(planCapture(box(64, 32), { scale: 1, maxSize: 2000 })).toMatchObject({ scale: 1 });
  });

  test("a region is placed from the box's corner, and fitted on its own size", () => {
    const region = { x: 100, y: 5000, width: 800, height: 500 };
    expect(planCapture(PAGE, { scale: 2, maxSize: 2000, region })).toEqual({
      ok: true,
      clip: { x: 180, y: 5080, width: 800, height: 500 },
      scale: 2,
      region,
    });
  });

  test("a region that passes the box is clipped to it, on every side", () => {
    expect(
      planCapture(PAGE, { scale: 1, region: { x: -50, y: 5900, width: 5000, height: 5000 } }),
    ).toEqual({
      ok: true,
      clip: { x: 80, y: 5980, width: 1440, height: 100 },
      scale: 1,
      region: { x: 0, y: 5900, width: 1440, height: 100 },
    });
  });

  test.each([
    ["right of it", { x: 1440, y: 0, width: 10, height: 10 }],
    ["below it", { x: 0, y: 6000, width: 10, height: 10 }],
    ["left of it", { x: -10, y: 0, width: 10, height: 10 }],
    ["above it", { x: 0, y: -10, width: 10, height: 10 }],
  ])("region-outside for a region %s, with both sizes", (_, region) => {
    const plan = planCapture(PAGE, { scale: 1, region });
    expect(plan).toMatchObject({ ok: false, reason: "region-outside" });
    expect(plan.ok ? "" : plan.message).toContain("1440×6000 CSS pixels");
    expect(plan.ok ? "" : plan.message).toContain(`x ${region.x}, y ${region.y}, 10×10`);
  });

  test("nothing-to-capture with no area, whatever the region", () => {
    const region = { x: 0, y: 0, width: 10, height: 10 };
    for (const [width, height] of [
      [0, 10],
      [10, 0],
      [Number.NaN, 10],
    ] as const) {
      expect(planCapture(box(width, height), { scale: 1 })).toMatchObject({
        reason: "nothing-to-capture",
      });
      expect(planCapture(box(width, height), { scale: 1, region })).toMatchObject({
        reason: "nothing-to-capture",
      });
    }
  });

  test("too-large just past each limit, accepted at it", () => {
    const tooLarge = { ok: false, reason: "too-large" };
    expect(planCapture(box(MAX_CAPTURE_SIDE, 1), { scale: 1 }).ok).toBe(true);
    expect(planCapture(box(MAX_CAPTURE_SIDE + 1, 1), { scale: 1 })).toMatchObject(tooLarge);
    // 4096 × 8192 is exactly the pixel limit.
    expect(MAX_CAPTURE_PIXELS).toBe(4096 * 8192);
    expect(planCapture(box(4096, 8192), { scale: 1 }).ok).toBe(true);
    expect(planCapture(box(4096, 8193), { scale: 1 })).toMatchObject(tooLarge);
    expect(planCapture(box(2048, 4097), { scale: 2 })).toMatchObject(tooLarge);
    // A `maxSize` that fits the side, not the pixels.
    expect(planCapture(box(6000, 6000), { scale: 1, maxSize: 6000 })).toMatchObject(tooLarge);
    expect(planCapture(box(6000, 6000), { scale: 1, maxSize: 2000 }).ok).toBe(true);
  });

  test("fitted to the largest side, any size passes: the ratio's rounding is not too-large", () => {
    for (let long = MAX_CAPTURE_SIDE; long < MAX_CAPTURE_SIDE + 3000; long += 7) {
      const plan = planCapture(box(100, long), { scale: 1, maxSize: MAX_CAPTURE_SIDE });
      expect(plan.ok).toBe(true);
    }
  });

  test("a webp is fitted to the side its format allows, or too-large past it", () => {
    const tall = box(200, MAX_CAPTURE_SIDE);
    expect(planCapture(tall, { scale: 1, format: "webp" })).toMatchObject({ reason: "too-large" });
    expect(
      planCapture(tall, { scale: 1, format: "webp", maxSize: MAX_CAPTURE_SIDE }),
    ).toMatchObject({ ok: true, scale: MAX_WEBP_SIDE / MAX_CAPTURE_SIDE });
    expect(planCapture(tall, { scale: 1, format: "jpeg" })).toMatchObject({ ok: true, scale: 1 });
  });
});

test("too-large tells an export, which is never fitted, nothing of `maxSize`", () => {
  const large = { x: 0, y: 0, width: 5000, height: 5000 };
  const told = (request: { scale: number; maxSize?: number }) => {
    const plan = planCapture(large, request);
    return plan.ok ? "" : plan.message;
  };
  expect(told({ scale: 4 })).toEndWith("Use a smaller scale, or export a node inside.");
  expect(told({ scale: 4, maxSize: 20_000 })).toContain("`maxSize`");
});

const content = { x: 0, y: 1000, width: 1280, height: 900 };
const pageOf = (width: number, height: number) => planPrint({ x: 0, y: 0, width, height }, content);

describe("planPrint", () => {
  test("a page of the node's size, where it is in its content, and paper that holds it", () => {
    const node = { x: 20.5, y: 1030, width: 390, height: 844.5 };
    expect(planPrint(node, content)).toEqual({
      ok: true,
      x: 20.5,
      y: 30,
      width: 390,
      height: 844.5,
      paper: { width: 294, height: 635 },
    });
  });

  test("none for a node with no area, or past the largest page", () => {
    expect(pageOf(0, 10)).toMatchObject({ reason: "nothing-to-capture" });
    expect(pageOf(MAX_PRINT_SIDE, 1)).toMatchObject({ ok: true });
    expect(pageOf(1, MAX_PRINT_SIDE + 1)).toMatchObject({ reason: "too-large" });
  });
});

describe("readCapture", () => {
  test("an image of the format asked, and its size from its header", () => {
    const png = readCapture({ data: PNG.toString("base64") });
    expect(png).toMatchObject({ ok: true, type: "image/png", width: 5, height: 3 });
    if (png.ok) expect(Buffer.from(png.bytes).equals(PNG)).toBe(true);
    const jpeg = readCapture({ data: JPEG.toString("base64") }, "jpeg");
    expect(jpeg).toMatchObject({ ok: true, type: "image/jpeg" });
  });

  test.each([
    ["no data", {}],
    ["empty data, as for an image its format cannot hold", { data: "" }],
    ["no answer", null],
    ["a JPEG", { data: JPEG.toString("base64") }],
    ["bytes that are no image", { data: Buffer.from("hello").toString("base64") }],
  ])("render-failed for %s", (_, answer) => {
    expect(readCapture(answer)).toMatchObject({ ok: false, reason: "render-failed" });
  });

  test("render-failed for a PNG when a webp was asked", () => {
    expect(readCapture({ data: PNG.toString("base64") }, "webp")).toMatchObject({
      ok: false,
      reason: "render-failed",
    });
  });
});

/**
 * A snapshot as `DOMSnapshot.captureSnapshot` shapes it: shared strings, the DOM nodes' attributes
 * as pairs of string indices, and layout entries pointing at DOM nodes. Built from `nodes`, each
 * with its `data-od-id` (or none) and its layout (or none, when hidden).
 */
function snapshot(
  nodes: {
    id?: string;
    layout?: {
      bounds: number[];
      scroll?: number[];
      client?: number[];
      offset?: number[];
      styles: string[];
    };
  }[],
) {
  const strings: string[] = [];
  const index = (text: string) => {
    const found = strings.indexOf(text);
    if (found !== -1) return found;
    strings.push(text);
    return strings.length - 1;
  };
  const attributes = nodes.map((node) =>
    node.id === undefined ? [index("class"), index("x")] : [index("data-od-id"), index(node.id)],
  );
  const layout = {
    nodeIndex: [] as number[],
    styles: [] as number[][],
    bounds: [] as number[][],
    scrollRects: [] as number[][],
    clientRects: [] as number[][],
    offsetRects: [] as number[][],
  };
  nodes.forEach((node, i) => {
    if (node.layout === undefined) return;
    layout.nodeIndex.push(i);
    layout.styles.push(node.layout.styles.map(index));
    layout.bounds.push(node.layout.bounds);
    layout.scrollRects.push(node.layout.scroll ?? []);
    layout.clientRects.push(node.layout.client ?? []);
    layout.offsetRects.push(node.layout.offset ?? []);
  });
  return { documents: [{ nodes: { attributes }, layout }], strings };
}

describe("readSnapshot", () => {
  const answer = snapshot([
    { layout: { bounds: [0, 0, 1280, 800], styles: ["block", "0px"] } },
    {
      id: "b",
      layout: {
        bounds: [80, 80, 390, 300],
        scroll: [0, 0, 500, 300],
        // `clientLeft`, `clientTop`: a 2 px left border, a 3 px top one.
        client: [2, 3, 390, 300],
        // Laid out 392 px wide: a transform shows it narrower.
        offset: [0, 0, 392, 303],
        styles: ["block", "390px"],
      },
    },
    {
      id: "t",
      layout: {
        bounds: [100.328125, 95.5, 200.671875, 18],
        scroll: [0, 0, 201, 18],
        client: [0, 0, 201, 18],
        offset: [20, 16, 201, 18],
        styles: ["inline", "auto"],
      },
    },
    { id: "h" },
    // A text node of `t`: its own layout entry, with no rects.
    { layout: { bounds: [100, 95, 20, 18], styles: ["inline", "auto"] } },
  ]);

  test("each node's box, scroll and client sizes and computed styles, in the order asked", () => {
    expect(snapshotParams(["display", "width"])).toEqual({
      computedStyles: ["display", "width"],
      includeDOMRects: true,
    });
    expect(readSnapshot(answer, ["t", "b"], ["display", "width"])).toEqual([
      {
        box: { x: 100.328125, y: 95.5, width: 200.671875, height: 18 },
        scrollWidth: 201,
        scrollHeight: 18,
        clientWidth: 201,
        clientHeight: 18,
        clientLeft: 0,
        clientTop: 0,
        offsetLeft: 20,
        offsetTop: 16,
        offsetWidth: 201,
        offsetHeight: 18,
        styles: { display: "inline", width: "auto" },
      },
      {
        box: { x: 80, y: 80, width: 390, height: 300 },
        scrollWidth: 500,
        scrollHeight: 300,
        clientWidth: 390,
        clientHeight: 300,
        clientLeft: 2,
        clientTop: 3,
        offsetLeft: 0,
        offsetTop: 0,
        offsetWidth: 392,
        offsetHeight: 303,
        styles: { display: "block", width: "390px" },
      },
    ]);
  });

  test("a node with no layout (hidden) or no element is null", () => {
    expect(readSnapshot(answer, ["h", "nope", "b"], ["display", "width"])?.slice(0, 2)).toEqual([
      null,
      null,
    ]);
  });

  test("only the first element with an ID counts", () => {
    const twice = snapshot([
      { id: "a", layout: { bounds: [1, 2, 3, 4], styles: [] } },
      { id: "a", layout: { bounds: [5, 6, 7, 8], styles: [] } },
    ]);
    expect(readSnapshot(twice, ["a"], [])?.[0]?.box).toEqual({ x: 1, y: 2, width: 3, height: 4 });
  });

  test.each([
    ["nothing", undefined],
    ["no strings", { documents: answer.documents }],
    ["no documents", { strings: answer.strings }],
    ["strings that are not", { ...answer, strings: [1, 2] }],
    [
      "bounds that are not numbers",
      snapshot([{ id: "b", layout: { bounds: [0, 0, Number.NaN, 1], styles: ["block", "1px"] } }]),
    ],
    [
      "a box of three numbers",
      snapshot([{ id: "b", layout: { bounds: [0, 0, 1], styles: ["block", "1px"] } }]),
    ],
    [
      "fewer styles than asked",
      snapshot([{ id: "b", layout: { bounds: [0, 0, 1, 1], styles: ["block"] } }]),
    ],
  ])("%s: not a snapshot", (_, value) => {
    expect(readSnapshot(value, ["b"], ["display", "width"])).toBeUndefined();
  });

  test("no offset rects: not a snapshot", () => {
    const broken = snapshot([{ id: "b", layout: { bounds: [0, 0, 1, 1], styles: [] } }]);
    Reflect.deleteProperty(broken.documents[0]?.layout ?? {}, "offsetRects");
    expect(readSnapshot(broken, ["b"], [])).toBeUndefined();
  });

  test("a style value that is not a string index: not a snapshot", () => {
    const broken = snapshot([{ id: "b", layout: { bounds: [0, 0, 1, 1], styles: ["block"] } }]);
    broken.documents[0]?.layout.styles[0]?.push(999);
    expect(readSnapshot(broken, ["b"], ["display", "width"])).toBeUndefined();
  });
});

describe("readAccessibility", () => {
  // A page: the document, the artboard `board` > [h1 `h` > "Hi", hidden p `gone`], then a div
  // with no node ID. The strings table holds attribute names and values.
  const strings = ["data-od-id", "board", "h", "gone", "class"];
  const page = {
    strings,
    documents: [
      {
        nodes: {
          parentIndex: [-1, 0, 1, 2, 1, 0],
          nodeType: [9, 1, 1, 3, 1, 1],
          backendNodeId: [1, 5, 9, 10, 11, 12],
          attributes: [[], [0, 1], [4, 2, 0, 2], [], [0, 3], []],
        },
        layout: { nodeIndex: [0, 1, 2, 3, 5] },
      },
    ],
  };
  const tree = {
    nodes: [
      {
        nodeId: "1",
        backendDOMNodeId: 1,
        role: { value: "RootWebArea" },
        ignored: false,
        childIds: ["2"],
      },
      {
        nodeId: "2",
        backendDOMNodeId: 5,
        role: { value: "none" },
        ignored: true,
        childIds: ["3", "6"],
      },
      {
        nodeId: "3",
        backendDOMNodeId: 9,
        role: { value: "heading" },
        name: { value: "Hi" },
        ignored: false,
        childIds: ["4"],
      },
      {
        nodeId: "4",
        backendDOMNodeId: 10,
        role: { value: "StaticText" },
        name: { value: "Hi" },
        ignored: false,
        childIds: ["5"],
      },
      { nodeId: "5", role: { value: "InlineTextBox" }, name: { value: "Hi" }, ignored: false },
      {
        nodeId: "6",
        backendDOMNodeId: 12,
        role: { value: "generic" },
        ignored: false,
        childIds: [],
      },
    ],
  };
  const rows = (nodeId: string) => {
    const read = readAccessibility(page, tree, nodeId);
    if (read === undefined || !read.found) throw new Error("not read");
    return read.nodes.map((node) => [node.id, node.role, node.name, node.nodeId, node.inside]);
  };

  test("ties each entry to its node: an element by its ID, a run of text by its element's", () => {
    expect(readAccessibility(page, tree, "board")).toMatchObject({
      found: true,
      rendered: true,
    });
    expect(rows("board")).toEqual([
      ["1", "RootWebArea", "", null, false],
      ["2", "none", "", "board", true],
      ["3", "heading", "Hi", "h", true],
      ["4", "StaticText", "Hi", "h", true],
      ["5", "InlineTextBox", "Hi", null, false],
      ["6", "generic", "", null, false],
    ]);
    expect(rows("h").map((row) => row[4])).toEqual([false, false, true, true, false, false]);
    const [, second] = (
      readAccessibility(page, tree, "board") as {
        nodes: { ignored: boolean; children: string[] }[];
      }
    ).nodes;
    expect([second?.ignored, second?.children]).toEqual([true, ["3", "6"]]);
  });

  test("a node with no layout box is not rendered; one with no element is not found", () => {
    expect(readAccessibility(page, tree, "gone")).toMatchObject({
      found: true,
      rendered: false,
    });
    expect(readAccessibility(page, tree, "nope")).toEqual({ found: false });
  });

  test.each([
    ["no strings", { ...page, strings: undefined }, tree],
    ["no documents", { strings }, tree],
    [
      "lists of different lengths",
      {
        strings,
        documents: [
          { ...page.documents[0], nodes: { ...page.documents[0]?.nodes, nodeType: [9] } },
        ],
      },
      tree,
    ],
    ["no tree", page, null],
    ["a node without an ID", page, { nodes: [{ role: { value: "none" } }] }],
    ["children that are not IDs", page, { nodes: [{ nodeId: "1", childIds: [2] }] }],
  ])("anything but CDP's answers: undefined (%s)", (_, answer, ax) => {
    expect(readAccessibility(answer, ax, "board")).toBeUndefined();
  });
});
