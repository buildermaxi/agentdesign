import { describe, expect, test } from "bun:test";
import type { NodeId } from "@opendesign/core";
import { chance, generate, pick, pickCommand, seededRandom } from "@opendesign/core/testing";
import { createBoxCache } from "../src/boxes.ts";
import type { Rect } from "../src/camera.ts";
import {
  ARTBOARD_LOD_PX,
  type CullArtboard,
  estimateBox,
  LOD_HYSTERESIS,
  lodLevel,
  MAX_LOD_LEVEL,
  MOVING_BUDGET_NODES,
  planCulling,
  REST_MS,
  RESTING_BUDGET_NODES,
  sizeBucket,
} from "../src/culling.ts";
import { createEditor, LOD_ATTRIBUTE, NO_FILTERS_ATTRIBUTE } from "../src/editor.ts";
import { EMPTY_METRICS } from "../src/metrics.ts";
import { createScene, PLACEHOLDER_ATTRIBUTE, SIZE_ATTRIBUTE } from "../src/scene.ts";
import { describeScene, editor, HUMAN, manualTimers, page, sceneOn } from "./helpers.ts";

const VIEW: Rect = { x: 0, y: 0, width: 1000, height: 800 };

const at = (x: number, y = 0, size = 500): Rect => ({ x, y, width: size, height: size });
/** A square of side `px` in the view. */
const side = (px: number) => at(100, 100, px);

function artboard(id: string, box: Rect | null | undefined, more: Partial<CullArtboard> = {}) {
  return {
    id,
    box,
    estimate: box ?? at(20_000),
    nodes: 10,
    mounted: false,
    pinned: false,
    ...more,
  } satisfies CullArtboard;
}

describe("planning", () => {
  test("mounts the pinned first, then what is in view nearest first, near, then to measure", () => {
    const plan = planCulling(
      [
        artboard("unknown", undefined),
        artboard("near", at(1200)),
        artboard("far", at(5000)),
        artboard("edge", at(900)),
        artboard("center", at(250, 150)),
        artboard("pinned", at(9000), { pinned: true }),
      ],
      { views: [VIEW], zoom: 1, moving: false },
    );
    expect(plan.mount).toEqual(["pinned", "center", "edge", "near", "unknown"]);
    expect(plan.unmount).toEqual([]);
    expect(plan.pending).toBe(false);
  });

  test("the margin has a hysteresis: kept mounted until beyond the larger one", () => {
    // Past the mount margin (half a view: up to x = 1500), within the unmount margin (a view: up
    // to x = 2000).
    const between = at(VIEW.width * 1.6);
    const beyond = at(VIEW.width * 2.1);
    const plan = planCulling(
      [
        artboard("kept", between, { mounted: true }),
        artboard("not mounted", between),
        artboard("gone", beyond, { mounted: true }),
      ],
      { views: [VIEW], zoom: 1, moving: false },
    );
    expect(plan.mount).toEqual([]);
    expect(plan.unmount).toEqual(["gone"]);
  });

  test("an artboard too small on screen shows as its placeholder, with a hysteresis", () => {
    const plan = planCulling(
      [
        artboard("small", side(ARTBOARD_LOD_PX - 1), { mounted: true }),
        artboard("still", side(ARTBOARD_LOD_PX + 1), { mounted: true }),
        artboard("not yet", side(ARTBOARD_LOD_PX * LOD_HYSTERESIS - 1)),
        artboard("large", side(ARTBOARD_LOD_PX * LOD_HYSTERESIS + 1)),
      ],
      { views: [VIEW], zoom: 1, moving: false },
    );
    expect(plan.mount).toEqual(["large"]);
    expect(plan.unmount).toEqual(["small"]);
  });

  test("a frame does at most its budget, but always one artboard, however large", () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      artboard(`a${i}`, at(i * 10), { nodes: RESTING_BUDGET_NODES / 2 }),
    );
    const plan = planCulling(many, { views: [VIEW], zoom: 1, moving: false });
    expect(plan.mount).toHaveLength(2);
    expect(plan.pending).toBe(true);
    const huge = planCulling([artboard("huge", at(0), { nodes: RESTING_BUDGET_NODES * 10 })], {
      views: [VIEW],
      zoom: 1,
      moving: false,
    });
    expect(huge.mount).toEqual(["huge"]);
    expect(huge.pending).toBe(false);
  });

  test("while the camera moves, only what is in view mounts, on a smaller budget", () => {
    const plan = planCulling(
      [
        artboard("in view", at(0), { nodes: MOVING_BUDGET_NODES - 10 }),
        artboard("in view too", at(400), { nodes: MOVING_BUDGET_NODES - 10 }),
        artboard("near", at(1200)),
        artboard("unknown", undefined),
        artboard("gone", at(9000), { mounted: true }),
        artboard("pinned", at(9000), { pinned: true }),
      ],
      { views: [VIEW], zoom: 1, moving: true },
    );
    // "in view too" is the nearer to the view's middle.
    expect(plan.mount).toEqual(["pinned", "in view too"]);
    expect(plan.unmount).toEqual([]);
    expect(plan.pending).toBe(true);
    expect(plan.deferred).toBe(true);
  });

  test("never measured but estimated in view: mounted while the camera moves, as what shows", () => {
    const plan = planCulling(
      [
        artboard("unknown here", undefined, {
          estimate: { x: 300, y: 200, width: 400, height: 0 },
        }),
        artboard("unknown away", undefined),
      ],
      { views: [VIEW], zoom: 1, moving: true },
    );
    expect(plan.mount).toEqual(["unknown here"]);
    expect(plan.deferred).toBe(true);
  });

  test("an artboard is in view when what it holds is, beyond its own box", () => {
    // Its box is out of every margin, but a node inside it overflows into the view.
    const overflowing = artboard("overflowing", at(5000), {
      extent: { x: 0, y: 0, width: 5500, height: 500 },
    });
    const plan = planCulling(
      [
        overflowing,
        artboard("kept", at(5000), {
          mounted: true,
          extent: { x: 0, y: 0, width: 5500, height: 500 },
        }),
      ],
      {
        views: [VIEW],
        zoom: 1,
        moving: false,
      },
    );
    expect(plan.mount).toEqual(["overflowing"]);
    expect(plan.unmount).toEqual([]);
  });

  test("an artboard that renders nothing is unmounted, and never mounted again for it", () => {
    const plan = planCulling(
      [artboard("hidden", null, { mounted: true }), artboard("hidden too", null)],
      { views: [VIEW], zoom: 1, moving: false },
    );
    expect(plan.unmount).toEqual(["hidden"]);
    expect(plan.mount).toEqual([]);
  });

  test("the level of detail goes by power-of-two steps of the zoom", () => {
    expect(lodLevel(8)).toBe(-1);
    expect(lodLevel(4)).toBe(0);
    // 1 and 1.9 are the same step.
    expect(lodLevel(1)).toBe(2);
    expect(lodLevel(1.9)).toBe(2);
    expect(lodLevel(0.02)).toBe(MAX_LOD_LEVEL);
    expect(sizeBucket({ x: 0, y: 0, width: 0.5, height: 0 })).toBe(0);
    expect(sizeBucket({ x: 0, y: 0, width: 3, height: 1 })).toBe(2);
    expect(sizeBucket({ x: 0, y: 0, width: 4, height: 1 })).toBe(3);
    expect(sizeBucket({ x: 0, y: 0, width: 300, height: 1 })).toBeNull();
    // At 100%, a node under 4 px hides: a 3 px one is in bucket 2.
    expect(sizeBucket({ x: 0, y: 0, width: 3, height: 3 })! <= lodLevel(1)).toBe(true);
    expect(sizeBucket({ x: 0, y: 0, width: 8, height: 8 })! <= lodLevel(1)).toBe(false);
  });

  test("an artboard never measured is estimated from its position and its sizes in pixels", () => {
    expect(estimateBox({ x: 10, y: 20 }, { width: "390px", height: "50%" })).toEqual({
      x: 10,
      y: 20,
      width: 390,
      height: 0,
    });
  });
});

/** A page of `count` artboards, each holding a frame with a text. */
function artboards(count: number) {
  const e = editor();
  const pageId = e.execute("createPage", { name: "P" }).output.pageId!;
  const ids: { artboard: NodeId; frame: NodeId; text: NodeId }[] = [];
  for (let i = 0; i < count; i++) {
    const board = e.execute("createArtboard", { pageId, name: `A${i}`, width: 1000, height: 1000 })
      .output.nodeId!;
    const frame = e.execute("createNode", { parent: board, type: "Frame", tag: "div", name: "F" })
      .output.nodeId!;
    const text = e.execute("createNode", {
      parent: frame,
      type: "Text",
      tag: "p",
      name: "T",
      text: `text ${i}`,
    }).output.nodeId!;
    ids.push({ artboard: board, frame, text });
  }
  e.execute("setArtboardPositions", {
    positions: ids.map(({ artboard: nodeId }, i) => ({ nodeId, x: i * 3000, y: 0 })),
  });
  return { ...e, pageId, ids };
}

/** The nodes of `doc` with an element in `container`. */
function mountedIds(container: HTMLElement): Set<string> {
  return new Set(
    Array.from(container.querySelectorAll("[data-od-id]"), (found) =>
      found.getAttribute("data-od-id"),
    ).filter((id): id is string => id !== null),
  );
}

describe("the scene, culled", () => {
  test("below its threshold, a page mounts whole; from it, nothing until asked", () => {
    const { doc, ids } = artboards(3);
    const whole = page();
    createScene(whole.container, doc, { cullingFrom: 10 });
    expect(mountedIds(whole.container).size).toBe(9);
    const culled = page();
    const scene = createScene(culled.container, doc, { cullingFrom: 9 });
    expect(scene.culling()).toBe(true);
    expect(mountedIds(culled.container).size).toBe(0);
    expect(scene.artboards()).toEqual(ids.map((each) => each.artboard));
    expect(scene.nodeCount(ids[0]!.artboard)).toBe(3);
    scene.mount(ids[1]!.artboard);
    expect([...mountedIds(culled.container)].toSorted()).toEqual(Object.values(ids[1]!).toSorted());
    expect(scene.artboardOf(ids[1]!.text)).toBe(ids[1]!.artboard);
    expect([...scene.elementsOf(ids[1]!.artboard).keys()].toSorted()).toEqual(
      Object.values(ids[1]!).toSorted(),
    );
    expect(scene.elementsOf(ids[0]!.artboard).size).toBe(0);
  });

  test("an unmounted artboard leaves a placeholder of its size and color, at its position", () => {
    const e = artboards(2);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const [first] = e.ids;
    scene.mount(first!.artboard);
    scene.unmount(first!.artboard, { x: 0, y: 0, width: 1000, height: 1000 });
    expect(scene.isMounted(first!.artboard)).toBe(false);
    const placeholder = container.querySelector<HTMLElement>(`[${PLACEHOLDER_ATTRIBUTE}]`)!;
    expect(placeholder.style.width).toBe("1000px");
    expect(placeholder.style.height).toBe("1000px");
    expect(placeholder.style.backgroundColor).not.toBe("");
    // The artboard's color and position change while it is unmounted: its placeholder follows.
    const { patches: colored } = e.execute("setStyles", {
      nodeIds: [first!.artboard],
      declarations: [{ property: "background-color", value: "#ff0000" }],
    });
    scene.applyPatches(colored);
    expect(placeholder.style.getPropertyValue("background-color")).toBe("#ff0000");
    const { patches: placed } = e.execute("setArtboardPositions", {
      positions: [{ nodeId: first!.artboard, x: 50, y: 60 }],
    });
    scene.applyPatches(placed);
    expect(placeholder.parentElement!.getAttribute("style")).toContain("left: 50px; top: 60px");
    expect(mountedIds(container).size).toBe(0);
  });

  test("a write to an unmounted node shows once its artboard is mounted again", () => {
    const e = artboards(2);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const [first] = e.ids;
    const change = scene.applyPatches(
      e.execute("setText", { nodeId: first!.text, text: "written away" }).patches,
    );
    expect(change.touched.has(first!.text)).toBe(true);
    expect(mountedIds(container).has(first!.text)).toBe(false);
    scene.mount(first!.artboard);
    expect(container.querySelector(`[data-od-id="${first!.text}"]`)!.textContent).toBe(
      "written away",
    );
  });

  test("a node moved between a mounted and an unmounted artboard follows the DOM", () => {
    const e = artboards(2);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const [shown, away] = e.ids;
    scene.mount(shown!.artboard);
    // Into the unmounted one: out of the DOM.
    scene.applyPatches(
      e.execute("moveNodes", { nodeIds: [shown!.frame], parent: away!.artboard }).patches,
    );
    expect(mountedIds(container)).toEqual(new Set([shown!.artboard]));
    // Back: built again, with its text.
    scene.applyPatches(
      e.execute("moveNodes", { nodeIds: [shown!.frame, away!.frame], parent: shown!.artboard })
        .patches,
    );
    expect(mountedIds(container)).toEqual(
      new Set([shown!.artboard, shown!.frame, shown!.text, away!.frame, away!.text]),
    );
  });

  test("an artboard unmounted then moved into a mounted one is built there", () => {
    const e = artboards(2);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const [host, guest] = e.ids;
    scene.mount(host!.artboard);
    scene.applyPatches(
      e.execute("moveNodes", { nodeIds: [guest!.artboard], parent: host!.artboard }).patches,
    );
    expect(scene.artboards()).toEqual([host!.artboard]);
    expect(mountedIds(container).has(guest!.text)).toBe(true);
    expect(container.querySelectorAll(`[${PLACEHOLDER_ATTRIBUTE}]`)).toHaveLength(0);
  });

  test("an unmounted artboard deleted or moved into another leaves no slot behind", () => {
    const e = artboards(3);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const [host, deleted, moved] = e.ids;
    for (const { artboard: id } of e.ids) {
      scene.mount(id);
      scene.unmount(id, { x: 0, y: 0, width: 1000, height: 1000 });
    }
    scene.mount(host!.artboard);
    const slots = () => scene.layer.firstElementChild!.children.length;
    expect(slots()).toBe(3);
    scene.applyPatches(e.execute("deleteNodes", { nodeIds: [deleted!.artboard] }).patches);
    expect(slots()).toBe(2);
    scene.applyPatches(
      e.execute("moveNodes", { nodeIds: [moved!.artboard], parent: host!.artboard }).patches,
    );
    expect(slots()).toBe(1);
    expect(container.querySelectorAll(`[${PLACEHOLDER_ATTRIBUTE}]`)).toHaveLength(0);
    expect(mountedIds(container).has(moved!.text)).toBe(true);
  });

  test("an unmounted artboard moved to another page is forgotten, its slot gone", () => {
    const e = artboards(2);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const [kept, moved] = e.ids;
    scene.mount(moved!.artboard);
    scene.unmount(moved!.artboard, { x: 0, y: 0, width: 1000, height: 1000 });
    const other = e.execute("createPage", { name: "Other" });
    scene.applyPatches(other.patches);
    scene.applyPatches(
      e.execute("moveNodes", { nodeIds: [moved!.artboard], parent: other.output.pageId! }).patches,
    );
    expect(scene.artboards()).toEqual([kept!.artboard]);
    expect(scene.layer.firstElementChild!.children).toHaveLength(1);
    expect(scene.isMounted(moved!.artboard)).toBe(false);
    // Back on the shown page, it is built mounted, like any artboard arriving.
    scene.applyPatches(
      e.execute("moveNodes", { nodeIds: [moved!.artboard], parent: e.pageId }).patches,
    );
    expect(scene.isMounted(moved!.artboard)).toBe(true);
  });

  test("a page that becomes culled reports every artboard changed: all measured and marked", () => {
    const e = artboards(2);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 7 });
    const change = scene.applyPatches(
      e.execute("createNode", { parent: e.ids[0]!.frame, type: "Frame", tag: "div", name: "G" })
        .patches,
    );
    expect(scene.culling()).toBe(true);
    expect(change.all).toBe(true);
  });

  test("a page that grows past the threshold is culled from then on, all of it mounted", () => {
    const e = artboards(1);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 5 });
    expect(scene.culling()).toBe(false);
    scene.applyPatches(
      e.execute("createNode", { parent: e.ids[0]!.frame, type: "Frame", tag: "div", name: "G" })
        .patches,
    );
    expect(scene.culling()).toBe(false);
    scene.applyPatches(
      e.execute("createNode", { parent: e.ids[0]!.frame, type: "Frame", tag: "div", name: "H" })
        .patches,
    );
    expect(scene.culling()).toBe(true);
    expect(scene.isMounted(e.ids[0]!.artboard)).toBe(true);
    expect(mountedIds(container).size).toBe(5);
  });

  test("sizes are marked for the level of detail, but not on an exempt node", () => {
    const e = artboards(1);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const { artboard: board, frame, text } = e.ids[0]!;
    scene.mount(board);
    const boxes = new Map<NodeId, Rect>([
      [board, { x: 0, y: 0, width: 1000, height: 1000 }],
      [frame, { x: 0, y: 0, width: 30, height: 10 }],
      [text, { x: 0, y: 0, width: 3, height: 3 }],
    ]);
    scene.markSizes(board, boxes, new Set([text]));
    const sizeOf = (id: string) =>
      container.querySelector(`[data-od-id="${id}"]`)!.getAttribute(SIZE_ATTRIBUTE);
    // The frame holds the exempt text: unmarked too.
    expect([sizeOf(board), sizeOf(frame), sizeOf(text)]).toEqual([null, null, null]);
    scene.markSizes(board, boxes, new Set());
    expect([sizeOf(frame), sizeOf(text)]).toEqual(["5", "2"]);
  });

  test("an exempt node's ancestors are not marked either: hidden, they would hide it", () => {
    const e = artboards(1);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const { artboard: board, frame, text } = e.ids[0]!;
    scene.mount(board);
    const boxes = new Map<NodeId, Rect>([
      [board, { x: 0, y: 0, width: 1000, height: 1000 }],
      [frame, { x: 0, y: 0, width: 3, height: 3 }],
      [text, { x: 0, y: 0, width: 3, height: 3 }],
    ]);
    const sizeOf = (id: string) =>
      container.querySelector(`[data-od-id="${id}"]`)!.getAttribute(SIZE_ATTRIBUTE);
    scene.markSizes(board, boxes, new Set([text]));
    expect([sizeOf(frame), sizeOf(text)]).toEqual([null, null]);
    scene.markSizes(board, boxes, new Set());
    expect([sizeOf(frame), sizeOf(text)]).toEqual(["2", "2"]);
  });

  test("a node is marked no smaller than what it holds: hiding it never hides a larger one", () => {
    const e = artboards(1);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const { artboard: board, frame, text } = e.ids[0]!;
    scene.mount(board);
    // A 3 px anchor holding a 100 px node (absolutely positioned, or overflowing): marked as it.
    const boxes = new Map<NodeId, Rect>([
      [board, { x: 0, y: 0, width: 1000, height: 1000 }],
      [frame, { x: 0, y: 0, width: 3, height: 3 }],
      [text, { x: 0, y: 0, width: 100, height: 10 }],
    ]);
    scene.markSizes(board, boxes, new Set());
    const sizeOf = (id: string) =>
      container.querySelector(`[data-od-id="${id}"]`)!.getAttribute(SIZE_ATTRIBUTE);
    expect([sizeOf(frame), sizeOf(text)]).toEqual(["7", "7"]);
    // Holding one too large to ever hide: never hidden either.
    boxes.set(text, { x: 0, y: 0, width: 1000, height: 10 });
    scene.markSizes(board, boxes, new Set());
    expect([sizeOf(frame), sizeOf(text)]).toEqual([null, null]);
  });

  test("filters can be turned off unless an absolute node's containing block is a filtered one", () => {
    const e = artboards(1);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const { frame, text } = e.ids[0]!;
    const style = (nodeIds: string[], property: string, value: string) =>
      scene.applyPatches(
        e.execute("setStyles", { nodeIds, declarations: [{ property, value }] }).patches,
      );
    style([frame], "filter", "blur(2px)");
    expect(scene.filtersRemovable()).toBe(true);
    style([text], "position", "absolute");
    expect(scene.filtersRemovable()).toBe(false);
    // Positioned, the filtered node was the containing block already.
    style([frame], "position", "relative");
    expect(scene.filtersRemovable()).toBe(true);
  });
});

/** An element and its subtree as text: tag, attributes sorted, a leaf's text. */
function describeElement(top: Element): string {
  const lines: string[] = [];
  const walk = (node: Element, depth: number) => {
    const attributes = node
      .getAttributeNames()
      .toSorted()
      .map((name) => `${name}="${node.getAttribute(name)}"`)
      .join(" ");
    const text =
      node.children.length === 0 && node.textContent !== "" ? ` "${node.textContent}"` : "";
    lines.push(`${"  ".repeat(depth)}<${node.localName} ${attributes}>${text}`);
    for (const child of node.children) walk(child, depth + 1);
  };
  walk(top, 0);
  return lines.join("\n");
}

/** The artboards of a scene's DOM, each as text, by artboard ID. */
function byArtboard(container: HTMLElement): Map<string, string> {
  const out = new Map<string, string>();
  const root = container.querySelector<HTMLElement>("[inert]")!;
  for (const slot of root.children) {
    const top = slot.firstElementChild;
    const id = top?.getAttribute("data-od-id");
    if (id !== null && id !== undefined) out.set(id, describeElement(top!));
  }
  return out;
}

/** The tokens the scene's root carries. */
function rootTokens(container: HTMLElement): string {
  return describeScene(container).split("\n")[0]!;
}

test("200 random sequences, culled: each mounted artboard equals the same one in a fresh scene", () => {
  const fresh = page();
  let mounts = 0;
  let unmounts = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const rng = seededRandom(seed);
    const s = sceneOn();
    // The helper's scene is not culled: one more on the same document is.
    const culled = page();
    const scene = createScene(culled.container, s.doc, { cullingFrom: 0 });
    let time = 0;
    for (let step = 0; step < 40; step++) {
      const roll = rng();
      const boards = scene.artboards();
      if (roll < 0.25 && boards.length > 0) {
        const id = pick(rng, boards)!;
        if (scene.isMounted(id)) {
          scene.unmount(id, chance(rng, 0.5) ? { x: 0, y: 0, width: 10, height: 10 } : null);
          unmounts++;
        } else {
          scene.mount(id);
          mounts++;
        }
      } else {
        const name = pickCommand(rng);
        const input = generate(name, s.doc, rng);
        const result = s.session.execute(name, input, { author: HUMAN, time: (time += 1000) });
        if (result.ok && result.patches.length > 0) {
          s.scene.applyPatches(result.patches);
          scene.applyPatches(result.patches);
        }
      }
      if (scene.shownPage() !== s.scene.shownPage()) continue;
      const reference = createScene(fresh.container, s.doc, { cullingFrom: Infinity });
      const shown = scene.shownPage();
      if (shown !== null) reference.showPage(shown);
      reference.showMode(scene.shownMode());
      const expected = byArtboard(fresh.container);
      const tokens = rootTokens(fresh.container);
      reference.destroy();
      const actual = byArtboard(culled.container);
      expect(rootTokens(culled.container)).toBe(tokens);
      for (const [id, text] of actual) {
        if (expected.get(id) !== text) {
          throw new Error(
            `seed ${seed}, step ${step}, artboard ${id}:\n--- fresh\n${expected.get(id)}\n--- culled\n${text}`,
          );
        }
      }
      for (const id of scene.artboards()) {
        expect(actual.has(id)).toBe(scene.isMounted(id));
      }
      // One slot per artboard: none left behind by an artboard gone while unmounted.
      expect(scene.layer.firstElementChild!.children.length).toBe(scene.artboards().length);
    }
  }
  expect(mounts).toBeGreaterThan(100);
  expect(unmounts).toBeGreaterThan(100);
}, 60_000);

describe("the box cache, per artboard", () => {
  test("a node moved from one artboard to another stays watched for its size", () => {
    const e = artboards(2);
    const { window, container } = page();
    const observed = new Set<unknown>();
    class Recording {
      observe(target: unknown) {
        observed.add(target);
      }
      unobserve(target: unknown) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    }
    Object.assign(window, { ResizeObserver: Recording });
    const scene = createScene(container, e.doc);
    const boxes = createBoxCache({
      layer: scene.layer,
      scene,
      measure: (_layer, elements) =>
        new Map([...elements.keys()].map((id) => [id, { x: 0, y: 0, width: 1, height: 1 }])),
      onStale: () => {},
    });
    boxes.get();
    const [first, second] = e.ids;
    // Into the first artboard, which comes first: watched there before it is left here. A page
    // not culled is invalidated whole.
    scene.applyPatches(
      e.execute("moveNodes", { nodeIds: [second!.frame], parent: first!.artboard }).patches,
    );
    boxes.invalidate();
    const element = container.querySelector(`[data-od-id="${second!.frame}"]`);
    expect(observed.has(element)).toBe(true);
    expect(observed.size).toBe(6);
    boxes.destroy();
  });

  test("a hidden node moved or deleted: watched where it is, and no longer once gone", () => {
    const e = artboards(2);
    const { window, container } = page();
    const observed = new Set<unknown>();
    class Recording {
      observe(target: unknown) {
        observed.add(target);
      }
      unobserve(target: unknown) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    }
    Object.assign(window, { ResizeObserver: Recording });
    const [first, second] = e.ids;
    e.execute("setNodeProps", { nodeIds: [first!.frame], hidden: true });
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    for (const { artboard: id } of e.ids) scene.mount(id);
    // A hidden node renders nothing: never measured, so no box tells where it was.
    const boxes = createBoxCache({
      layer: scene.layer,
      scene,
      measure: (_layer, elements) =>
        new Map(
          [...elements.keys()]
            .filter((id) => id !== first!.frame && id !== first!.text)
            .map((id) => [id, { x: 0, y: 0, width: 1, height: 1 }]),
        ),
      onStale: () => {},
    });
    boxes.get();
    const hidden = container.querySelector(`[data-od-id="${first!.frame}"]`);
    boxes.invalidate(
      scene.applyPatches(
        e.execute("moveNodes", { nodeIds: [first!.frame], parent: second!.artboard }).patches,
      ).touched,
    );
    // Its first artboard unmounted: it stays watched in the second.
    scene.unmount(first!.artboard, { x: 0, y: 0, width: 1, height: 1 });
    boxes.mounted([first!.artboard]);
    expect(observed.has(hidden)).toBe(true);
    // Deleted: no longer watched.
    boxes.invalidate(
      scene.applyPatches(e.execute("deleteNodes", { nodeIds: [first!.frame] }).patches).touched,
    );
    expect(observed.has(hidden)).toBe(false);
    // What is left: the second artboard's own three.
    expect(observed.size).toBe(3);
    boxes.destroy();
  });

  test("an artboard's extent covers what overflows it, and stays with it unmounted", () => {
    const e = artboards(1);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const { artboard: board, text } = e.ids[0]!;
    scene.mount(board);
    const boxes = createBoxCache({
      layer: scene.layer,
      scene,
      measure: (_layer, elements) =>
        new Map(
          [...elements.keys()].map((id) => [
            id,
            id === text
              ? { x: 1500, y: 100, width: 100, height: 20 }
              : { x: 0, y: 0, width: 1000, height: 1000 },
          ]),
        ),
      onStale: () => {},
    });
    boxes.get();
    expect(boxes.extent(board)).toEqual({ x: 0, y: 0, width: 1600, height: 1000 });
    scene.unmount(board, boxes.get().get(board)!);
    boxes.mounted([board]);
    expect(boxes.extent(board)).toEqual({ x: 0, y: 0, width: 1600, height: 1000 });
    boxes.destroy();
  });

  test("an unmounted artboard keeps its boxes until a change touches it", () => {
    const e = artboards(2);
    const { container } = page();
    const scene = createScene(container, e.doc, { cullingFrom: 0 });
    const [first, second] = e.ids;
    for (const { artboard: id } of e.ids) scene.mount(id);
    const measured: string[] = [];
    const boxes = createBoxCache({
      layer: scene.layer,
      scene,
      measure: (_layer, elements) => {
        measured.push(...elements.keys());
        return new Map([...elements.keys()].map((id) => [id, { x: 1, y: 2, width: 3, height: 4 }]));
      },
      onStale: () => {},
    });
    expect(boxes.get().size).toBe(6);
    measured.length = 0;
    scene.unmount(first!.artboard, boxes.get().get(first!.artboard)!);
    boxes.mounted([first!.artboard]);
    expect(boxes.get().has(first!.text)).toBe(true);
    expect(boxes.known(first!.artboard)).toBe(true);
    expect(measured).toEqual([]);
    // A change in the mounted one measures it alone.
    const change = scene.applyPatches(
      e.execute("setText", { nodeId: second!.text, text: "x" }).patches,
    );
    boxes.invalidate(change.touched);
    boxes.get();
    expect(measured.toSorted()).toEqual(Object.values(second!).toSorted());
    // A change in the unmounted one: its boxes are unknown until it is measured again.
    boxes.invalidate(
      scene.applyPatches(e.execute("setText", { nodeId: first!.text, text: "y" }).patches).touched,
    );
    expect(boxes.get().has(first!.text)).toBe(false);
    expect(boxes.known(first!.artboard)).toBe(false);
    boxes.destroy();
  });
});

/**
 * An editor on a culled page of `count` artboards 1000 × 1000, 3000 apart, in a 1000 × 800
 * window, whose frames, `ResizeObserver`s, animation clock and timers the test drives.
 */
function culledEditor(count = 3) {
  const e = artboards(count);
  const { window, container } = page();
  const queued: (() => void)[] = [];
  const watched = new Map<() => void, Set<unknown>>();
  class Recording {
    readonly targets = new Set<unknown>();
    constructor(callback: () => void) {
      watched.set(callback, this.targets);
    }
    observe(target: unknown) {
      this.targets.add(target);
    }
    unobserve(target: unknown) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  const timeline = { currentTime: 0 };
  Object.defineProperty(window.document, "timeline", { value: timeline });
  Object.assign(window, {
    ResizeObserver: Recording,
    requestAnimationFrame: (run: () => void) => queued.push(run),
  });
  const clock = manualTimers();
  /** Where each node is: an artboard at its position, the rest in its middle. */
  const boxOf = (id: string): Rect => {
    let board = id;
    const isPage = (each: string) => Object.hasOwn(e.doc.pages, each);
    while (!isPage(e.doc.relations[board]!.parent)) board = e.doc.relations[board]!.parent;
    const { x, y } = e.doc.relations[board]!.position!;
    return board === id
      ? { x, y, width: 1000, height: 1000 }
      : { x: x + 450, y: y + 450, width: 100, height: 50 };
  };
  const measuredIds: string[] = [];
  const created = createEditor(container, e.doc, {
    runCommand: (name, input) => {
      const result = e.session.execute(name, input, { author: HUMAN, time: 1 });
      if (!result.ok) return result;
      created.applyPatches(result.patches);
      return { ok: true, output: result.output };
    },
    timers: clock.timers,
    isMac: false,
    cullingFrom: 0,
    // As the DOM's: a node's metrics need its element.
    metrics: (id) =>
      container.querySelector(`[data-od-id="${id}"]`) === null ? null : EMPTY_METRICS,
    measure: (_layer, elements) => {
      measuredIds.push(...elements.keys());
      return new Map([...elements.keys()].map((id) => [id, boxOf(id)]));
    },
  });
  const viewport = container.querySelector<HTMLElement>(".od-viewport")!;
  Object.defineProperty(viewport, "clientWidth", { value: 1000 });
  Object.defineProperty(viewport, "clientHeight", { value: 800 });
  const apply = (name: string, input: unknown) => {
    const { patches, output } = e.execute(name, input);
    created.applyPatches(patches);
    return output as Record<string, string>;
  };
  const canvas = container.querySelector(".od-hud");
  const layer = container.querySelector<HTMLElement>(".od-camera")!;
  /** Runs frames until none is asked for, `limit` at most; returns how many ran. */
  const frames = (limit = 50) => {
    let ran = 0;
    while (queued.length > 0 && ran < limit) {
      for (const run of queued.splice(0)) run();
      for (const [callback, targets] of watched) if (targets.has(canvas)) callback();
      ran++;
    }
    return ran;
  };
  /** Lets `ms` go by on the animation clock and the timers, then runs the frames. */
  const wait = (ms: number) => {
    timeline.currentTime += ms;
    clock.advance(ms);
    frames();
  };
  const mounted = (id: string) => container.querySelector(`[data-od-id="${id}"]`) !== null;
  const click = (x: number, y: number) => {
    for (const type of ["pointerdown", "pointerup"]) {
      viewport.dispatchEvent(
        new window.PointerEvent(type, {
          clientX: x,
          clientY: y,
          button: 0,
          pointerId: 1,
          bubbles: true,
          cancelable: true,
        }) as unknown as Event,
      );
    }
  };
  const wheel = (deltaX: number, deltaY = 0) =>
    viewport.dispatchEvent(
      new window.WheelEvent("wheel", {
        deltaX,
        deltaY,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
  return {
    ...e,
    editor: created,
    window,
    container,
    click,
    viewport,
    layer,
    frames,
    wait,
    mounted,
    wheel,
    measuredIds,
    boxOf,
    /** A second page, with an artboard. */
    addPage() {
      const { pageId } = apply("createPage", { name: "Two" });
      const size = { width: 90, height: 90 };
      return { nodeId: apply("createArtboard", { pageId, name: "F", ...size }).nodeId! };
    },
    /** Shows the middle artboard alone, at 100%: the others are unmounted once the camera rests. */
    zoomIn() {
      created.run("zoom-to-100");
      wait(1000);
    },
  };
}

describe("the editor, culled", () => {
  test("a page opens in batches within the frame budget, busy until done, the view first", () => {
    const c = culledEditor(3);
    // Busy from the start: nothing is mounted until the first frame.
    expect(c.viewport.getAttribute("aria-busy")).toBe("true");
    // Each artboard costs 3 nodes: all of them fit in one frame.
    c.frames(1);
    expect(c.mounted(c.ids[0]!.text) && c.mounted(c.ids[2]!.text)).toBe(true);
    c.frames();
    expect(c.viewport.hasAttribute("aria-busy")).toBe(false);
  });

  test("what is revealed is shown and selected, then the view before it as it was (#22)", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const [near, far] = [c.ids[0]!, c.ids[2]!];
    c.editor.select([c.ids[1]!.artboard]);
    c.wait(1000);
    const was = c.editor.viewState();
    const inView = (id: string) => {
      const { zoom, x, y } = c.editor.viewState().cameras.get(c.pageId)!;
      const box = c.boxOf(id);
      const [left, top] = [box.x * zoom + x, box.y * zoom + y];
      return left < 1000 && left + box.width * zoom > 0 && top < 800 && top + box.height * zoom > 0;
    };
    for (const { text } of [near, far]) {
      expect(inView(text)).toBe(false);
      expect(c.editor.reveal([text])).toBe(true);
      c.wait(1000);
      expect(inView(text)).toBe(true);
      expect(c.editor.viewState().selection).toEqual([text]);
      expect(c.editor.stillRevealed()).toBe(true);
    }
    // The person goes elsewhere: with the camera alone, or by what they select.
    c.editor.select([near.artboard]);
    expect(c.editor.stillRevealed()).toBe(false);
    c.editor.select([]);
    expect(c.editor.reveal([near.text])).toBe(true);
    // Asked for, and not there yet.
    expect(c.editor.stillRevealed()).toBe(true);
    c.wait(1000);
    c.wheel(300, 200);
    expect(c.editor.stillRevealed()).toBe(false);
    c.editor.showView(was);
    c.wait(1000);
    expect(c.editor.viewState()).toEqual(was);
    // Nothing there to show: what is shown stays.
    expect(c.editor.reveal(["gone"])).toBe(false);
    c.wait(1000);
    expect(c.editor.viewState()).toEqual(was);
    // From another page, which kept no view: the one left comes back with its own.
    const { nodeId } = c.addPage();
    expect(c.editor.reveal([nodeId])).toBe(true);
    c.wait(1000);
    expect(c.editor.shownPage()).not.toBe(c.pageId);
    c.editor.showView(was);
    c.wait(1000);
    const back = c.editor.viewState();
    expect([back.page, back.selection]).toEqual([was.page, was.selection]);
    expect(back.cameras.get(c.pageId)).toEqual(was.cameras.get(c.pageId)!);
  });

  test("busy while the level of detail waits for the camera to rest", () => {
    const c = culledEditor(1);
    c.frames();
    expect(c.layer.getAttribute(LOD_ATTRIBUTE)).not.toBe(String(lodLevel(1)));
    c.editor.run("zoom-to-100");
    c.wait(REST_MS / 2);
    // Everything is mounted; only the level waits.
    expect(c.viewport.getAttribute("aria-busy")).toBe("true");
    c.wait(1000);
    expect(c.layer.getAttribute(LOD_ATTRIBUTE)).toBe(String(lodLevel(1)));
    expect(c.viewport.hasAttribute("aria-busy")).toBe(false);
  });

  test("busy from mounting an artboard to measure it until it is unmounted again", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const { artboard: board, text } = c.ids[0]!;
    c.editor.applyPatches(c.execute("setText", { nodeId: text, text: "x" }).patches);
    c.frames(1);
    expect(c.mounted(board)).toBe(true);
    expect(c.viewport.getAttribute("aria-busy")).toBe("true");
    c.frames();
    expect(c.mounted(board)).toBe(false);
    expect(c.viewport.hasAttribute("aria-busy")).toBe(false);
  });

  test("not busy once what was inserted is seen to be in view", () => {
    const c = culledEditor(3);
    c.frames();
    const { artboard: parent } = c.ids[1]!;
    const place = { page: c.pageId, parent, after: undefined };
    const image = { src: `asset://${"a".repeat(64)}`, width: 10, height: 10 };
    expect(c.editor.insertImages(place, [image]).ok).toBe(true);
    c.frames();
    expect(c.viewport.hasAttribute("aria-busy")).toBe(false);
  });

  test("culling turned on again: busy at once, before the frame that mounts", () => {
    const c = culledEditor(3);
    c.frames();
    c.editor.setCullingFrom(Infinity);
    c.frames();
    expect(c.viewport.hasAttribute("aria-busy")).toBe(false);
    c.editor.setCullingFrom(0);
    expect(c.viewport.getAttribute("aria-busy")).toBe("true");
    c.frames();
    expect(c.mounted(c.ids[1]!.text)).toBe(true);
    expect(c.viewport.hasAttribute("aria-busy")).toBe(false);
  });

  test("at rest, what the camera does not show is unmounted; while it moves, it stays", () => {
    const c = culledEditor(3);
    c.frames();
    c.editor.run("zoom-to-100");
    // Moving: nothing unmounted yet, and the level of detail is not changed.
    c.wait(REST_MS / 2);
    const [left, middle, right] = c.ids;
    expect(c.mounted(left!.artboard) && c.mounted(right!.artboard)).toBe(true);
    expect(c.viewport.getAttribute("aria-busy")).toBe("true");
    c.wait(1000);
    expect(c.mounted(middle!.text)).toBe(true);
    expect(c.mounted(left!.artboard) || c.mounted(right!.artboard)).toBe(false);
    expect(c.container.querySelectorAll(`[${PLACEHOLDER_ATTRIBUTE}]`)).toHaveLength(2);
    expect(c.viewport.hasAttribute("aria-busy")).toBe(false);
    // At 100%, nodes under 4 px hide: the level, set once at rest.
    expect(c.layer.getAttribute(LOD_ATTRIBUTE)).toBe(String(lodLevel(1)));
    expect(c.layer.hasAttribute(NO_FILTERS_ATTRIBUTE)).toBe(false);
  });

  test("the measured-box cache keeps an unmounted node's box: zoom to fit counts it", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const { text } = c.ids[0]!;
    expect(c.mounted(text)).toBe(false);
    // Its metrics need its element (the properties panel reads the selection, always mounted).
    expect(c.editor.measure(text)).toBeNull();
    // Zoom to fit counts it (the cache's own test shows it kept): every artboard is in view, and
    // mounted again.
    c.editor.run("zoom-to-fit");
    c.wait(1000);
    expect(c.ids.every(({ text: id }) => c.mounted(id))).toBe(true);
  });

  test("an agent's write to an unmounted node: its artboard is measured again, then unmounted", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const { artboard: board, text } = c.ids[0]!;
    c.measuredIds.length = 0;
    const result = c.session.execute(
      "setText",
      { nodeId: text, text: "from an agent" },
      { author: { kind: "agent", id: "a" }, time: 5 },
    );
    if (!result.ok) throw new Error(result.message);
    c.editor.applyPatches(result.patches);
    c.wait(0);
    // Mounted to be measured, with the write; then left to its placeholder again.
    expect(c.measuredIds).toContain(text);
    expect(c.mounted(board)).toBe(false);
    c.editor.run("zoom-to-fit");
    c.wait(1000);
    expect(c.container.querySelector(`[data-od-id="${text}"]`)!.textContent).toBe("from an agent");
  });

  test("an artboard written while unmounted mounts as soon as a pan brings it in view", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const { artboard: board, text } = c.ids[2]!;
    const result = c.session.execute(
      "setText",
      { nodeId: text, text: "from an agent" },
      { author: { kind: "agent", id: "a" }, time: 5 },
    );
    if (!result.ok) throw new Error(result.message);
    c.editor.applyPatches(result.patches);
    // Its boxes are unknown now, and the camera never rests: a pan, one wheel event per frame.
    let shown = false;
    for (let i = 0; i < 40 && !shown; i++) {
      c.wheel(100);
      c.wait(16);
      shown = c.mounted(text);
    }
    expect(shown).toBe(true);
    expect(c.mounted(board)).toBe(true);
  });

  test("a node selected from the layers panel mounts, and the camera goes to it", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const { text } = c.ids[2]!;
    expect(c.mounted(text)).toBe(false);
    c.editor.select([text]);
    expect(c.editor.selection()).toEqual([text]);
    c.wait(1000);
    expect(c.mounted(text)).toBe(true);
    // Once the camera got there (it moves once the node is measured).
    c.wait(1000);
    // Centered at the same zoom: a click in the window's middle is on it now, and keeps it (a
    // click on empty canvas would clear it, one on the middle artboard select that).
    c.click(500, 390);
    expect(c.editor.selection()).toEqual([text]);
  });

  test("the selection keeps its artboard mounted, so its outline has a measured box", () => {
    const c = culledEditor(3);
    c.frames();
    const { text } = c.ids[0]!;
    c.editor.select([text]);
    c.zoomIn();
    expect(c.mounted(text)).toBe(true);
    expect(c.editor.measure(text)?.box).toEqual({ x: 450, y: 450, width: 100, height: 50 });
    // Deselected: unmounted at the next rest.
    c.editor.select([]);
    c.wheel(1);
    c.wait(1000);
    expect(c.mounted(text)).toBe(false);
  });

  test("text editing keeps its artboard mounted while the camera goes elsewhere", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const { text } = c.ids[1]!;
    // The middle artboard's text is in the window's middle: a double-click opens it.
    c.click(500, 380);
    c.click(500, 380);
    c.viewport.dispatchEvent(
      new c.window.MouseEvent("dblclick", {
        clientX: 500,
        clientY: 380,
        bubbles: true,
      }) as unknown as Event,
    );
    expect(c.editor.selection()).toEqual([text]);
    expect(c.container.querySelector("[contenteditable]")).not.toBeNull();
    // Far to the right: the text's artboard stays, and so does its editor.
    c.wheel(5000);
    c.wait(1000);
    expect(c.mounted(text)).toBe(true);
    expect(c.container.querySelector("[contenteditable]")).not.toBeNull();
  });

  test("Enter on a text selected unmounted opens it at once: its artboard mounts", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    const { text } = c.ids[0]!;
    c.editor.select([text]);
    // Before any frame mounts it.
    expect(c.mounted(text)).toBe(false);
    c.window.dispatchEvent(new c.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(c.mounted(text)).toBe(true);
    expect(c.container.querySelector("[contenteditable]")).not.toBeNull();
    c.wait(1000);
    expect(c.container.querySelector("[contenteditable]")).not.toBeNull();
  });

  test("the layers panel lists the nodes of unmounted artboards: the document, not the DOM", () => {
    const c = culledEditor(3);
    c.frames();
    c.zoomIn();
    // What the panels read is the document; the editor's selection accepts any node of it.
    c.editor.select([c.ids[0]!.frame, c.ids[2]!.frame]);
    expect(c.editor.selection()).toEqual([c.ids[0]!.frame, c.ids[2]!.frame]);
  });
});

test("a small page is never culled: everything mounted, no level of detail", () => {
  const { container } = page();
  const e = createEditor(container, artboards(2).doc, {
    runCommand: () => ({ ok: true, output: {} }),
  });
  expect(mountedIds(container).size).toBe(6);
  expect(container.querySelector(`[${LOD_ATTRIBUTE}]`)).toBeNull();
  e.destroy();
});
