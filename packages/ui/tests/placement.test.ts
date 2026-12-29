import { describe, expect, test } from "bun:test";
import { artboardPosition, getChildren, type NodeId } from "@opendesign/core";
import type { Rect } from "../src/camera.ts";
import { createEditor } from "../src/editor.ts";
import { editor, HUMAN, page } from "./helpers.ts";

/** Where artboards a person adds go when only the canvas tells their width (`width: auto`). */

const GAP = 80;
/** An artboard with no width of its own, `width` px wide once laid out. */
const auto = (width: number) => `<div><div style="width: ${width}px; height: 100px"></div></div>`;

/** The widest `width` in px of an element and what it holds, `undefined` for a hidden one. */
function boxOf(element: Element): Rect | undefined {
  const all = [element, ...element.querySelectorAll("*")] as HTMLElement[];
  if (all[0]!.style.display === "none") return undefined;
  const width = Math.max(0, ...all.map((each) => Number.parseFloat(each.style.width) || 0));
  return { x: 0, y: 0, width, height: 100 };
}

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
  return { session, doc, editor: created, pageId, run, paste, lefts };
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
});
