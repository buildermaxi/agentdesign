import { artboardPosition, createDocument, getChildren, getPages, slotId } from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryFontService,
  createTransactions,
  type FontService,
  type MeasureRequest,
  type MeasureResult,
} from "../src/index.ts";
import { connect, type Connection, fakeRenderer, memoryFixture, output } from "./helpers.ts";

/**
 * Where artboards go when only a render tells their width (`width: auto`): the widths come from a
 * fake renderer, which gives an artboard that of the widest `width` in px its HTML holds.
 */

let connection: Connection | undefined;
afterEach(async () => {
  await connection?.close();
  connection = undefined;
});

const GAP = 80;
/** An artboard with no width of its own, `width` px wide once rendered. */
const auto = (width: number, name = "Auto") =>
  `<div data-od-name="${name}"><div style="width: ${width}px; height: 100px"></div></div>`;

const element = (width: number, x = 80) => ({
  box: { x, y: 80, width, height: 100 },
  scrollWidth: width,
  scrollHeight: 100,
  clientWidth: width,
  clientHeight: 100,
  clientLeft: 0,
  clientTop: 0,
  offsetLeft: 0,
  offsetTop: 0,
  offsetWidth: width,
  offsetHeight: 100,
  styles: {},
});

/**
 * The box of each asked artboard, read in the page's HTML: `null` for a hidden one. Any other element
 * asked for is a slot, at 80 px from the page's edge, from which an artboard's `margin-left` counts.
 */
function renderedWidths({ html, nodeIds }: MeasureRequest): MeasureResult {
  const starts = nodeIds.map((id) => html.indexOf(`data-od-id="${id}"`));
  return {
    ok: true,
    elements: starts.map((start) => {
      if (start < 0) return null;
      const end = Math.min(html.length, ...starts.filter((other) => other > start));
      const own = html.slice(start, end);
      if (/^[^>]*display: none/.test(own)) return null;
      const margin = Number(/^[^>]*margin-left: (-?\d+)px/.exec(own)?.[1] ?? 0);
      const widths = Array.from(own.matchAll(/width: ([\d.]+)px/g), (m) => +m[1]!);
      return element(Math.max(...widths), 80 + margin);
    }),
  };
}

/** The value of token `--w` in a page. */
const tokenWidth = ({ html }: MeasureRequest) => Number(/--w: (\d+)px/.exec(html)?.[1]);

async function fixture(
  measure: (request: MeasureRequest) => MeasureResult | Promise<MeasureResult> = renderedWidths,
  fonts?: FontService,
) {
  const memory = memoryFixture(createDocument());
  const { renderer, measures } = fakeRenderer(undefined, measure as typeof renderedWidths);
  connection = await connect(memory.host, {
    renderer,
    transactions: createTransactions(),
    ...(fonts === undefined ? {} : { fonts }),
  });
  const { call } = connection;
  const { document: doc } = memory.session;
  const page =
    getPages(doc)[0] ?? output<{ pageId: string }>(await call("create_page", { name: "P" })).pageId;
  const insert = async (html: string, parent = page) =>
    output<{ nodeIds: string[] }>(await call("insert_html", { parent, html })).nodeIds;
  /** The left edges of `ids`. */
  const lefts = (ids: readonly string[]) => ids.map((id) => artboardPosition(doc, id)?.x);
  return { ...memory, doc, call, page, insert, lefts, measures };
}

describe("artboards whose width only a render tells", () => {
  test("create_variants: the copies of an artboard 800 px wide once rendered do not overlap", async () => {
    const f = await fixture();
    const [original = ""] = await f.insert(auto(800));
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("create_variants", { artboardId: original, count: 2 }),
    );
    expect(f.lefts([original, ...nodeIds])).toEqual([0, 800 + GAP, 2 * (800 + GAP)]);
  });

  test("one already on the page: the next artboard, created or inserted, goes past its rendered edge", async () => {
    const f = await fixture();
    const [first = ""] = await f.insert(auto(900));
    const created = output<{ nodeId: string }>(
      await f.call("create_artboard", { pageId: f.page, name: "Next", width: 390, height: 844 }),
    ).nodeId;
    const [last = ""] = await f.insert(auto(500));
    expect(f.lefts([first, created, last])).toEqual([0, 980, 980 + 390 + GAP]);
  });

  test("several inserted at once: each goes past the rendered edge of the one before, in one render", async () => {
    const f = await fixture();
    const ids = await f.insert(auto(700) + auto(1200) + auto(300));
    expect(f.lefts(ids)).toEqual([0, 780, 780 + 1200 + GAP]);
    expect(f.measures).toHaveLength(1);
  });

  test("a clone of an artboard in new HTML counts its rendered width", async () => {
    const f = await fixture();
    const [original = ""] = await f.insert(auto(800));
    const ids = await f.insert(`<od-clone node="${original}"></od-clone>${auto(100)}`);
    expect(f.lefts(ids)).toEqual([880, 1760]);
  });

  test("replacing an artboard with several: the next go past the rendered edge of the first", async () => {
    const f = await fixture();
    const [old = ""] = await f.insert(auto(100));
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("insert_html", { replace: old, html: auto(800) + auto(50) }),
    );
    expect(f.lefts(nodeIds)).toEqual([0, 880]);
  });

  test("duplicate_nodes: copies of artboards, and of a frame inside one, do not overlap", async () => {
    const f = await fixture();
    const [board = ""] = await f.insert(auto(800));
    const copies = output<{ nodeIds: string[] }>(
      await f.call("duplicate_nodes", { nodeIds: [board, board] }),
    ).nodeIds;
    expect(f.lefts(copies)).toEqual([880, 1760]);
    const [inner = ""] = getChildren(f.doc, board);
    const [frame = ""] = await f.insert(auto(600), inner);
    const out = output<{ nodeIds: string[] }>(
      await f.call("duplicate_nodes", { nodeIds: [frame, frame], parent: f.page }),
    ).nodeIds;
    expect(f.lefts(out)).toEqual([2640, 2640 + 600 + GAP]);
  });

  test("move_nodes: frames that become artboards are measured as artboards", async () => {
    const f = await fixture();
    const [board = ""] = await f.insert(`<div style="width: 300px">${auto(700)}${auto(900)}</div>`);
    const moved = [...getChildren(f.doc, board)];
    output(await f.call("move_nodes", { nodeIds: moved, parent: f.page }));
    expect(f.lefts(moved)).toEqual([380, 380 + 700 + GAP]);
    // On the page the render showed, both were artboards already.
    expect(f.measures[0]?.nodeIds).toEqual([moved[0]!, slotId(moved[0]!)]);
  });

  test("in a transaction, the staged artboards are the ones measured", async () => {
    const f = await fixture();
    const { transactionId } = output<{ transactionId: string }>(await f.call("begin_transaction"));
    const stage = async (name: string, args: Record<string, unknown>) =>
      output<{ nodeIds: string[] }>(await f.call(name, { ...args, transactionId })).nodeIds;
    const [board = ""] = await stage("insert_html", { parent: f.page, html: auto(800) });
    const copies = await stage("create_variants", { artboardId: board, count: 1 });
    output(await f.call("commit_transaction", { transactionId }));
    expect(f.lefts([board, ...copies])).toEqual([0, 880]);
  });

  test("calls that run at the same time do not overlap one another", async () => {
    const f = await fixture(async (request) => {
      await Bun.sleep(5);
      return renderedWidths(request);
    });
    const all = await Promise.all([700, 800, 900, 1000].map((width) => f.insert(auto(width))));
    const widths = new Map(all.map(([id = ""], i) => [id, 700 + 100 * i]));
    const placed = [...widths].map(([id, width]) => ({ left: f.lefts([id])[0] ?? NaN, width }));
    placed.sort((a, b) => a.left - b.left);
    for (const [i, { left, width }] of placed.entries()) {
      const next = placed[i + 1];
      if (next !== undefined) expect(next.left).toBe(left + width + GAP);
    }
  });

  test("the widest of the token modes counts; modes that differ in color alone are rendered once", async () => {
    const f = await fixture((request) => ({
      ok: true,
      elements: request.nodeIds.map(() => element(tokenWidth(request))),
    }));
    const token = async (name: string, type: string, value: string, mode?: string) =>
      output(await f.call("set_token", { name, type, value, ...(mode ? { mode } : {}) }));
    await token("--ink", "color", "#000000");
    await token("--w", "dimension", "500px");
    output(await f.call("add_mode", { name: "dark" }));
    output(await f.call("add_mode", { name: "wide" }));
    await token("--ink", "color", "#ffffff", "dark");
    await token("--w", "dimension", "1000px", "wide");
    const [board = ""] = await f.insert(`<div><div style="width: var(--w)"></div></div>`);
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("create_variants", { artboardId: board, count: 1 }),
    );
    expect(f.lefts(nodeIds)).toEqual([1000 + GAP]);
    expect(f.measures.map(tokenWidth)).toEqual([500, 1000]);
  });

  test("a hidden artboard keeps the room it takes once shown; an empty one, 400 px", async () => {
    const f = await fixture((request) => {
      const read = renderedWidths(request);
      return read.ok
        ? {
            ...read,
            elements: read.elements.map((e) => ((e?.box.width ?? 0) > 0 ? e : element(0))),
          }
        : read;
    });
    const [hidden = ""] = await f.insert(auto(800));
    output(await f.call("set_node_props", { nodeIds: [hidden], hidden: true }));
    const [empty = ""] = await f.insert("<div></div>");
    const [last = ""] = await f.insert(auto(100));
    expect(f.lefts([empty, last])).toEqual([880, 880 + 400 + GAP]);
    expect(f.doc.nodes[hidden]?.hidden).toBe(true);
  });

  test("widths styles tell are not rendered", async () => {
    const f = await fixture();
    const [board = ""] = await f.insert(`<div style="width: 390px; height: 100px"></div>`);
    output(await f.call("create_variants", { artboardId: board, count: 2 }));
    // Nor that of an artboard nothing goes after.
    await f.insert(auto(800));
    expect(f.measures).toEqual([]);
  });

  test("a render that fails: the artboards are placed all the same, and the answer says so", async () => {
    const f = await fixture(() => ({ ok: false, reason: "timeout", message: "Too slow." }));
    const [board = ""] = await f.insert(auto(800));
    const { nodeIds, diagnostics } = output<{ nodeIds: string[]; diagnostics: object[] }>(
      await f.call("create_variants", { artboardId: board, count: 1 }),
    );
    expect(f.lefts(nodeIds)).toEqual([480]);
    expect(diagnostics).toEqual([
      {
        reason: "width-not-measured",
        cause: "timeout",
        message: expect.stringContaining("Too slow."),
        nodeIds: [board],
      },
    ]);
  });

  test("an artboard moved right by its margin: the next goes past its edge, not its width", async () => {
    const f = await fixture();
    const html = `<div style="margin-left: 200px"><div style="width: 200px; height: 9px"></div></div>`;
    const [first = ""] = await f.insert(html);
    const [next = ""] = await f.insert(auto(100));
    expect(f.lefts([first, next])).toEqual([0, 200 + 200 + GAP]);
  });

  test.each(["min-width: max-content", "min-width: 100%", "padding-left: calc(1px + 1em)"])(
    "a width in px that `%s` may raise is measured",
    async (style) => {
      const f = await fixture();
      const child = `<div style="width: 800px; height: 9px"></div>`;
      const [board = ""] = await f.insert(`<div style="width: 200px; ${style}">${child}</div>`);
      const { nodeIds } = output<{ nodeIds: string[] }>(
        await f.call("create_variants", { artboardId: board, count: 1 }),
      );
      expect(f.lefts(nodeIds)).toEqual([800 + GAP]);
    },
  );

  test("an artboard changed while it was measured is measured again", async () => {
    let edit: (() => Promise<unknown>) | undefined;
    const f = await fixture(async (request) => {
      const measured = renderedWidths(request);
      const now = edit;
      edit = undefined;
      await now?.();
      return measured;
    });
    const widen = (id: string, width: number) => async () =>
      output(await f.call("set_styles", { nodeIds: [id], style: `width: ${width}px` }));
    const [board = ""] = await f.insert(auto(200));
    const [child = ""] = getChildren(f.doc, board);
    edit = widen(child, 800);
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("create_variants", { artboardId: board, count: 1 }),
    );
    expect(f.lefts(nodeIds)).toEqual([800 + GAP]);
    // So is what it copies, of which the first clone is as wide.
    edit = widen(child, 1000);
    const clone = `<od-clone node="${board}"></od-clone>`;
    const clones = await f.insert(clone + clone);
    const [first = NaN, second = NaN] = f.lefts(clones);
    expect(second - first).toBe(1000 + GAP);
  });

  test("ten inserts at the same time do not overlap, and none is a guess", async () => {
    const f = await fixture(async (request) => {
      await Bun.sleep(5);
      return renderedWidths(request);
    });
    const answers = await Promise.all(
      Array.from({ length: 10 }, () => f.call("insert_html", { parent: f.page, html: auto(800) })),
    );
    const all = answers.map((answer) => output<{ nodeIds: string[]; diagnostics: [] }>(answer));
    expect(all.flatMap(({ diagnostics }) => diagnostics)).toEqual([]);
    const lefts = f.lefts(all.flatMap(({ nodeIds }) => nodeIds)) as number[];
    expect(lefts.toSorted((a, b) => a - b)).toEqual(
      Array.from({ length: 10 }, (_, i) => i * (800 + GAP)),
    );
  });

  test("a font on its way is waited for: its text is as wide as it will show", async () => {
    let arrived = false;
    const google = [{ family: "Inter", faces: [] }];
    const fonts = createMemoryFontService([], google, {
      download: async () => {
        await Bun.sleep(30);
        return (arrived = true);
      },
    });
    const measure = ({ nodeIds }: MeasureRequest): MeasureResult => ({
      ok: true,
      elements: nodeIds.map(() => element(arrived ? 1000 : 600)),
    });
    const f = await fixture(measure, fonts);
    const text = `<p style="font-family: Inter">Wide</p>`;
    // The first of the two is measured before the write that starts the download is done.
    const ids = await f.insert(text + text);
    expect(f.lefts(ids)).toEqual([0, 1000 + GAP]);
  });

  test("a font that does not come in time: the answer says which artboards were measured without it", async () => {
    const google = [{ family: "Inter", faces: [] }];
    const fonts = createMemoryFontService([], google, {
      download: () => new Promise(() => {}),
      waitMs: 5,
    });
    const f = await fixture(renderedWidths, fonts);
    const [plain = ""] = await f.insert(auto(300));
    const [board = ""] = await f.insert(
      `<div style="font-family: Inter"><div style="width: 700px"></div></div>`,
    );
    const { nodeIds, diagnostics } = output<{ nodeIds: string[]; diagnostics: object[] }>(
      await f.call("insert_html", { parent: f.page, html: auto(100) }),
    );
    expect(f.lefts([plain, board, ...nodeIds])).toEqual([0, 380, 380 + 700 + GAP]);
    expect(diagnostics).toEqual([
      {
        reason: "width-not-measured",
        cause: "font-downloading",
        message: expect.stringContaining("Inter"),
        nodeIds: [board],
      },
    ]);
  });
});
