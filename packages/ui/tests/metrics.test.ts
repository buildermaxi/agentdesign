import { describe, expect, test } from "bun:test";
import { domMetrics } from "../src/metrics.ts";

/** A computed style holding `values`. */
function style(values: Record<string, string>) {
  return { getPropertyValue: (name: string) => values[name] ?? "" };
}

/** A containing block whose padding box is 600 × 500. */
const BLOCK = { clientWidth: 600, clientHeight: 500 };

/**
 * An element whose computed style is `computed`, inside a parent whose content box is 400 × 300
 * (padding 10 on each side) and whose style also holds `parentComputed`, with `BLOCK` as its
 * offset parent: happy-dom computes no layout, so the test gives them.
 */
function reader(computed: Record<string, string>, parentComputed: Record<string, string> = {}) {
  const parentStyle: Record<string, string> = {
    "padding-left": "10px",
    "padding-right": "10px",
    "padding-top": "10px",
    "padding-bottom": "10px",
    ...parentComputed,
  };
  const parent = {
    clientWidth: 420,
    clientHeight: 320,
    styles: parentStyle,
    hasAttribute: () => false,
  };
  const element = {
    parentElement: parent,
    offsetParent: BLOCK,
    getClientRects: () => [{}],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (target: unknown) =>
          style(target === parent ? parentStyle : { "box-sizing": "border-box", ...computed }),
      },
    },
  } as unknown as Element;
  const read = domMetrics(() => new Map([["n", element]]));
  return read("n")!;
}

/** A node's element, whose computed style holds `computed`, in `parentElement`. */
function node(computed: Record<string, string>, parentElement: unknown) {
  return { computed, parentElement, hasAttribute: (name: string) => name === "data-od-id" };
}

describe("the DOM's metrics", () => {
  test("an absolute element is placed where its offsets say, before any transform", () => {
    const absolute = {
      position: "absolute",
      left: "50px",
      top: "20px",
      width: "30px",
      height: "10px",
      "margin-left": "4px",
      "margin-top": "2px",
    };
    const block = { width: 600, height: 500 };
    const box = { x: 54, y: 22, width: 30, height: 10 };
    expect(reader(absolute).placement).toEqual({ block, box });
    for (const [name, value] of [
      ["transform", "matrix(1, 0, 0, 1, 10, 0)"],
      ["translate", "10px"],
      ["rotate", "45deg"],
      ["scale", "2"],
    ] as const)
      expect(reader({ ...absolute, [name]: value }).placement).toEqual({ block, box });
    const padded = { "box-sizing": "content-box", "padding-left": "5px", scale: "2" };
    expect(reader({ ...absolute, ...padded }).placement).toEqual({
      block,
      box: { ...box, width: 35 },
    });
    // In flow, offsets place nothing.
    expect(reader({ ...absolute, position: "relative" }).placement).toBeNull();
  });

  test("a node aligned between its two offsets is placed where it shows", () => {
    const aligned = {
      position: "absolute",
      left: "0px",
      right: "0px",
      top: "10px",
      bottom: "0px",
      width: "50px",
      height: "20px",
      "justify-self": "center",
      "align-self": "end",
    };
    // In 600 × 500: centered at 275, at the end at 480.
    expect(reader(aligned).placement?.box).toEqual({ x: 275, y: 480, width: 50, height: 20 });
    // One offset left auto takes the free room: Chrome gives where it is.
    const one = { ...aligned, right: "550px", bottom: "470px" };
    expect(reader(one).placement?.box).toEqual({ x: 0, y: 10, width: 50, height: 20 });
    const safe = { ...aligned, left: "300px", right: "300px", "justify-self": "safe center" };
    expect(reader(safe).placement?.box.x).toBe(300);
  });

  test("a grid area is measured only when its size is read: never on hover", () => {
    let probes = 0;
    const probe = { style: { cssText: "" }, remove: () => {} };
    const computed = new Map<unknown, Record<string, string>>();
    const grid = {
      clientWidth: 400,
      clientHeight: 100,
      hasAttribute: () => false,
      parentElement: null,
      ownerDocument: {
        createElement: () => {
          probes++;
          return probe;
        },
      },
      append: () => {},
    };
    computed.set(grid, { display: "grid" });
    computed.set(probe, { width: "120px", height: "100px" });
    const element = {
      parentElement: grid,
      offsetParent: grid,
      getClientRects: () => [{}],
      ownerDocument: {
        defaultView: { getComputedStyle: (target: unknown) => style(computed.get(target) ?? {}) },
      },
    } as unknown as Element;
    computed.set(element, { position: "absolute", "max-width": "none", "min-width": "auto" });
    const metrics = domMetrics(() => new Map([["n", element]]))("n")!;
    expect(probes).toBe(0);
    expect(metrics.placement?.block).toEqual({ width: 120, height: 100 });
    expect(metrics.placement?.block).toEqual({ width: 120, height: 100 });
    expect(probes).toBe(1);
  });

  test("the lengths of a parent show through the transforms of the nodes around it", () => {
    // The camera's layer is no node: its scale is the scene's, not the design's.
    const camera = { computed: { scale: "3" }, parentElement: null, hasAttribute: () => false };
    const outer = node({ transform: "matrix(2, 0, 0, 2, 7, 9)" }, camera);
    const inner = node({ rotate: "90deg", scale: "1 0.5" }, outer);
    const element = {
      parentElement: inner,
      getClientRects: () => [{}],
      ownerDocument: {
        defaultView: {
          getComputedStyle: (target: { computed?: Record<string, string> }) =>
            style(target.computed ?? {}),
        },
      },
    } as unknown as Element;
    const axes = domMetrics(() => new Map([["n", element]]))("n")!.axes;
    // Scaled 1 × 0.5, turned a quarter, then doubled: x goes down by 2, y left by 1.
    expect(axes.a).toBeCloseTo(0);
    expect(axes.b).toBeCloseTo(2);
    expect(axes.c).toBeCloseTo(-1);
    expect(axes.d).toBeCloseTo(0);
    expect(reader({}).axes).toEqual({ a: 1, b: 0, c: 0, d: 1 });
  });

  test("limits in px are read as they are", () => {
    const { box } = reader({ "max-width": "120px", "min-height": "8px" });
    expect(box.max.width).toBe(120);
    expect(box.min.height).toBe(8);
  });

  test("a width limit in % is of the parent's content width", () => {
    const { box } = reader({ "max-width": "50%", "min-width": "25%" });
    expect(box.max.width).toBe(200);
    expect(box.min.width).toBe(100);
  });

  test("an absolute element's width limit in % is of its containing block's width", () => {
    const { box } = reader({ position: "absolute", "max-width": "50%" });
    expect(box.max.width).toBe(300);
  });

  test("a grid item's width limit in % is of its grid area: no limit, the parent is not its base", () => {
    const { box } = reader({ "max-width": "50%" }, { display: "grid" });
    expect(box.max.width).toBe(Infinity);
    expect(reader({ "min-width": "50%" }, { display: "inline-grid" }).box.min.width).toBe(0);
  });

  test("a limit it cannot resolve is no limit, never a wrong one", () => {
    const { box } = reader({
      "max-width": "calc(100% - 10px)",
      "min-width": "calc(50% + 4px)",
      "max-height": "50%",
      "min-height": "fit-content",
    });
    expect(box.max.width).toBe(Infinity);
    expect(box.min.width).toBe(0);
    expect(box.max.height).toBe(Infinity);
    expect(box.min.height).toBe(0);
  });

  test.each([
    ["position", "relative"],
    ["transform", "translateX(1px)"],
    ["translate", "1px"],
    ["rotate", "5deg"],
    ["scale", "2"],
    ["filter", "blur(2px)"],
    ["backdrop-filter", "blur(2px)"],
    ["perspective", "100px"],
    ["contain", "paint"],
    ["contain", "layout"],
    ["contain", "strict"],
    ["contain", "content"],
    ["will-change", "transform"],
    ["will-change", "opacity, filter"],
    ["container-type", "inline-size"],
    ["content-visibility", "auto"],
  ])("an element with no offset parent (an svg) finds an ancestor with %s: %s", (name, value) => {
    const positioned = {
      clientWidth: 300,
      clientHeight: 200,
      parentElement: null,
      hasAttribute: () => false,
    };
    const between = { parentElement: positioned, hasAttribute: () => false };
    const computed = new Map<unknown, Record<string, string>>([
      [positioned, { [name]: value }],
      [between, { position: "static", contain: "style", "will-change": "opacity" }],
    ]);
    // An SVGElement has no `offsetParent` property at all.
    const svg = {
      parentElement: between,
      getClientRects: () => [{}],
      ownerDocument: {
        defaultView: {
          getComputedStyle: (target: unknown) => style(computed.get(target) ?? {}),
        },
      },
    } as unknown as Element;
    computed.set(svg, { position: "absolute" });
    const read = domMetrics(() => new Map([["n", svg]]));
    expect(read("n")!.placement?.block).toEqual({ width: 300, height: 200 });
  });
});
