// The six rendering tools on two engines (#264), in real Electron: `bun run parity`. One document,
// made through the MCP, is served twice: once with the app's render window, the reference, once
// with the headless Chromium of `agentdesign serve`. Both read the same images and fonts, the second
// from the disk as the server does. Each tool is called on both, and the answers must be the same
// within `TOLERANCES`. `bun run parity --only=<fixture>` runs one fixture.

// oxlint-disable no-await-in-loop -- one call after the other: a report in order, one browser each

import { createDocument, createSession, getDescendants } from "@opendesign/core";
import {
  createMemoryCanvas,
  createMemoryHost,
  type Renderer,
  sha256,
  singleDocument,
  startMcpServer,
} from "@opendesign/mcp";
import { type Agent, connectAgent, encodePng, type ToolResult } from "@opendesign/mcp/testing";
import {
  FONT_INDEX_FILE,
  FONT_INDEX_VERSION,
  createExportFiles,
  createFontService,
  createInstalledFonts,
  openFontLibrary,
  openImageLibrary,
  renderResources,
  serveFolder,
} from "@opendesign/server";
import { createChromiumRenderer } from "@opendesign/server/chromium";
import { app, protocol, session } from "electron";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRenderWindow, RENDER_PARTITION, RENDER_SCHEME } from "../../src/render-window.ts";
import { compareImages, differences } from "./compare.ts";
import {
  CACHED_FAMILY,
  type Fixture,
  LARGE_IMAGE,
  PARITY_MODES,
  PARITY_TOKENS,
  parityFixtures,
} from "./fixtures.ts";

/** `dist/`, where this file is bundled as `parity.mjs`. */
const DIST = dirname(fileURLToPath(import.meta.url));
const CORE_FIXTURES = join(DIST, "../packages/core/tests/fixtures");
/** Where the two images of a capture that differs are written, to be looked at. */
const IMAGES = join(DIST, "parity");
/** And the PDFs of both: nothing here reads what a page draws. */
const PDFS = join(DIST, "parity-pdf");
const FONT = join(DIST, "../packages/server/tests/fixtures/fonts/Redacted-Regular.ttf");

/** The app's data folder of the run: the images and the font the fixtures use. */
async function writeLibrary(folder: string): Promise<Record<string, string>> {
  const library = await openImageLibrary(join(folder, "assets"));
  const files = (await readdir(join(CORE_FIXTURES, "images"))).filter((f) => !f.endsWith(".md"));
  const images: Record<string, string> = {};
  await Promise.all(
    files.map(async (file) => {
      const added = await library.add(
        new Uint8Array(await readFile(join(CORE_FIXTURES, "images", file))),
      );
      if (!added.ok) throw new Error(added.message);
      images[file] = added.src;
    }),
  );
  // 12 MB: it comes long after the page has loaded.
  const side = 2000;
  const data = new Uint8Array(side * side * 4).fill(255);
  for (let at = 0; at < data.length; at += 4) data[at + 1] = Math.floor(at / 4 / side / 8);
  const large = await library.add(
    encodePng({ width: side, height: side, data }, { rgb: true, level: 0 }),
  );
  if (!large.ok) throw new Error(large.message);
  images[LARGE_IMAGE] = large.src;
  await library.settled();
  const font = new Uint8Array(await readFile(FONT));
  const hash = sha256(font);
  const fonts = join(folder, "fonts");
  await mkdir(fonts);
  await writeFile(join(fonts, hash), font);
  const faces = [{ weight: 400, style: "normal", hash, type: "font/ttf" }];
  const index = { version: FONT_INDEX_VERSION, families: [{ family: CACHED_FAMILY, faces }] };
  await writeFile(join(fonts, FONT_INDEX_FILE), JSON.stringify(index));
  return images;
}

/** The most nodes one `get_computed_styles` reads. */
const MAX_NODES = 200;

type ExportedPages = { pages: { width: number; height: number }[]; diagnostics: unknown[] };

type Agents = { electron: Agent; headless: Agent };

function output<T>(result: ToolResult): T {
  if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent as T;
}

const imagesOf = (result: ToolResult) =>
  (result.content as { type: string; data?: string }[])
    .filter(({ type }) => type === "image")
    .map(({ data }) => new Uint8Array(Buffer.from(data ?? "", "base64")));

/** Calls `tool` on both engines; the answer of the app and where the other is not the same. */
async function compare(
  { electron, headless }: Agents,
  what: string,
  tool: string,
  args: { scale?: number } & Record<string, unknown>,
): Promise<{ answer: ToolResult; differs: string[] }> {
  const [answer, other] = await Promise.all([electron.call(tool, args), headless.call(tool, args)]);
  // A call refused by both would be the same, and show nothing.
  output(answer);
  const differs = differences(answer.structuredContent, other.structuredContent);
  const [expected, actual] = [imagesOf(answer), imagesOf(other)];
  if (expected.length !== actual.length) {
    differs.push(`${expected.length} images in Electron, ${actual.length} headless`);
  }
  for (const [i, image] of expected.entries()) {
    const tested = actual[i];
    if (tested === undefined) continue;
    const difference = compareImages(image, tested, args.scale ?? 1);
    if (difference === undefined) continue;
    const name = `${what} ${tool} ${i}`.replaceAll(" ", "-");
    await mkdir(IMAGES, { recursive: true });
    await writeFile(join(IMAGES, `${name}-electron.png`), image);
    await writeFile(join(IMAGES, `${name}-headless.png`), tested);
    differs.push(`image ${i}: ${difference} (${join(IMAGES, name)}-*.png)`);
  }
  return { answer, differs: differs.map((line) => `${what}, ${tool}: ${line}`) };
}

async function main(): Promise<boolean> {
  protocol.registerSchemesAsPrivileged([
    { scheme: RENDER_SCHEME, privileges: { standard: true, secure: true } },
  ]);
  app.enableSandbox();
  await app.whenReady();
  await rm(IMAGES, { recursive: true, force: true });
  await rm(PDFS, { recursive: true, force: true });
  const folder = await realpath(await mkdtemp(join(tmpdir(), "opendesign-parity-")));
  try {
    return await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Runs every fixture; whether the engines agree on all of them. */
async function run(folder: string): Promise<boolean> {
  const images = await writeLibrary(folder);
  const library = await openImageLibrary(join(folder, "assets"));
  const fontLibrary = await openFontLibrary(join(folder, "fonts"));
  const installed = createInstalledFonts();
  // None: the fonts of this computer then change no answer.
  installed.set({ ok: true, faces: [] });
  const renderWindow = createRenderWindow({
    session: session.fromPartition(RENDER_PARTITION),
    resources: renderResources(library, join(folder, "fonts")),
  });
  const chromium = createChromiumRenderer({
    resources: renderResources(
      await openImageLibrary(join(folder, "assets")),
      join(folder, "fonts"),
    ),
  });

  await mkdir(PDFS, { recursive: true });
  const pdfs = await serveFolder(PDFS);
  if (!pdfs.ok) throw new Error(pdfs.message);
  const exporting = createExportFiles(pdfs.folder);

  const design = createSession({ document: createDocument(), sessionSuffix: "parity" });
  let time = 0;
  const host = createMemoryHost(design, () => ++time, createMemoryCanvas());
  const serveWith = async (renderer: Renderer): Promise<Agent> => {
    const server = await startMcpServer({
      services: {
        documents: singleDocument(host),
        renderer,
        images: { has: async (hash) => library.get(hash) !== undefined },
        fonts: createFontService(fontLibrary, installed),
        files: exporting,
      },
      port: 0,
    });
    if (!server.ok) throw new Error(server.message);
    return connectAgent(server.url, "parity");
  };
  const [electron, headless] = await Promise.all([serveWith(renderWindow), serveWith(chromium)]);
  const agents = { electron, headless };
  /** Exports the nodes as one PDF from both, kept to be looked at, and gives where they differ. */
  const comparePdf = async (what: string, nodeIds: string[], mode?: string): Promise<string[]> => {
    const exported = async (agent: Agent, engine: string) => {
      const path = join(PDFS, `${what.replaceAll(" ", "-")}-${engine}.pdf`);
      const args = { nodeIds, path, format: "pdf", overwrite: true, ...(mode && { mode }) };
      const { pages, diagnostics } = output<ExportedPages>(await agent.call("export_file", args));
      return { pages, diagnostics };
    };
    const expected = await exported(electron, "electron");
    const actual = await exported(headless, "headless");
    const differs = differences(expected, actual);
    if (expected.pages.length !== nodeIds.length) differs.push(`${expected.pages.length} pages`);
    return differs.map((line) => `${what}, export_file: ${line}`);
  };
  const boards: string[] = [];
  const write = async <T>(tool: string, args: Record<string, unknown>) =>
    output<T>(await electron.call(tool, args));

  const { pageId } = await write<{ pageId: string }>("create_page", { name: "Parity" });
  for (const mode of PARITY_MODES.slice(1)) await write("add_mode", { name: mode });
  for (const [name, values] of Object.entries(PARITY_TOKENS)) {
    for (const [i, value] of values.entries()) {
      const mode = i === 0 ? {} : { mode: PARITY_MODES[i] };
      await write("set_token", { name, type: "color", value, ...mode });
    }
  }

  /** What differs in `fixture`, made on an artboard of its own. */
  const compareFixture = async (fixture: Fixture): Promise<string[]> => {
    const { name, width, height, html, region, diagnostics = [], findings = [] } = fixture;
    const size = { width, height };
    const { nodeId: board } = await write<{ nodeId: string }>("create_artboard", {
      pageId,
      name,
      ...size,
    });
    const inserted = await write<{ diagnostics: { reason: string }[] }>("insert_html", {
      parent: board,
      html,
    });
    const read = await host.read();
    if (!read.ok) throw new Error(read.message);
    const nodeIds = [board, ...getDescendants(read.document, board)].slice(0, MAX_NODES);
    const differs: string[] = [];
    const both = async (tool: string, args: Record<string, unknown>) => {
      const { answer, differs: found } = await compare(agents, name, tool, args);
      differs.push(...found);
      return answer;
    };
    await both("get_computed_styles", { nodeIds });
    await both("get_accessibility_tree", { nodeId: board });
    const lint = output<{ findings: { rule: string }[] }>(await both("lint", { nodeId: board }));
    await both("screenshot", { nodeId: board });
    await both("screenshot", { nodeId: board, scale: 2, background: "transparent" });
    if (region !== undefined) {
      const node = nodeIds.find((id) => read.document.nodes[id]?.name === region.node);
      const { x, y, width: across, height: down } = region;
      const part = { x, y, width: across, height: down };
      await both("screenshot", { nodeId: node, region: part });
    }
    await both("render_breakpoints", { artboardId: board });
    await both("render_modes", { artboardId: board });
    boards.push(board);
    differs.push(...(await comparePdf(name, [board])));
    // What the fixture is there to show is in it: two empty answers are the same too.
    const expect = (what: string, expected: readonly string[], found: readonly string[]) => {
      const same =
        new Set(found).size === expected.length && expected.every((e) => found.includes(e));
      if (!same) differs.push(`${name}: the ${what} are [${[...new Set(found)].join(", ")}]`);
    };
    expect(
      "diagnostics",
      diagnostics,
      inserted.diagnostics.map(({ reason }) => reason),
    );
    const rules = new Set(lint.findings.map(({ rule }) => rule));
    for (const rule of findings) {
      if (!rules.has(rule)) differs.push(`${name}: lint found no \`${rule}\``);
    }
    return differs;
  };

  const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length);
  const fixtures = parityFixtures(images, join(CORE_FIXTURES, "screens")).filter(
    ({ name }) => only === undefined || name === only,
  );
  if (fixtures.length === 0) throw new Error(`No fixture is named ${only}.`);
  let same = 0;
  try {
    for (const fixture of fixtures) {
      const differs = await compareFixture(fixture);
      if (differs.length === 0) same++;
      console.log(`${differs.length === 0 ? "same  " : "DIFFER"} ${fixture.name}`);
      for (const line of differs) console.log(`  ${line}`);
    }
    const together = await comparePdf("every fixture", boards, PARITY_MODES[1]);
    for (const line of together) console.log(`DIFFER ${line}`);
    if (together.length > 0) same = 0;
  } finally {
    await Promise.all([electron.close(), headless.close(), chromium.close()]);
    renderWindow.close();
  }
  console.log(`${same} of ${fixtures.length} fixtures are the same on both engines.`);
  return same === fixtures.length;
}

main().then(
  (same) => app.exit(same ? 0 : 1),
  (error: unknown) => {
    console.error(error);
    app.exit(1);
  },
);
