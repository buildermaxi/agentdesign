import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createDocument, createSession, type Document, type FontFaceStyle } from "@opendesign/core";
import {
  createMemoryAssetStore,
  createMemoryFontService,
  DEFAULT_FONT_LIMIT,
  fontOf,
  fontsOf,
  type FontService,
  type ListedFamily,
  MAX_CATALOG_MATCHES,
  MAX_FONT_LIMIT,
  meantFamilies,
  type MeasuredElement,
  type MemoryFontOptions,
  missingFonts,
  type DocumentHost,
  hostFailure,
  sortMatches,
} from "../src/index.ts";
import {
  type Connection,
  connect,
  fakeRenderer,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

const REGULAR = { weight: 400, style: "normal" } as const;
const INSTALLED: ListedFamily[] = [
  { family: "Arial", faces: [REGULAR, { weight: 700, style: "normal" }] },
  { family: "DejaVu Sans", faces: [REGULAR] },
];
const GOOGLE: ListedFamily[] = [
  { family: "Inter", faces: [REGULAR, { weight: 700, style: "italic" }] },
  { family: "Lora", faces: [REGULAR] },
];

/** A document with one artboard, served with a font service on `INSTALLED` and `GOOGLE`. */
async function fixture(fonts: FontService = createMemoryFontService(INSTALLED, GOOGLE)) {
  const { session, host } = memoryFixture();
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  const { pageId } = run<{ pageId: string }>("createPage", { name: "P" });
  const board = run<{ nodeId: string }>("createArtboard", {
    pageId,
    name: "Board",
    width: 390,
    height: 844,
  }).nodeId;
  const connection = await connect(host, { fonts });
  open.push(connection);
  return { session, board, run, call: connection.call };
}

type Written = { nodeIds: string[]; diagnostics: Record<string, unknown>[] };

/** The nodes a `missing-font` diagnostic for `Nope` names, or none. */
function missingNodes(diagnostics: readonly Record<string, unknown>[]): unknown {
  const missing = diagnostics.find(
    (each) => each.reason === "missing-font" && each.family === "Nope",
  );
  return missing === undefined ? [] : missing.nodeIds;
}

/** Families as `list_fonts` gives them: their faces as the catalog writes them. */
const compact = (families: readonly ListedFamily[]) =>
  families.map(({ family, faces }) => ({
    family,
    faces: faces.map(({ weight, style }) => (style === "italic" ? `${weight}i` : weight)).join(","),
  }));

describe("list_fonts and add_google_font", () => {
  test("lists the installed and the cached families, `query` keeping those it names", async () => {
    const f = await fixture();
    expect(output(await f.call("list_fonts"))).toEqual({
      installed: compact(INSTALLED),
      installedTotal: 2,
      cached: [],
      cachedTotal: 0,
    });
    expect(output(await f.call("add_google_font", { family: "inter" }))).toEqual({
      family: "Inter",
      faces: GOOGLE[0]?.faces,
      downloaded: true,
    });
    expect(output(await f.call("list_fonts", { query: "SANS" }))).toEqual({
      installed: compact(INSTALLED.slice(1)),
      installedTotal: 1,
      cached: [],
      cachedTotal: 0,
      google: [],
    });
    expect(output(await f.call("list_fonts", { query: "int" }))).toEqual({
      installed: [],
      installedTotal: 0,
      cached: [],
      cachedTotal: 0,
      google: [{ family: "Inter", faces: "400,700i", cached: true }],
    });
    // Without `query`, there is no `google` to list it in.
    expect(output(await f.call("list_fonts"))).toMatchObject({
      cached: compact(GOOGLE.slice(0, 1)),
      cachedTotal: 1,
    });
  });

  test("a cached family appears once, its faces as the catalog writes them (#199)", async () => {
    const faces = [100, 400, 900].flatMap((weight): FontFaceStyle[] => [
      { weight, style: "normal" },
      { weight, style: "italic" },
    ]);
    const google = [{ family: "Fraunces", faces }];
    const f = await fixture(createMemoryFontService(INSTALLED, google));
    output(await f.call("add_google_font", { family: "Fraunces" }));
    const listed = output(await f.call("list_fonts", { query: "fraunces" }));
    expect(listed).toEqual({
      installed: [],
      installedTotal: 0,
      cached: [],
      cachedTotal: 0,
      google: [{ family: "Fraunces", faces: "100,100i,400,400i,900,900i", cached: true }],
    });
    expect(JSON.stringify(listed).split("Fraunces")).toHaveLength(2);
  });

  test("a cached family the cut catalog leaves out stays in `cached`", async () => {
    const google = Array.from({ length: MAX_CATALOG_MATCHES + 1 }, (_, i) => ({
      family: `Sans ${String(i).padStart(2, "0")}`,
      faces: [REGULAR],
    }));
    const f = await fixture(createMemoryFontService([], google));
    const last = `Sans ${MAX_CATALOG_MATCHES}`;
    output(await f.call("add_google_font", { family: "Sans 00" }));
    output(await f.call("add_google_font", { family: last }));
    expect(output(await f.call("list_fonts", { query: "sans" }))).toMatchObject({
      cached: [{ family: last, faces: "400" }],
      cachedTotal: 1,
      googleCut: true,
    });
  });

  test("installed fonts that could not be listed are `null`, with the reason", async () => {
    const f = await fixture(createMemoryFontService(null, GOOGLE));
    expect(output(await f.call("list_fonts"))).toEqual({
      installed: null,
      installedError: "Chrome refused to list them.",
      cached: [],
      cachedTotal: 0,
    });
  });

  test(`a page of at most ${DEFAULT_FONT_LIMIT} families per list, \`limit\` and \`offset\` moving it (#129)`, async () => {
    const installed = Array.from({ length: 200 }, (_, i) => ({
      family: `Family ${String(i).padStart(3, "0")}`,
      faces: [REGULAR],
    }));
    const f = await fixture(createMemoryFontService(installed, GOOGLE));
    await f.call("add_google_font", { family: "Lora" });
    type Page = {
      installed: { family: string; faces: string }[];
      installedTotal: number;
      cached: { family: string; faces: string }[];
      cut?: true;
    };
    const first = output<Page>(await f.call("list_fonts"));
    expect(first.installed).toEqual(compact(installed.slice(0, DEFAULT_FONT_LIMIT)));
    expect<unknown[]>([first.installedTotal, first.cut, first.cached]).toEqual([
      200,
      true,
      compact(GOOGLE.slice(1, 2)),
    ]);
    const last = output<Page>(await f.call("list_fonts", { offset: 150, limit: 100 }));
    expect(last.installed).toEqual(compact(installed.slice(150)));
    expect(last.cached).toEqual([]);
    expect(last).not.toHaveProperty("cut");
    const named = output<Page>(await f.call("list_fonts", { query: "family 19", limit: 3 }));
    expect(named.installed.map(({ family }) => family)).toEqual([
      "Family 190",
      "Family 191",
      "Family 192",
    ]);
    expect([named.installedTotal, named.cut]).toEqual([10, true]);
    const refused = await Promise.all(
      [{ limit: 0 }, { limit: MAX_FONT_LIMIT + 1 }, { offset: -1 }, { limit: 1.5 }].map(
        async (args) => (await f.call("list_fonts", args)).isError,
      ),
    );
    expect(refused).toEqual([true, true, true, true]);
  });

  test("a family is downloaded once; an unknown one is a `font` error", async () => {
    const fonts = createMemoryFontService(INSTALLED, GOOGLE);
    const f = await fixture(fonts);
    expect(output(await f.call("add_google_font", { family: "Lora" }))).toMatchObject({
      downloaded: true,
    });
    expect(output(await f.call("add_google_font", { family: "LORA" }))).toMatchObject({
      family: "Lora",
      downloaded: false,
    });
    expect(fonts.added).toEqual(["Lora"]);
    expect(toolError(await f.call("add_google_font", { family: "Comic Sans" }))).toMatchObject({
      kind: "font",
      reason: "unknown-family",
    });
  });
});

/** A family neither installed nor in the Google Fonts catalog: never downloaded. */
const NOWHERE = "Nowhere";

describe("writes say when a family is missing", () => {
  test("insert_html: one diagnostic per missing family meant, with the nodes using it", async () => {
    const fonts = createMemoryFontService(INSTALLED, GOOGLE);
    const f = await fixture(fonts);
    const html =
      `<div style="font-family: Inter, Arial, sans-serif"><p style="font-family: 'inter'">a</p>` +
      `<p style="font-family: sans-serif, ${NOWHERE}">b</p>` +
      `<p style="font-family: arial, Lora">c</p>` +
      `<p style="font-family: system-ui, sans-serif">d</p></div>`;
    const written = output<Written>(await f.call("insert_html", { parent: f.board, html }));
    const [div = ""] = written.nodeIds;
    const kids = f.session.document.relations;
    const paragraphs = Object.keys(kids).filter((id) => kids[id]?.parent === div);
    // Kept in document order: the first paragraph of each family.
    const ordered = paragraphs.toSorted((a, b) =>
      (kids[a]?.sortKey ?? "").localeCompare(kids[b]?.sortKey ?? ""),
    );
    expect(written.diagnostics).toEqual([
      {
        reason: "font-downloading",
        family: "Inter",
        message: expect.stringContaining("downloaded in the background"),
        nodeIds: [div, ordered[0]],
      },
      {
        reason: "missing-font",
        family: NOWHERE,
        message: expect.stringContaining("fallback font"),
        nodeIds: [ordered[1]],
      },
    ]);
    // A fallback is never downloaded: `Lora` comes after `arial`.
    expect(fonts.fetched).toEqual(["Inter"]);
  });

  test("insert_html: a family installed or cached is no diagnostic", async () => {
    const f = await fixture();
    output(await f.call("add_google_font", { family: "Inter" }));
    const html = `<p style="font-family: INTER">a</p><p style="font-family: 'DejaVu Sans'">b</p>`;
    expect(
      output<Written>(await f.call("insert_html", { parent: f.board, html })).diagnostics,
    ).toEqual([]);
  });

  test("insert_html: a node cloned with its family is checked too", async () => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: `<p style="font-family: Lora">a</p>`,
    });
    const html = `<od-clone node="${nodeIds[0]}"/>`;
    const written = output<Written>(await f.call("insert_html", { parent: f.board, html }));
    expect(written.diagnostics).toEqual([
      expect.objectContaining({ family: "Lora", nodeIds: written.nodeIds }),
    ]);
  });

  test("set_styles: a family set directly or through a token, in any mode", async () => {
    const f = await fixture();
    f.run("addMode", { name: "dark" });
    f.run("setToken", { name: "--font", type: "fontFamily", value: "Arial" });
    f.run("setToken", { name: "--font", type: "fontFamily", value: "Lora", mode: "dark" });
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: "<p>a</p>",
    });
    const set = (value: string) =>
      f.call("set_styles", { nodeIds, declarations: [{ property: "font-family", value }] });
    expect(output<Written>(await set("var(--font)")).diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Lora", nodeIds }),
    ]);
    expect(output<Written>(await set("Arial")).diagnostics).toEqual([]);
    // A rejected value is its own diagnostic, and sets no family.
    const rejected = output<Written>(await set("12px"));
    expect(rejected.diagnostics.map((each) => each.reason)).toEqual(["invalid-value"]);
  });

  test("set_styles and set_text_styles: a family in `style` text, or in the `font` shorthand (#150)", async () => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: "<p>abc</p>",
    });
    const styled = (style: string) => f.call("set_styles", { nodeIds, style });
    expect(output<Written>(await styled("color: red; font-family: Lora")).diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Lora", nodeIds }),
    ]);
    // A family that never downloads: each write that sets it says so again.
    const missing = [expect.objectContaining({ reason: "missing-font", family: "Nope", nodeIds })];
    expect(output<Written>(await styled("font: 12px Nope")).diagnostics).toEqual(missing);
    expect(
      output<Written>(
        await f.call("set_styles", {
          nodeIds,
          declarations: [{ property: "font", value: "italic 12px Nope" }],
        }),
      ).diagnostics,
    ).toEqual(missing);
    // Refused (`!important`), it sets no family and says nothing of the one already there.
    const refused = output<Written>(await styled("font-family: Lora !important"));
    expect(refused.diagnostics.map((each) => each.reason)).toEqual(["important-not-supported"]);
    // Not a family: nothing to check.
    expect(output<Written>(await styled("color: blue")).diagnostics).toEqual([]);

    const part = output<Written>(
      await f.call("set_text_styles", {
        nodeId: nodeIds[0],
        start: 0,
        end: 1,
        style: "font-family: Nope",
      }),
    );
    expect(part.diagnostics).toEqual(missing);
  });

  test.each([
    ["kept after `!important`", "font-family: Nope; font-family: Nope !important"],
    ["kept before `!important`", "font-family: Nope !important; font-family: Nope"],
    ["kept beside a bad flag", "font-family: Nope; font-family: Nope !bogus"],
    ["kept by the shorthand", "font: 12px Nope !important; font: 12px Nope"],
  ])("a family %s, the same one refused, is still checked (#150)", async (_, style) => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: "<p>abc</p>",
    });
    const nodeId = nodeIds[0] as string;
    const page = f.run<{ pageId: string }>("createPage", { name: "Q" }).pageId;
    const styled = output<Written>(await f.call("set_styles", { nodeIds, style }));
    expect(missingNodes(styled.diagnostics)).toEqual([nodeId]);
    const part = output<Written>(
      await f.call("set_text_styles", { nodeId, start: 0, end: 1, style }),
    );
    // `font` is not a style of a part of a text: refused there, so no family to check.
    expect(missingNodes(part.diagnostics)).toEqual(style.startsWith("font:") ? [] : [nodeId]);
    const board = output<{ nodeId: string; diagnostics: Record<string, unknown>[] }>(
      await f.call("create_artboard", { pageId: page, name: "B", width: 10, height: 10, style }),
    );
    expect(missingNodes(board.diagnostics)).toEqual([board.nodeId]);
  });

  test("create_artboard: a family its `style` sets is checked, on the new artboard (#150)", async () => {
    const f = await fixture();
    const page = f.run<{ pageId: string }>("createPage", { name: "Q" }).pageId;
    const create = (style?: string) =>
      f.call("create_artboard", {
        pageId: page,
        name: "B",
        width: 100,
        height: 100,
        ...(style === undefined ? {} : { style }),
      });
    const written = output<{ nodeId: string; diagnostics: Record<string, unknown>[] }>(
      await create("font-family: Nope, sans-serif; padding: 4px"),
    );
    expect(written.diagnostics).toEqual([
      expect.objectContaining({
        reason: "missing-font",
        family: "Nope",
        nodeIds: [written.nodeId],
      }),
    ]);
    expect(output(await create())).toEqual({ nodeId: expect.any(String) });
    expect(output(await create("font-family: Arial"))).toEqual({
      nodeId: expect.any(String),
      diagnostics: [],
    });
  });

  test("set_styles: a family stored as the fallback of an unknown token is checked (#124)", async () => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: "<p>a</p>",
    });
    const written = output<Written>(
      await f.call("set_styles", {
        nodeIds,
        declarations: [{ property: "font-family", value: "var(--nope, Lora)" }],
      }),
    );
    expect(written.diagnostics.map((each) => each.reason)).toEqual([
      "var-fallback-used",
      "font-downloading",
    ]);
  });

  test("insert_html: a family named through a character reference or a CSS escape", async () => {
    const f = await fixture();
    output(await f.call("add_google_font", { family: "Inter" }));
    const insert = async (html: string) =>
      output<Written>(await f.call("insert_html", { parent: f.board, html }));
    const referenced = await insert(`<p style="fo&#110;t-family: ${NOWHERE}">a</p>`);
    expect(referenced.diagnostics).toEqual([
      expect.objectContaining({ family: NOWHERE, nodeIds: referenced.nodeIds }),
    ]);
    const escaped = await insert(
      `<p style="font-family: Int\\65 r">b</p><p style="font-family: N\\6f where">c</p>`,
    );
    expect(escaped.diagnostics).toEqual([
      expect.objectContaining({ family: NOWHERE, nodeIds: [escaped.nodeIds[1]] }),
    ]);
  });

  test("set_styles: a write that sets no family says nothing of the family already there", async () => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: `<p style="font-family: Lora">a</p>`,
    });
    const written = output<Written>(
      await f.call("set_styles", {
        nodeIds,
        declarations: [
          { property: "font-size", value: "20px" },
          { property: "font-weight", value: "700" },
        ],
      }),
    );
    expect(written.diagnostics).toEqual([]);
  });

  test("set_styles: a family rejected sets none, and says nothing of the one already there", async () => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: `<p style="font-family: Lora">a</p>`,
    });
    const written = output<Written>(
      await f.call("set_styles", {
        nodeIds,
        declarations: [{ property: "font-family", value: "12px" }],
      }),
    );
    expect(written.diagnostics.map((each) => each.reason)).toEqual(["invalid-value"]);
  });

  test("set_text with html: a family named in any case is checked", async () => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: `<p>a</p>`,
    });
    const written = output<{ diagnostics: Record<string, unknown>[] }>(
      await f.call("set_text", {
        nodeId: nodeIds[0],
        html: `Some <span style="FONT-FAMILY: Lora">text</span>`,
      }),
    );
    expect(written.diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Lora" }),
    ]);
  });

  test("set_text_styles: a family rejected sets none, and says nothing of the one already there", async () => {
    const f = await fixture();
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: `<p style="font-family: Lora">abc</p>`,
    });
    const written = output<Written>(
      await f.call("set_text_styles", {
        nodeId: nodeIds[0],
        start: 0,
        end: 2,
        declarations: [{ property: "font-family", value: "12px" }],
      }),
    );
    expect(written.diagnostics.map((each) => each.reason)).toEqual(["invalid-value"]);
  });

  test("a write checks the document it wrote to, never one opened just after", async () => {
    const first = memoryFixture();
    const second = memoryFixture();
    const board = (session: typeof first.session, family: string) => {
      const run = (name: string, input: unknown) => {
        const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
        if (!result.ok) throw new Error(result.message);
        return result.output as Record<string, unknown>;
      };
      const { pageId } = run("createPage", { name: "P" });
      const parent = run("createArtboard", { pageId, name: "B", width: 10, height: 10 }).nodeId;
      return run("insertHtml", { parent, html: `<p style="font-family: ${family}">a</p>` })
        .nodeIds as string[];
    };
    // A copy of the file with the same IDs, whose text is in a missing family.
    const nodeIds = board(first.session, "Arial");
    expect(board(second.session, "Lora")).toEqual(nodeIds);
    let shown = first.host;
    let token = "first";
    const host: DocumentHost = {
      current: async () => ({ ok: true, document: token }),
      async execute(name, input, author, options) {
        if (options?.document !== undefined && options.document !== token) {
          return hostFailure("document-changed");
        }
        const result = await shown.execute(name, input, author);
        // The user opens the copy right after the write.
        shown = second.host;
        token = "second";
        return result;
      },
      read: (options) =>
        options?.document !== undefined && options.document !== token
          ? Promise.resolve(hostFailure("document-changed"))
          : shown.read(),
      tree: (nodeId, depth) => shown.tree(nodeId, depth),
      describe: (ids, short) => shown.describe(ids, short),
      holds: (ids) => shown.holds(ids),
      undoAuthor: (author, to) => shown.undoAuthor(author, to),
      undoComment: (author, id) => shown.undoComment(author, id),
      checkpoint: (author, name) => shown.checkpoint(author, name),
      checkpoints: (author) => shown.checkpoints(author),
      selection: () => shown.selection(),
      setWorking: (agent, ids) => shown.setWorking(agent, ids),
      claimComment: (agent, id) => shown.claimComment(agent, id),
      releaseComment: (agent, id) => shown.releaseComment(agent, id),
      claims: () => shown.claims(),
      waitForChanges: (request) => shown.waitForChanges(request),
      applyBlock: (author, base, patches) => shown.applyBlock(author, base, patches),
      agentActive: (author) => shown.agentActive(author),
    };
    const connection = await connect(host, { fonts: createMemoryFontService(INSTALLED, GOOGLE) });
    open.push(connection);
    const written = output<Written>(
      await connection.call("set_styles", {
        nodeIds,
        declarations: [{ property: "font-family", value: "Arial" }],
      }),
    );
    expect(written.diagnostics).toEqual([]);
  });

  test("set_token: a fontFamily token whose family is missing", async () => {
    const f = await fixture();
    const result = output<{ diagnostics?: unknown[] }>(
      await f.call("set_token", { name: "--title", type: "fontFamily", value: "Inter, serif" }),
    );
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Inter", token: "--title" }),
    ]);
    const fine = output<{ diagnostics?: unknown[] }>(
      await f.call("set_token", { name: "--body", type: "fontFamily", value: "Arial" }),
    );
    expect(fine).toEqual({});
  });

  test("without a font service, nothing is checked", async () => {
    const { host, session } = memoryFixture();
    const connection = await connect(host);
    open.push(connection);
    const created = session.execute(
      "createPage",
      { name: "P" },
      { author: { kind: "human" }, time: 0 },
    );
    if (!created.ok) throw new Error(created.message);
    const { pageId } = created.output as { pageId: string };
    const written = output<Written>(
      await connection.call("insert_html", {
        parent: pageId,
        html: `<div style="font-family: Nope; width: 10px; height: 10px"></div>`,
      }),
    );
    expect(written.diagnostics).toEqual([]);
  });
});

/** A document whose nodes name families directly and through a token with two modes. */
function doc(): { doc: Document; ids: string[] } {
  const session = createSession({ document: createDocument(), sessionSuffix: "f" });
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  run("addMode", { name: "dark" });
  run("setToken", { name: "--font", type: "fontFamily", value: "Arial" });
  run("setToken", { name: "--font", type: "fontFamily", value: "Lora", mode: "dark" });
  const { pageId } = run<{ pageId: string }>("createPage", { name: "P" });
  const html =
    `<div style="font-family: var(--font)"><p style="font-family: sans-serif, Inter">a</p>` +
    `<p>b</p></div>`;
  const { nodeIds } = run<{ nodeIds: string[] }>("insertHtml", { parent: pageId, html });
  const ids = Object.keys(session.document.nodes).filter(
    (id) => id === nodeIds[0] || session.document.relations[id]?.parent === nodeIds[0],
  );
  return { doc: session.document, ids };
}

/** An icon with a text of these attributes. */
const icon = (attributes: string) => `<svg viewBox="0 0 9 9"><text ${attributes}>a</text></svg>`;

describe("a family in the markup of an svg (#7)", () => {
  test("insert_html and set_svg download it, or say it is missing; captures, get_document_info and lint read it", async () => {
    const f = await fixture();
    const inserted = output<Written>(
      await f.call("insert_html", { parent: f.board, html: icon(`font-family="Lora, serif"`) }),
    );
    const { nodeIds } = inserted;
    expect(inserted.diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Lora", nodeIds }),
    ]);
    const markup = icon(`style="font-family: 'Nope'"`);
    const [nodeId] = nodeIds;
    expect(output<Written>(await f.call("set_svg", { nodeId, markup })).diagnostics).toEqual([
      expect.objectContaining({ reason: "missing-font", family: "Nope", nodeIds }),
    ]);
    const { document: d } = f.session;
    expect(meantFamilies(d, nodeIds)).toEqual(["Nope"]);
    expect(fontsOf(d, d.nodes[nodeId as string] as Document["nodes"][string])).toEqual(["Nope"]);
    const fonts = createMemoryFontService(INSTALLED, []);
    expect([...(await missingFonts(d, nodeIds, fonts))]).toEqual(["nope"]);
  });

  test("set_svg that names no family says nothing of one, the node's own style included", async () => {
    const fonts = createMemoryFontService(INSTALLED, GOOGLE);
    const f = await fixture(fonts);
    const html = icon("").replace("<svg", `<svg style="font-family: Nope"`);
    const { nodeIds } = f.run<Written>("insertHtml", { parent: f.board, html });
    for (const markup of [icon(`font-weight="700"`), "<svg><title>A &amp; B</title></svg>"]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after the other
      expect(output(await f.call("set_svg", { nodeId: nodeIds[0], markup }))).toEqual({
        diagnostics: [],
      });
    }
    expect(fonts.fetched).toEqual([]);
  });
});

describe("lint's font check", () => {
  test("a family set on a part of a text is asked for too, and kept when missing", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "f" });
    const run = (name: string, input: unknown) => {
      const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
      if (!result.ok) throw new Error(result.message);
      return result.output as Record<string, unknown>;
    };
    const { pageId } = run("createPage", { name: "P" });
    const html = `<p style="font-family: Arial">Some <span style="font-family: Lora">text</span></p>`;
    const [id] = run("insertHtml", { parent: pageId, html }).nodeIds as string[];
    const d = session.document;
    expect(fontsOf(d, d.nodes[id as string] as Document["nodes"][string])).toEqual([
      "Arial",
      "Lora",
    ]);
    const fonts = createMemoryFontService(INSTALLED, []);
    expect([...(await missingFonts(d, [id as string], fonts))]).toEqual(["lora"]);
  });

  test("a token followed by other families means the token's first one, in each mode (#160)", () => {
    const { doc: d, ids } = doc();
    const id = ids[0] as string;
    const node = d.nodes[id] as Document["nodes"][string];
    const styles = { ...node.styles, "font-family": "var(--font),Inter" };
    const written = { ...d, nodes: { ...d.nodes, [id]: { ...node, styles } } } as Document;
    expect(fontOf(written, written.nodes[id] as Document["nodes"][string])).toBe("Arial");
    expect(meantFamilies(written, [id])).toEqual(["Arial", "Lora"]);
    expect(meantFamilies(written, [id], "dark")).toEqual(["Lora"]);
  });

  test("each node's family, its token resolved in the first mode", () => {
    const { doc: d, ids } = doc();
    const families = ids.map((id) => fontOf(d, d.nodes[id] as Document["nodes"][string]));
    expect(families.toSorted()).toEqual(["Arial", "Inter", null]);
  });

  test("asks the service once for the families meant, and keeps those missing", async () => {
    const { doc: d, ids } = doc();
    const asked: string[][] = [];
    const fonts = createMemoryFontService(INSTALLED, GOOGLE);
    const missing = await missingFonts(d, ids, {
      missing: (families) => {
        asked.push([...families]);
        return fonts.missing(families);
      },
    });
    expect(asked.map((each) => each.toSorted())).toEqual([["Arial", "Inter"]]);
    expect([...missing]).toEqual(["inter"]);
  });
});

describe("list_fonts: the Google Fonts catalog", () => {
  test("`query` lists the catalog's families it names, the exact name first, and cuts the list", async () => {
    const many = Array.from({ length: MAX_CATALOG_MATCHES + 5 }, (_, i) => ({
      family: `Sans ${String(i).padStart(2, "0")}`,
      faces: [REGULAR],
    }));
    const google = [...many, { family: "Sans", faces: [REGULAR] }, ...GOOGLE];
    const f = await fixture(createMemoryFontService(INSTALLED, google));
    const listed = output<{ google: { family: string }[]; googleCut?: boolean }>(
      await f.call("list_fonts", { query: "sans" }),
    );
    expect(listed.google.length).toBe(MAX_CATALOG_MATCHES);
    expect(listed.google.slice(0, 2).map(({ family }) => family)).toEqual(["Sans", "Sans 00"]);
    expect(listed.googleCut).toBe(true);
    // Without `query`, the catalog is not listed: it holds thousands of families.
    expect(output(await f.call("list_fonts"))).not.toHaveProperty("google");
  });

  test("matches are ordered: the name itself, those it starts, then the others, each by name", () => {
    const families = ["Noto Serif", "Serif Display", "Serif", "Alegreya Serif", "Serifa"];
    expect(
      sortMatches(
        families.map((family) => ({ family })),
        "serif",
      ).map(({ family }) => family),
    ).toEqual(["Serif", "Serif Display", "Serifa", "Alegreya Serif", "Noto Serif"]);
  });
});

describe("Google families a write names are downloaded in the background", () => {
  test("an installed family with a Google family's name is used as is: nothing is downloaded", async () => {
    const fonts = createMemoryFontService(INSTALLED, [...GOOGLE, { family: "Arial", faces: [] }]);
    const f = await fixture(fonts);
    const html = `<p style="font-family: arial">a</p>`;
    const written = output<Written>(await f.call("insert_html", { parent: f.board, html }));
    expect(written.diagnostics).toEqual([]);
    expect(fonts.fetched).toEqual([]);
  });

  test("set_text_styles: a family set on a part of a text", async () => {
    const fonts = createMemoryFontService(INSTALLED, GOOGLE);
    const f = await fixture(fonts);
    const { nodeIds } = f.run<{ nodeIds: string[] }>("insertHtml", {
      parent: f.board,
      html: `<p>abc</p>`,
    });
    const written = output<Written>(
      await f.call("set_text_styles", {
        nodeId: nodeIds[0],
        start: 0,
        end: 2,
        declarations: [{ property: "font-family", value: "Lora, serif" }],
      }),
    );
    expect(written.diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Lora", nodeIds }),
    ]);
    expect(fonts.fetched).toEqual(["Lora"]);
  });

  test("a family is downloaded once, however many writes name it meanwhile", async () => {
    const download = deferred();
    const fonts = createMemoryFontService(INSTALLED, GOOGLE, { download: () => download.promise });
    const f = await fixture(fonts);
    const html = `<p style="font-family: Inter">a</p>`;
    for (const _ of [1, 2]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after the other
      const written = output<Written>(await f.call("insert_html", { parent: f.board, html }));
      expect(written.diagnostics.map(({ reason }) => reason)).toEqual(["font-downloading"]);
    }
    download.resolve(true);
    await fonts.awaitDownloads(["Inter"]);
    const after = output<Written>(await f.call("insert_html", { parent: f.board, html }));
    expect(after.diagnostics).toEqual([]);
    expect(fonts.fetched).toEqual(["Inter"]);
  });

  test("the families nodes mean: first named families, of parts of text and every mode too", () => {
    const { doc: d, ids } = doc();
    expect(meantFamilies(d, ids).toSorted()).toEqual(["Arial", "Inter", "Lora"]);
  });
});

/** A download the test ends: `resolve(true)` caches the family, `resolve(false)` fails. */
function deferred(): { promise: Promise<boolean>; resolve: (ok: boolean) => void } {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  return { promise, resolve };
}

/** What the fake render window measures of every node. */
const BOX: MeasuredElement = {
  box: { x: 0, y: 0, width: 10, height: 10 },
  scrollWidth: 10,
  scrollHeight: 10,
  clientWidth: 10,
  clientHeight: 10,
  clientLeft: 0,
  clientTop: 0,
  offsetLeft: 0,
  offsetTop: 0,
  offsetWidth: 10,
  offsetHeight: 10,
  styles: {},
};

/**
 * Two artboards, "Board" holding text `text` and "Other" holding text `other`, with a fake render
 * window and fonts on `INSTALLED` and `GOOGLE` whose downloads end as `options` says.
 */
async function captureFixture(options: MemoryFontOptions) {
  const fonts = createMemoryFontService(INSTALLED, GOOGLE, options);
  const { session, host } = memoryFixture();
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  const { pageId } = run<{ pageId: string }>("createPage", { name: "P" });
  const board = run<{ nodeId: string }>("createArtboard", {
    pageId,
    name: "Board",
    width: 390,
    height: 844,
  }).nodeId;
  const otherBoard = run<{ nodeId: string }>("createArtboard", {
    pageId,
    name: "Other",
    width: 390,
    height: 844,
  }).nodeId;
  const [text = ""] = run<{ nodeIds: string[] }>("insertHtml", {
    parent: board,
    html: "<p>a</p>",
  }).nodeIds;
  const [other = ""] = run<{ nodeIds: string[] }>("insertHtml", {
    parent: otherBoard,
    html: "<p>b</p>",
  }).nodeIds;
  const { renderer, requests } = fakeRenderer(undefined, (request) => ({
    ok: true,
    elements: request.nodeIds.map(() => BOX),
  }));
  const { store } = createMemoryAssetStore();
  const connection = await connect(host, { renderer, fonts, assets: store });
  open.push(connection);
  const setFamily = async (nodeId: string, family: string) =>
    output<Written>(
      await connection.call("set_styles", {
        nodeIds: [nodeId],
        declarations: [{ property: "font-family", value: family }],
      }),
    );
  return { fonts, requests, board, otherBoard, text, other, call: connection.call, setFamily };
}

describe("captures wait for the Google families being downloaded", () => {
  test("a screenshot right after a write waits for the download it started, then renders", async () => {
    const download = deferred();
    const f = await captureFixture({ download: () => download.promise });
    expect((await f.setFamily(f.text, "Inter")).diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Inter" }),
    ]);
    let answered = false;
    const shot = f.call("screenshot", { nodeId: f.text }).then((result) => {
      answered = true;
      return result;
    });
    await Bun.sleep(50);
    expect([answered, f.requests.length]).toEqual([false, 0]);
    download.resolve(true);
    expect(output(await shot)).toEqual({ width: 390, height: 844, scale: 1 });
    expect(f.fonts.added).toEqual(["Inter"]);
  });

  test("past the bound, every capture renders, and lists the families still on their way", async () => {
    const f = await captureFixture({ download: () => new Promise(() => {}), waitMs: 10 });
    await f.setFamily(f.text, "Inter");
    const late = [
      {
        reason: "font-downloading",
        family: "Inter",
        message: expect.stringContaining("fallback font"),
      },
    ];
    const diagnostics = async (tool: string, args: Record<string, unknown>) =>
      output<{ diagnostics?: unknown }>(await f.call(tool, args)).diagnostics;
    expect(await diagnostics("screenshot", { nodeId: f.board })).toEqual(late);
    expect(await diagnostics("screenshot", { nodeIds: [f.board, f.other] })).toEqual(late);
    expect(await diagnostics("get_computed_styles", { nodeIds: [f.text] })).toEqual(late);
    expect(await diagnostics("render_modes", { artboardId: f.board })).toEqual(late);
    expect(
      await diagnostics("render_breakpoints", { artboardId: f.board, widths: [390], lint: false }),
    ).toEqual(late);
    // Late, not missing: lint lists no `missing-font` for it.
    const linted = output<{ findings: unknown[]; diagnostics: unknown }>(
      await f.call("lint", { nodeId: f.board, rules: ["missing-font"] }),
    );
    expect(linted.findings).toEqual([]);
    expect(linted.diagnostics).toEqual(late);
  });

  test("a family whose download failed is missing for lint", async () => {
    const f = await captureFixture({ download: async () => false });
    expect((await f.setFamily(f.text, "Inter")).diagnostics).toEqual([
      expect.objectContaining({ reason: "font-downloading", family: "Inter" }),
    ]);
    const linted = output<{ findings: { rule: string; data: unknown }[]; diagnostics?: unknown }>(
      await f.call("lint", { nodeId: f.board, rules: ["missing-font"] }),
    );
    expect(linted.findings.map(({ rule, data }) => [rule, data])).toEqual([
      ["missing-font", { family: "Inter" }],
    ]);
    expect(linted.diagnostics).toBeUndefined();
  });

  test("a capture waits only for the families of the artboard it renders", async () => {
    const f = await captureFixture({ download: () => new Promise(() => {}), waitMs: 60_000 });
    await f.setFamily(f.text, "Inter");
    expect(output(await f.call("screenshot", { nodeId: f.otherBoard }))).toEqual({
      width: 390,
      height: 844,
      scale: 1,
    });
  });
});

describe("captures wait for the families of the mode they render", () => {
  test("a family only another mode's token names is neither waited for nor reported", async () => {
    const f = await captureFixture({ download: () => new Promise(() => {}), waitMs: 10 });
    await f.call("add_mode", { name: "dark" });
    await f.call("set_token", { name: "--f", type: "fontFamily", value: "Arial" });
    // Lora downloads, and never ends, for dark mode only.
    await f.call("set_token", { name: "--f", type: "fontFamily", value: "Lora", mode: "dark" });
    await f.setFamily(f.text, "var(--f)");
    const late = [expect.objectContaining({ reason: "font-downloading", family: "Lora" })];
    const diagnostics = async (tool: string, args: Record<string, unknown>) =>
      output<{ diagnostics?: unknown }>(await f.call(tool, args)).diagnostics;
    const waited = spyOn(f.fonts, "awaitDownloads");
    expect(await diagnostics("screenshot", { nodeId: f.board })).toBeUndefined();
    expect(await diagnostics("get_computed_styles", { nodeIds: [f.text] })).toBeUndefined();
    expect(await diagnostics("lint", { nodeId: f.board, rules: ["missing-font"] })).toBeUndefined();
    expect(
      await diagnostics("render_breakpoints", { artboardId: f.board, widths: [390], lint: false }),
    ).toBeUndefined();
    // Not by the time they took: a busy machine is as slow as a wait.
    expect(waited).toHaveBeenCalled();
    expect(waited.mock.calls.flatMap(([families]) => families)).not.toContain("Lora");
    expect(await diagnostics("screenshot", { nodeId: f.board, mode: "dark" })).toEqual(late);
    expect(
      await diagnostics("lint", { nodeId: f.board, mode: "dark", rules: ["missing-font"] }),
    ).toEqual(late);
    expect(await diagnostics("render_modes", { artboardId: f.board })).toEqual(late);
  });
});
