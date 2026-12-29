import { describe, expect, test } from "bun:test";
import { artboardPosition, getChildren, libraryImagePath, type NodeId } from "@opendesign/core";
import type { Rect } from "../src/camera.ts";
import { createEditor } from "../src/editor.ts";
import { editor, HUMAN, page } from "./helpers.ts";

/** Where artboards a person adds go when only the canvas tells their width (`width: auto`). */

const GAP = 80;
/** An artboard with no width of its own, `width` px wide once laid out. */
const auto = (width: number) => `<div><div style="width: ${width}px; height: 100px"></div></div>`;

/** The width of an image's stand-in. */
const natural = (each: HTMLElement) =>
  each.tagName === "CANVAS" ? (each as HTMLCanvasElement).width : 0;

/**
 * The widest `width` in px of an element and what it holds, `undefined` for a hidden one; its left
 * edge, for an artboard, is that of its slot and its `margin-left`.
 */
function boxOf(element: Element): Rect | undefined {
  const all = [element, ...element.querySelectorAll("*")] as HTMLElement[];
  if (all[0]!.style.display === "none") return undefined;
  const root = element.closest<HTMLElement>('[style*="--w"]');
  const pixels = (value: string) =>
    Number.parseFloat(value === "var(--w)" ? root!.style.getPropertyValue("--w") : value) || 0;
  const width = Math.max(0, ...all.map((each) => pixels(each.style.width) || natural(each)));
  const x = pixels(element.parentElement!.style.left) + pixels(all[0]!.style.marginLeft);
  return { x, y: 0, width, height: 100 };
}

const hash = (digit: string) => digit.repeat(64);
/** The natural sizes of the images there are, by their address. */
const images: Record<string, { width: number; height: number }> = {
  [libraryImagePath(hash("a"))]: { width: 900, height: 10 },
  "data:image/png;base64,Bbbb": { width: 1000, height: 10 },
};

/** An editor on an empty page; with `cullingFrom` 0, nothing is mounted but what it asks for. */
function fixture(cullingFrom?: number) {
  const { session, doc, execute } = editor();
  const pageId = execute("createPage", { name: "Page" }).output.pageId!;
  const { container } = page();
  let time = 1_000_000;
  const run = (name: string, input: unknown) => {
    const result = session.execute(name, input, { author: HUMAN, time: (time += 1000) });
    if (!result.ok) return result;
    created.applyPatches(result.patches);
    return { ok: true as const, output: result.output };
  };
  const created = createEditor(container, doc, {
    ...(cullingFrom === undefined ? {} : { cullingFrom }),
    runCommand: run,
    gesture: {
      begin: () => session.beginGesture({ author: HUMAN, time: (time += 1000) }),
      run,
      end: (keep) => {
        const ended = keep ? session.commitGesture() : session.cancelGesture();
        if (ended.patches.length > 0) created.applyPatches(ended.patches);
      },
      touch: () => {},
      active: () => session.gesture !== null,
      history: () => {},
    },
    imageSize: async (address) => images[address] ?? null,
    measure: (_layer, elements) =>
      new Map(
        [...elements].flatMap(([id, element]) => {
          const box = boxOf(element);
          return box === undefined ? [] : [[id, box] as const];
        }),
      ),
  });
  const paste = (html: string): NodeId[] => {
    const place = { page: pageId, parent: pageId, after: undefined };
    const inserted = created.insertMarkup(place, { html, notAdded: [] });
    if (!inserted.ok) throw new Error(inserted.message);
    return inserted.output.nodeIds;
  };
  const lefts = (ids: readonly NodeId[]) => ids.map((id) => artboardPosition(doc, id)?.x);
  return { session, doc, container, editor: created, pageId, run, paste, lefts };
}

describe("artboards whose width only the canvas tells", () => {
  test("pasted one after the other or together, they do not overlap; each paste is one entry", () => {
    const f = fixture();
    const [first = ""] = f.paste(auto(800));
    const [second = "", third = ""] = f.paste(auto(700) + auto(100));
    expect(f.lefts([first, second, third])).toEqual([0, 880, 880 + 700 + GAP]);
    f.session.undo();
    expect(getChildren(f.doc, f.pageId)).toEqual([first]);
  });

  test("duplicated, the copies go past the rendered edges, in one entry", () => {
    const f = fixture();
    const [first = ""] = f.paste(auto(800));
    f.editor.select([first]);
    f.editor.run("duplicate");
    const [copy = ""] = f.editor.selection();
    expect(copy).not.toBe(first);
    expect(f.lefts([copy])).toEqual([880]);
    f.session.undo();
    expect(getChildren(f.doc, f.pageId)).toEqual([first]);
  });

  test("moved out of a frame onto the page, they are as wide as they show there", () => {
    const f = fixture();
    const [board = ""] = f.paste(`<div style="width: 300px">${auto(700)}${auto(900)}</div>`);
    const nodeIds = getChildren(f.doc, board);
    expect(f.editor.moveNodes({ nodeIds, parent: f.pageId, index: 1 }).ok).toBe(true);
    expect(f.lefts(nodeIds)).toEqual([380, 380 + 700 + GAP]);
    f.session.undo();
    expect(getChildren(f.doc, board)).toEqual(nodeIds);
  });

  test("an artboard culled before it was measured is mounted for its width", () => {
    const f = fixture(0);
    const [first = ""] = f.paste(auto(800));
    const [second = ""] = f.paste(auto(100));
    expect(f.lefts([first, second])).toEqual([0, 880]);
  });

  test("an empty or hidden one keeps 400 px; widths that styles tell change nothing", () => {
    const f = fixture();
    const [empty = ""] = f.paste("<div></div>");
    const [sized = ""] = f.paste(`<div style="width: 390px"></div>`);
    f.run("setNodeProps", { nodeIds: [empty], hidden: true });
    const [last = ""] = f.paste(auto(100));
    expect(f.lefts([empty, sized, last])).toEqual([0, 480, 480 + 390 + GAP]);
  });

  test("one moved right by its margin: the next goes past its edge, not its width", () => {
    const f = fixture();
    const html = `<div style="margin-left: 200px"><div style="width: 200px"></div></div>`;
    f.paste(html);
    const [second = ""] = f.paste(html);
    const [third = ""] = f.paste(auto(100));
    expect(f.lefts([second, third])).toEqual([480, 480 + 400 + GAP]);
  });

  test("a width in px that `min-width: max-content` may raise is measured", () => {
    const f = fixture();
    f.paste(
      `<div style="width: 200px; min-width: max-content"><div style="width: 800px"></div></div>`,
    );
    const [second = ""] = f.paste(auto(100));
    expect(f.lefts([second])).toEqual([880]);
  });

  test("the widest of the token modes counts, whichever shows", () => {
    const f = fixture();
    const set = (value: string, mode?: string) =>
      f.run("setToken", { name: "--w", type: "dimension", value, ...(mode ? { mode } : {}) });
    set("200px");
    f.run("addMode", { name: "wide" });
    set("700px", "wide");
    f.paste(`<div><div style="width: var(--w)"></div></div>`);
    const [second = ""] = f.paste(auto(100));
    expect(f.lefts([second])).toEqual([700 + GAP]);
    // The mode shown is the one that was.
    const root = f.container.querySelector<HTMLElement>('[style*="--w"]')!;
    expect(root.style.getPropertyValue("--w")).toBe("200px");
  });

  test("with no room for one once measured, nothing is pasted, and the answer says why", () => {
    const f = fixture();
    const [first = ""] = f.paste(auto(800));
    f.run("setArtboardPositions", { positions: [{ nodeId: first, x: 999_400, y: 0 }] });
    const place = { page: f.pageId, parent: f.pageId, after: undefined };
    const inserted = f.editor.insertMarkup(place, { html: auto(100), notAdded: [] });
    expect(inserted).toMatchObject({ ok: false, message: expect.stringContaining("no room") });
    expect(getChildren(f.doc, f.pageId)).toEqual([first]);
    f.editor.select([first]);
    f.editor.run("duplicate");
    expect(getChildren(f.doc, f.pageId)).toEqual([first]);
  });

  test("images that did not load yet count at their natural size, and stay in place", async () => {
    const f = fixture();
    const image = (digit: string) => `<img src="asset://${hash(digit)}">`;
    const place = { page: f.pageId, parent: f.pageId, after: undefined };
    const html = `<div>${image("a")}</div>${image("b")}<div>${image("c")}</div>${auto(50)}`;
    // The first is in the library, the second was just added to it; nobody has the third.
    const added = new Map([["data:image/png;base64,Bbbb", `asset://${hash("b")}`]]);
    await f.editor.readImageSizes(place, { html, added });
    const ids = f.paste(html);
    expect(f.lefts(ids)).toEqual([0, 980, 980 + 1000 + GAP, 2060 + 400 + GAP]);
    expect(f.container.querySelectorAll(".od-canvas img, img")).toHaveLength(3);
    expect(f.container.querySelector("canvas[style]")).toBeNull();
    // Where the pointer is, nothing is spaced.
    expect(f.editor.readImageSizes({ ...place, at: { x: 0, y: 0 } }, { html, added })).toBeNull();
  });

  test("copies of an image the canvas shows already count at its size before they load", () => {
    const f = fixture();
    const ids = f.paste(`<div><img src="asset://${hash("c")}"></div>`.repeat(2));
    for (const image of f.container.querySelectorAll("img")) {
      Object.defineProperty(image, "naturalWidth", { value: 600 });
      Object.defineProperty(image, "naturalHeight", { value: 10 });
      image.style.width = "600px";
    }
    f.editor.select(ids);
    f.editor.run("duplicate");
    const [first = NaN, second = NaN] = f.lefts(f.editor.selection());
    expect(second - first).toBe(600 + GAP);
  });
});
