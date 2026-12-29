import { perfDocument } from "@opendesign/core/testing";
import { afterEach, describe, expect, test } from "bun:test";
import { measureTree } from "../src/measured-tree.ts";
import {
  createMemoryFontService,
  type FontService,
  INFO_NAME_LIMIT,
  MAX_INFO_ENTRIES,
  MAX_MEASURED_ARTBOARDS,
  type MeasureRequest,
  type MeasureResult,
} from "../src/index.ts";
import {
  connect,
  type Connection,
  fakeApp,
  fakeRenderer,
  memoryFixture,
  openDocuments,
  output,
  toolError,
} from "./helpers.ts";

/** What `get_document_info` and `get_tree` say of a design an agent did not write (#3). */

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

type Info = {
  document: {
    pageCount: number;
    pages: {
      id: string;
      name: string;
      nameCut?: true;
      artboardCount: number;
      artboards: Record<string, unknown>[];
      cut?: true;
    }[];
    pagesCut?: true;
    fontCount: number;
    fonts: { name: string; status: string | null }[];
    fontsCut?: true;
    tokenCount: number;
    tokens: { types: Record<string, number>; modeCount: number; modes: string[]; modesCut?: true };
  };
  diagnostics?: Record<string, unknown>[];
};

const face = (family: string) => ({ family, faces: [{ weight: 400, style: "normal" as const }] });

/** Each element at 80 px from the page's edges, 0.123 px further each: 200.456 × 100.5. */
const rendered = ({ html, nodeIds }: MeasureRequest): MeasureResult => ({
  ok: true,
  elements: nodeIds.map((id, i) => {
    const tag = new RegExp(`<[^>]*data-od-id="${id}"[^>]*>`).exec(html)?.[0];
    if (tag === undefined || tag.includes("display: none")) return null;
    const box = { x: 80 + i * 0.123, y: 80, width: 200.456, height: 100.5 };
    return {
      box,
      scrollWidth: 0,
      scrollHeight: 0,
      clientWidth: 0,
      clientHeight: 0,
      clientLeft: 0,
      clientTop: 0,
      offsetLeft: 0,
      offsetTop: 0,
      offsetWidth: 0,
      offsetHeight: 0,
      styles: {},
    };
  }),
});

async function fixture({
  measure = rendered,
  fonts,
  renders = true,
}: {
  measure?: (request: MeasureRequest) => MeasureResult;
  fonts?: FontService;
  renders?: boolean;
} = {}) {
  const { host, session } = memoryFixture();
  const { renderer, measures } = fakeRenderer(undefined, measure);
  const file = { path: "/work/A.opendesign", document: "memory", lastSave: null };
  const connection = await connect(openDocuments([{ host, file }]).documents, {
    app: fakeApp().app,
    ...(renders ? { renderer } : {}),
    ...(fonts === undefined ? {} : { fonts }),
  });
  open.push(connection);
  const { call } = connection;
  /** Runs commands on the document itself: many, with no call each. */
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  const page = (name = "Page") => run<{ pageId: string }>("createPage", { name }).pageId;
  const insert = (parent: string, html: string) =>
    run<{ nodeIds: string[] }>("insertHtml", { parent, html }).nodeIds;
  const info = async () => output<Info>(await call("get_document_info"));
  return { call, run, page, insert, info, measures };
}

const board = (style = "width: 100px; height: 50px", name = "Board", inside = "") =>
  `<div data-od-name="${name}" style="${style}">${inside}</div>`;

describe("get_document_info's artboards", () => {
  test("sizes told by styles are given with no render", async () => {
    const f = await fixture();
    const [id] = f.insert(f.page(), board());
    const { document, diagnostics } = await f.info();
    expect(document.pages[0]?.artboards).toEqual([
      { id, name: "Board", x: 0, y: 0, width: 100, height: 50 },
    ]);
    expect(diagnostics).toBeUndefined();
    expect(f.measures).toEqual([]);
  });

  test("the others are measured in one render, a hidden one as it will show", async () => {
    const f = await fixture();
    const page = f.page();
    f.insert(page, board());
    const [tall] = f.insert(page, board("width: 100px"));
    const [hidden] = f.insert(f.page("Two"), board("height: 50px"));
    f.run("setNodeProps", { nodeIds: [hidden], hidden: true });
    const [none] = f.insert(page, board("display: none"));
    const { document, diagnostics } = await f.info();
    const boards = document.pages.flatMap(({ artboards }) => artboards);
    expect(boards.slice(1)).toMatchObject([
      { id: tall, width: 100, height: 100.5, measured: ["height"] },
      { id: none, width: null, height: null },
      { id: hidden, width: 200.46, height: 50, measured: ["width"] },
    ]);
    expect(diagnostics).toBeUndefined();
    expect(f.measures).toHaveLength(1);
  });

  test("a size that cannot be measured is null, and the call says why", async () => {
    const failures: [Parameters<typeof fixture>[0], string][] = [
      [{ renders: false }, "no-renderer"],
      [{ measure: () => ({ ok: false, reason: "timeout", message: "Too slow." }) }, "timeout"],
    ];
    for (const [options, cause] of failures) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      const f = await fixture(options);
      const [id] = f.insert(f.page(), board("width: 100px"));
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      const { document, diagnostics } = await f.info();
      expect(document.pages[0]?.artboards).toEqual([
        { id, name: "Board", x: 0, y: 0, width: 100, height: null },
      ]);
      expect(diagnostics).toMatchObject([{ reason: "size-not-measured", cause, nodeIds: [id] }]);
    }
  });

  test("past the bound, every page keeps a share and says it is cut; no other is rendered", async () => {
    const f = await fixture();
    const [large, small] = [f.page("Large"), f.page("Small")];
    f.insert(large, board("width: 100px").repeat(MAX_INFO_ENTRIES + 5));
    f.insert(small, board("width: 100px").repeat(3));
    const { document } = await f.info();
    expect(document.pages).toMatchObject([
      { artboardCount: MAX_INFO_ENTRIES + 5, cut: true },
      { artboardCount: 3 },
    ]);
    expect(document.pages.map(({ artboards }) => artboards.length)).toEqual([
      MAX_INFO_ENTRIES - 3,
      3,
    ]);
    expect(document.pages[1]).not.toHaveProperty("cut");
    // Each with its slot.
    expect(f.measures.map(({ nodeIds }) => nodeIds.length)).toEqual([2 * MAX_INFO_ENTRIES]);
    // The rest is one call away, with the same fields.
    const { node } = output<{ node: { children: Record<string, unknown>[] } }>(
      await f.call("get_tree", { nodeId: large }),
    );
    expect(node.children).toHaveLength(MAX_INFO_ENTRIES + 5);
    expect(node.children.at(-1)).toMatchObject({ x: 180 * (MAX_INFO_ENTRIES + 4), width: 100 });
  });
});

describe("get_document_info's bounds", () => {
  test("the largest document answers in a few KB: long names, many pages, fonts and modes", async () => {
    const f = await fixture({ fonts: createMemoryFontService([]) });
    const many = MAX_INFO_ENTRIES + 10;
    const long = "🎨".repeat(INFO_NAME_LIMIT + 1);
    for (let i = 0; i < many; i++) {
      const family = `Family ${i} ${"x".repeat(200)}`;
      f.insert(f.page(long), board(`width: 100px; font-family: '${family}'`, long).repeat(3));
    }
    f.run("setToken", { name: "--a", type: "color", value: "red" });
    for (let i = 1; i < many; i++) f.run("addMode", { name: `${i}-`.padEnd(64, "m") });
    const info = await f.info();
    const { document } = info;
    expect(document).toMatchObject({ pageCount: many, pagesCut: true });
    expect(document.pages).toHaveLength(MAX_INFO_ENTRIES);
    expect(document.pages[0]).toMatchObject({
      name: "🎨".repeat(INFO_NAME_LIMIT),
      nameCut: true,
      artboards: [{ name: "🎨".repeat(INFO_NAME_LIMIT), nameCut: true }],
      cut: true,
    });
    expect(document).toMatchObject({ fontCount: many, fontsCut: true });
    expect(document.fonts).toHaveLength(MAX_INFO_ENTRIES);
    expect(document.tokens).toMatchObject({ types: { color: 1 }, modeCount: many, modesCut: true });
    expect(document.tokens.modes).toHaveLength(MAX_INFO_ENTRIES);
    expect(Buffer.byteLength(JSON.stringify(info))).toBeLessThan(24_000);
  });

  test("many fonts on their way are said once, with how many", async () => {
    const families = Array.from({ length: 150 }, (_, i) => `Late ${i}`);
    const fonts = createMemoryFontService([], families.map(face), {
      download: () => new Promise(() => {}),
      waitMs: 1,
    });
    await fonts.fetch(families);
    const f = await fixture({ fonts });
    const texts = families.map((family) => `<p style="font-family: '${family}'">x</p>`).join("");
    const [id] = f.insert(f.page(), board("width: 100px", "Board", texts));
    const info = await f.info();
    expect(info.diagnostics).toEqual([
      { reason: "font-downloading", message: expect.stringContaining("150"), nodeIds: [id] },
    ]);
    // What it was measured at is given all the same.
    expect(info.document.pages[0]?.artboards[0]).toMatchObject({ height: 100.5 });
    expect(Buffer.byteLength(JSON.stringify(info))).toBeLessThan(24_000);
  });

  test("a list as long as the bound is not said to be cut", async () => {
    const f = await fixture();
    for (let i = 0; i < MAX_INFO_ENTRIES; i++) f.insert(f.page("🎨".repeat(80)), board());
    expect(JSON.stringify(await f.info())).not.toContain('ut":true');
  });
});

describe("get_document_info's fonts and tokens", () => {
  test("each family meant is installed, cached or missing, the missing ones first", async () => {
    const fonts = createMemoryFontService([face("Arial")], [face("Inter")]);
    await fonts.addGoogleFamily("Inter");
    const f = await fixture({ fonts });
    f.run("createPage", { name: "P" });
    f.run("setToken", { name: "--body", type: "fontFamily", value: "inter, sans-serif" });
    f.run("addMode", { name: "brand" });
    f.run("setToken", { name: "--body", type: "fontFamily", value: "Nowhere", mode: "brand" });
    const page = f.page();
    f.insert(page, board("width: 1px; height: 1px; font-family: Arial, Fallback"));
    f.insert(page, board("width: 1px; height: 1px; font-family: var(--body)"));
    f.insert(page, board("width: 1px; height: 1px; font-family: monospace"));
    const { document } = await f.info();
    expect(document.fonts).toEqual([
      { name: "Nowhere", status: "missing" },
      { name: "Arial", status: "installed" },
      { name: "inter", status: "cached" },
    ]);
    expect(document.fontCount).toBe(3);
    expect(document.tokens).toEqual({
      types: { fontFamily: 1 },
      modeCount: 2,
      modes: ["default", "brand"],
    });
    // Reading downloads nothing.
    expect(fonts.fetched).toEqual([]);
  });

  test("a host that cannot tell says null, never missing", async () => {
    const cached = createMemoryFontService(null, [face("Inter")]);
    await cached.addGoogleFamily("Inter");
    for (const [options, inter] of [
      [{}, null],
      [{ fonts: cached }, "cached"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      const f = await fixture(options);
      f.insert(f.page(), board("width: 1px; height: 1px; font-family: Arial"));
      f.insert(f.page(), board("width: 1px; height: 1px; font-family: Inter"));
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      const { fonts } = (await f.info()).document;
      expect(fonts).toEqual([
        { name: "Arial", status: null },
        { name: "Inter", status: inter },
      ]);
    }
  });
});

/** How many times `measureTree` lists the relations of a document of `artboards`, too many. */
const walks = async (artboards: number) => {
  const doc = perfDocument({ nodes: artboards * 2, artboards, shape: "mixed", seed: 1 });
  let count = 0;
  const relations = new Proxy(doc.relations, {
    ownKeys(target) {
      count++;
      return Reflect.ownKeys(target);
    },
  });
  const { renderer } = fakeRenderer();
  const read = await measureTree({ ...doc, relations }, undefined, 1, renderer, undefined);
  expect(read).toMatchObject({ ok: false, reason: "too-many-artboards" });
  return count;
};

describe("get_tree's sizes", () => {
  type Entry = { id: string; children?: Entry[]; box?: unknown; width?: number | null };

  test("a size left to the content is null, and nothing is rendered", async () => {
    const f = await fixture();
    const [id = ""] = f.insert(f.page(), board("width: 100px", "Board", "<p>Hi</p>"));
    const { node } = output<{ node: Entry }>(await f.call("get_tree", { nodeId: id }));
    expect(node).toMatchObject({ x: 0, y: 0, width: 100, height: null });
    expect(node.children?.[0]).not.toHaveProperty("width");
    expect(f.measures).toEqual([]);
  });

  test("`measure` gives each node listed its box, from one render", async () => {
    const f = await fixture();
    const page = f.page();
    const inside = `<div><p>Hi</p></div><p data-od-name="Gone" style="display: none">No</p>`;
    const [first = ""] = f.insert(page, board("width: 100px", "Board", inside));
    f.insert(page, board("width: 100px", "Other", "<p>Hi</p>"));
    const { pages } = output<{ pages: Entry[] }>(
      await f.call("get_tree", { depth: 2, measure: true }),
    );
    const [one, two] = pages[0]?.children ?? [];
    expect(one).toMatchObject({ id: first, x: 0, y: 0, width: 200.46, height: 100.5 });
    expect(one).not.toHaveProperty("box");
    expect(one?.children?.map(({ box }) => box)).toEqual([
      { x: expect.any(Number), y: 0, width: 200.46, height: 100.5 },
      null,
    ]);
    expect(two?.children?.[0]?.box).toMatchObject({ y: 0, width: 200.46 });
    expect(f.measures).toHaveLength(1);
    // What `depth` leaves out is not asked for: 2 artboards with their slots, 3 nodes.
    expect(f.measures[0]?.nodeIds).toHaveLength(7);

    // From a node inside an artboard, its box is still from the artboard's corner.
    const { node } = output<{ node: Entry }>(
      await f.call("get_tree", { nodeId: one?.children?.[0]?.id, measure: true }),
    );
    expect(node.box).toMatchObject({ y: 0, width: 200.46 });
    expect(node.children?.[0]?.box).toMatchObject({ y: 0 });
  });

  test("`measure` refuses more artboards than it renders, and says what to ask", async () => {
    const f = await fixture();
    const page = f.page();
    f.insert(page, board().repeat(MAX_MEASURED_ARTBOARDS + 1));
    const error = toolError(await f.call("get_tree", { nodeId: page, measure: true }));
    expect(error).toMatchObject({ kind: "read", reason: "too-many-artboards" });
    expect(error.message).toContain(`${MAX_MEASURED_ARTBOARDS + 1}`);
    // Pages alone have nothing to render.
    output(await f.call("get_tree", { depth: 0, measure: true }));
    expect(f.measures).toEqual([]);
  });

  test("too many artboards are refused with no walk of the document for each", async () => {
    expect(await walks(200)).toBe(await walks(50));
  });

  test("find_nodes gives an artboard's size in the mode it reads", async () => {
    const f = await fixture();
    f.run("setToken", { name: "--w", type: "dimension", value: "390px" });
    f.run("addMode", { name: "wide" });
    f.run("setToken", { name: "--w", type: "dimension", value: "1280px", mode: "wide" });
    f.insert(f.page(), board("width: var(--w); height: 1px"));
    const widths = async (args: Record<string, unknown>) =>
      output<{ matches: Entry[] }>(await f.call("find_nodes", args)).matches.map((m) => m.width);
    expect(await widths({ name: "Board" })).toEqual([390]);
    expect(await widths({ name: "Board", mode: "wide" })).toEqual([1280]);
  });

  test("`measure` fails as a render does, and on an unknown node as a read does", async () => {
    const f = await fixture({
      measure: () => ({ ok: false, reason: "timeout", message: "Too slow." }),
    });
    f.insert(f.page(), board());
    expect(toolError(await f.call("get_tree", { measure: true }))).toMatchObject({
      kind: "render",
      reason: "timeout",
    });
    expect(toolError(await f.call("get_tree", { nodeId: "zz-z", measure: true }))).toMatchObject({
      kind: "read",
      reason: "unknown-node",
    });
    const none = await fixture({ renders: false });
    expect(toolError(await none.call("get_tree", { measure: true }))).toMatchObject({
      kind: "render",
    });
  });
});

test("the guide starts with get_document_info", async () => {
  const { buildGuide } = await import("../src/index.ts");
  expect(buildGuide()).toContain("1. **Read before you write.** get_document_info first");
});
