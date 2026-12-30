// The server with no window, as an agent uses it (#260): the built `dist/serve.mjs` on Node, a real
// MCP client over HTTP, the real headless Chromium. `bun run smoke:serve`; the browser comes from
// `bun run install-browser`.

import { openDocument, readImageHeader, serializeDocument } from "@opendesign/core";
import { decodePng, sha256, VISUAL_CHECKS } from "@opendesign/mcp";
import {
  type Agent,
  buildWalletCard,
  connectAgent,
  type ToolResult,
} from "@opendesign/mcp/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createChromiumRenderer } from "../../src/chromium.ts";
import { FONT_INDEX_FILE, FONT_INDEX_VERSION } from "../../src/font-cache.ts";
import { pdfPages } from "../../src/pdf.ts";
import { visualArguments } from "../installed-build.ts";
import { buildServe, DIST } from "../../../../scripts/build.ts";

type Running = { url: string; folder: string; agent: Agent; stop(): Promise<number> };

let folder: string;
/** The image library: never the app's own on this machine. */
let assets: string;
const running = new Set<Running>();

beforeAll(async () => {
  expect(await buildServe()).toBe(true);
});
beforeEach(async () => {
  folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-serve-")));
  assets = await fs.mkdtemp(join(tmpdir(), "opendesign-assets-"));
});
afterAll(async () => {
  await Promise.all([...running].map((server) => server.stop()));
});

/** Starts the server on `folder` in a process of its own, with no display to show a window on. */
async function start(
  env: Record<string, string> = {},
  options: readonly string[] = [],
): Promise<Running> {
  const { DISPLAY: _x, WAYLAND_DISPLAY: _wayland, ...inherited } = process.env;
  const command = [join(DIST, "serve.mjs"), folder, "--port", "0", "--assets", assets];
  const child = Bun.spawn(["node", ...command, "--fonts", join(assets, "none"), ...options], {
    env: { ...inherited, ...env },
    stdout: "pipe",
    stderr: "inherit",
  });
  let line = "";
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    line += decoder.decode(chunk);
    if (line.includes("\n")) break;
  }
  const url = /^Serving .+ at (http:\/\/127\.0\.0\.1:\d+\/mcp)\n$/.exec(line)?.[1];
  if (url === undefined) throw new Error(`The server did not start: ${line}`);
  const server: Running = {
    url,
    folder,
    agent: await connectAgent(url, "smoke-agent"),
    async stop() {
      running.delete(server);
      await server.agent.close();
      child.kill("SIGTERM");
      return child.exited;
    },
  };
  running.add(server);
  return server;
}

function output(result: ToolResult): Record<string, unknown> {
  if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent ?? {};
}

/** The PNG a tool returned, as pixels. */
function pixels(result: ToolResult) {
  const image = result.content.find(({ type }) => type === "image") as
    | { data?: string }
    | undefined;
  const bytes = new Uint8Array(Buffer.from(image?.data ?? "", "base64"));
  expect(readImageHeader(bytes)).toMatchObject({ ok: true, type: "image/png" });
  const bitmap = decodePng(bytes);
  if (bitmap === undefined) throw new Error("Not a PNG.");
  const { width, height, data } = bitmap;
  const at = (x: number, y: number) => [
    ...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3),
  ];
  return { width, height, at };
}

test("an agent designs, looks at it, commits once, and finds the same document after a restart", async () => {
  let server = await start();
  const call = async (tool: string, args?: Record<string, unknown>) =>
    output(await server.agent.call(tool, args));

  const file = join(folder, "screens/wallet.opendesign");
  expect(await call("create_file", { path: file })).toMatchObject({ path: file });
  const { board, card, send } = await buildWalletCard(call);

  // The screenshot is of what was just written, revision after revision.
  const paint = async (color: string) => {
    await call("set_styles", { nodeIds: [board], style: `background-color: ${color}` });
    const shot = await server.agent.call("screenshot", { nodeId: board });
    expect(output(shot)).toEqual({ width: 390, height: 844, scale: 1 });
    return pixels(shot).at(385, 840);
  };
  expect(await paint("#ff0000")).toEqual([255, 0, 0]);
  expect(await paint("#0000ff")).toEqual([0, 0, 255]);
  // The Send button, in the color of its token.
  const button = await server.agent.call("screenshot", { nodeId: send, scale: 2 });
  const { width, height, at } = pixels(button);
  expect(at(Math.floor(width / 2), Math.floor(height * 0.1))).toEqual([0xf7, 0x93, 0x1a]);

  // One transaction, its commit asked twice: one change.
  const { transactionId } = await call("begin_transaction");
  await call("insert_html", {
    parent: card,
    html: '<div data-name="Fee">Network fee</div>',
    transactionId,
  });
  expect(await fs.readFile(file, "utf8")).not.toContain("Network fee");
  expect(await call("commit_transaction", { transactionId })).toMatchObject({
    alreadyCommitted: false,
  });
  expect(await call("commit_transaction", { transactionId })).toMatchObject({
    alreadyCommitted: true,
  });
  expect((await call("find_nodes", { text: "Network fee" })).total).toBe(1);
  const { html } = await call("export_html", { nodeId: board });

  const saved = await fs.readFile(file, "utf8");
  expect(await server.stop()).toBe(0);
  expect(await fs.readFile(file, "utf8")).toBe(saved);
  const reread = openDocument(saved);
  if (!reread.ok) throw new Error(reread.message);
  expect(serializeDocument(reread.document)).toBe(saved);

  server = await start();
  expect((await call("list_files")).files).toMatchObject([{ path: file, pages: 2 }]);
  await call("open_file", { path: file });
  expect((await call("export_html", { nodeId: board })).html).toBe(html as string);
  // A write and its undo: what this process holds is, to the byte, what the first one saved.
  await call("set_text", { nodeId: send, text: "Pay" });
  expect(await fs.readFile(file, "utf8")).not.toBe(saved);
  await call("undo_my_changes");
  expect(await fs.readFile(file, "utf8")).toBe(saved);
  expect(await server.stop()).toBe(0);
});

test("a link out of the folder is not followed, on Node as in the tests", async () => {
  const outside = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-outside-")));
  await fs.writeFile(join(outside, "theirs.opendesign"), "{}");
  await fs.symlink(outside, join(folder, "link"));
  const { agent, stop } = await start();
  for (const [tool, name] of [
    ["open_file", "theirs"],
    ["create_file", "new"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one call after the other
    const answer = await agent.call(tool, { path: join(folder, `link/${name}.opendesign`) });
    expect(answer.structuredContent).toMatchObject({ error: { reason: "invalid-path" } });
  }
  expect(output(await agent.call("list_files")).files).toEqual([]);
  expect(await fs.readdir(outside)).toEqual(["theirs.opendesign"]);
  expect(await stop()).toBe(0);
});

test("without its browser, each visual check says what to run, and the design goes on", async () => {
  const server = await start({ PLAYWRIGHT_BROWSERS_PATH: join(folder, "none") });
  const { pageId } = output(await server.agent.call("create_file", { name: "card" }));
  const { nodeId } = output(
    await server.agent.call("create_artboard", { pageId, name: "Board", width: 100, height: 50 }),
  );
  for (const check of VISUAL_CHECKS) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    const looked = await server.agent.call(check, visualArguments(check, nodeId as string));
    expect(looked.isError).toBe(true);
    expect(looked.structuredContent).toMatchObject({ error: { reason: "render-failed" } });
    expect(JSON.stringify(looked.structuredContent)).toContain("bun run install-browser");
    expect(JSON.stringify(looked.structuredContent)).toContain("still open, change and save");
  }
  output(await server.agent.call("rename_page", { pageId, name: "Still works" }));
  expect(await server.stop()).toBe(0);
});

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

test("a browser that never answers the check of the start does not hold the end", async () => {
  const env = { PLAYWRIGHT_BROWSERS_PATH: join(folder, "browsers") };
  // Where it is looked for there, which only a refusal says.
  const chromium = JSON.stringify(join(import.meta.dir, "../../src/chromium.ts"));
  const asked = Bun.spawn(
    [
      process.execPath,
      "-e",
      `console.log(await (await import(${chromium})).checkChromium({ inServer: true }))`,
    ],
    { env: { ...process.env, ...env }, stdout: "pipe" },
  );
  const path = /doesn't exist at (.+)/.exec(await new Response(asked.stdout).text())![1]!.trim();
  const started = join(folder, "started");
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, `#!/bin/sh\necho $$ > '${started}'\nexec sleep 300\n`, { mode: 0o755 });
  const server = await start(env);
  let pid = "";
  while (!pid.endsWith("\n")) {
    // oxlint-disable-next-line no-await-in-loop -- until the browser is there
    pid = await fs.readFile(started, "utf8").catch(() => "");
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks
    await Bun.sleep(20);
  }
  // The check itself gives up after a minute.
  expect(await Promise.race([server.stop(), Bun.sleep(30_000).then(() => "still there")])).toBe(0);
  // Killed with it: gone once the system has cleared it, or this test ends at its limit.
  while (isAlive(Number(pid))) {
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks
    await Bun.sleep(20);
  }
}, 120_000);

const FIXTURES = join(import.meta.dir, "../../..");

/** The app's data folder, with one photo and the Redacted font. */
async function writeLibrary(): Promise<{ library: string; photo: string }> {
  const library = join(folder, "data");
  const store = async (kind: string, from: string) => {
    const bytes = await fs.readFile(join(FIXTURES, from));
    const hash = sha256(bytes);
    await fs.mkdir(join(library, kind), { recursive: true });
    await fs.writeFile(join(library, kind, hash), bytes);
    return hash;
  };
  const photo = await store("assets", "core/tests/fixtures/images/photo.png");
  const hash = await store("fonts", "server/tests/fixtures/fonts/Redacted-Regular.ttf");
  const faces = [{ weight: 400, style: "normal", hash, type: "font/ttf" }];
  const index = { version: FONT_INDEX_VERSION, families: [{ family: "Redacted", faces }] };
  await fs.writeFile(join(library, "fonts", FONT_INDEX_FILE), JSON.stringify(index));
  return { library, photo: `asset://${photo}` };
}

const text = (family: string) =>
  `<p style="margin: 0; width: max-content; font: 20px ${family}">Words</p>`;

test("the six tools that render, with the images and the downloaded fonts", async () => {
  const { library, photo } = await writeLibrary();
  const server = await start({}, [
    "--assets",
    join(library, "assets"),
    "--fonts",
    join(library, "fonts"),
  ]);
  const call = async (tool: string, args?: Record<string, unknown>) =>
    output(await server.agent.call(tool, args));
  const { pageId } = await call("create_file", { name: "card" });
  const size = { width: 200, height: 160 };
  const { nodeId: board } = await call("create_artboard", { pageId, name: "Board", ...size });
  await call("add_mode", { name: "dark" });
  await call("set_token", { name: "--ink", type: "color", value: "#cccccc" });
  await call("set_token", { name: "--ink", type: "color", value: "#ffffff", mode: "dark" });
  const inserted = await call("insert_html", {
    parent: board,
    html:
      `<div style="color: var(--ink)">${text("Redacted, monospace")}${text("monospace")}</div>` +
      `<button style="width: 20px; height: 20px">Pay</button>`,
  });
  expect(inserted).toMatchObject({ diagnostics: [] });

  // An image staged in a transaction shows there, and only there until the commit.
  const { transactionId } = await call("begin_transaction");
  const { nodeIds } = (await call("insert_html", {
    parent: board,
    html: `<img src="${photo}" style="position: absolute; left: 100px; top: 60px; width: 100px; height: 100px">`,
    transactionId,
  })) as { nodeIds: string[] };
  const corner = async (args: Record<string, unknown>) => {
    const shot = pixels(
      await server.agent.call("screenshot", { nodeId: board, scale: 2, ...args }),
    );
    // The pixels asked for, not half of them stretched.
    expect([shot.width, shot.height]).toEqual([400, 320]);
    return shot.at(300, 220);
  };
  expect(await corner({})).toEqual([255, 255, 255]);
  const shown = await corner({ transactionId });
  expect(shown).not.toEqual([255, 255, 255]);
  await call("commit_transaction", { transactionId });
  expect(await corner({})).toEqual(shown);

  const texts = (await call("find_nodes", { text: "Words" })) as { matches: { id: string }[] };
  const styles = (await call("get_computed_styles", {
    nodeIds: [...texts.matches.map(({ id }) => id), nodeIds[0]],
  })) as { nodes: { box: { width: number } }[] };
  const [redacted, monospace, image] = styles.nodes.map(({ box }) => box.width);
  expect(redacted).not.toBe(monospace);
  expect(image).toBe(100);
  expect(JSON.stringify(await call("get_accessibility_tree", { nodeId: board }))).toContain(
    '"role":"button","name":"Pay"',
  );
  const { findings, notChecked } = (await call("lint", { nodeId: board })) as {
    findings: { rule: string }[];
    notChecked: string[];
  };
  // The server cannot tell which fonts are installed: it says so.
  expect(notChecked).toEqual(["missing-font"]);
  const rules = findings.map(({ rule }) => rule);
  expect(rules).toContain("contrast");
  expect(rules).toContain("tap-target");
  expect(rules).not.toContain("missing-image");
  for (const [tool, count] of [
    ["render_modes", 2],
    ["render_breakpoints", 3],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one call after the other
    const answer = await server.agent.call(tool, { artboardId: board });
    output(answer);
    expect(answer.content.filter(({ type }) => type === "image")).toHaveLength(count);
  }
  expect(await server.stop()).toBe(0);
});

test("lint measures the border of one side with each mode's token (#119)", async () => {
  const server = await start();
  const call = async (tool: string, args?: Record<string, unknown>) =>
    output(await server.agent.call(tool, args));
  const { pageId } = await call("create_file", { name: "sides" });
  await call("add_mode", { name: "dark" });
  await call("set_token", { name: "--w", type: "dimension", value: "4px" });
  await call("set_token", { name: "--w", type: "dimension", value: "40px", mode: "dark" });
  await call("set_token", { name: "--line", type: "color", value: "#d0d5dd" });
  const inserted = (await call("insert_html", {
    parent: pageId,
    html:
      `<div style="display: flex; width: 200px; height: 40px">` +
      `<div style="flex: none; width: 180px; border-left: var(--w) solid var(--line)"></div></div>`,
  })) as { nodeIds: string[]; diagnostics: unknown[] };
  expect(inserted.diagnostics).toEqual([]);
  const rules = async (mode: string) => {
    const { findings } = await call("lint", { nodeId: inserted.nodeIds[0], mode });
    return (findings as { rule: string }[]).map(({ rule }) => rule);
  };
  expect(await rules("default")).toEqual([]);
  expect(await rules("dark")).toEqual(["outside-artboard"]);
  expect(await server.stop()).toBe(0);
});

test("artboards whose width only a render tells do not overlap, however they come", async () => {
  const server = await start();
  const call = async (tool: string, args?: Record<string, unknown>) =>
    output(await server.agent.call(tool, args));
  const { pageId } = await call("create_file", { name: "widths" });
  const insert = async (html: string, parent = pageId) =>
    (await call("insert_html", { parent, html })) as { nodeIds: string[]; diagnostics: unknown[] };
  const wide = `<div><div style="width: 800px; height: 100px; background-color: red"></div></div>`;
  const [original = ""] = (await insert(wide)).nodeIds;
  await call("create_variants", { artboardId: original, count: 2 });
  const line = `<p style="margin: 0; font: 20px monospace">${"One long line of text. ".repeat(40)}</p>`;
  const several = await insert(
    `${line}<div style="width: fit-content">${line}</div>` +
      `<div style="width: 100%; padding: 0 30px">${line}</div>`,
  );
  expect(several.diagnostics).toEqual([]);
  await call("duplicate_nodes", { nodeIds: several.nodeIds });
  const [frame = ""] = (await insert(`<div style="width: 300px">${wide}${wide}</div>`)).nodeIds;
  const { nodes } = (await call("get_node", { nodeIds: [frame] })) as {
    nodes: { children: string[] }[];
  };
  await call("move_nodes", { nodeIds: nodes[0]?.children, parent: pageId });
  // One its margin moves, and one wider than its `width`.
  await insert(wide.replace("<div>", `<div style="margin-left: 200px">`));
  await insert(wide.replace("<div>", `<div style="width: 200px; min-width: max-content">`));
  // At once, as an agent sends them.
  const together = await Promise.all(Array.from({ length: 8 }, () => insert(wide)));
  expect(together.flatMap(({ diagnostics }) => diagnostics)).toEqual([]);

  const saved = JSON.parse(await fs.readFile(join(folder, "widths.opendesign"), "utf8")) as {
    relations: Record<string, { position?: { x: number; y: number } }>;
  };
  const placed = Object.entries(saved.relations).flatMap(([id, { position }]) =>
    position === undefined ? [] : [{ id, ...position }],
  );
  const measured = (await call("get_computed_styles", {
    nodeIds: placed.map(({ id }) => id),
    properties: ["margin-left"],
  })) as { nodes: { box: { width: number }; styles: Record<string, string> }[] };
  const boxes = placed
    .map(({ x }, i) => {
      const { box, styles } = measured.nodes[i]!;
      return { x, right: x + Number.parseFloat(styles["margin-left"] ?? "") + box.width };
    })
    .toSorted((a, b) => a.x - b.x);
  expect(boxes).toHaveLength(22);
  const gaps = boxes.slice(1).map(({ x }, i) => x - (boxes[i]?.right ?? Number.NaN));
  // The gap of 80 px, and less than one more for a width that is no whole number.
  expect(gaps.filter((gap) => !(gap >= 80 && gap < 81))).toEqual([]);
  expect(await server.stop()).toBe(0);
});

test("the size styles tell of an artboard is the one Chrome gives it, and the rest is measured", async () => {
  const server = await start();
  const call = async (tool: string, args?: Record<string, unknown>) =>
    output(await server.agent.call(tool, args));
  const { pageId } = await call("create_file", { name: "sizes" });
  await call("set_token", { name: "--w", type: "dimension", value: "30rem" });
  const told = [
    "width: 390px; height: 844px",
    "width: var(--w); height: 10em; font-size: 20px",
    "width: 100.3px; height: 50px; padding: 7px 11px",
    "width: 100px; height: 50px; padding: 7px 60px; box-sizing: border-box",
    "width: 100px; height: 50px; border: 3px solid red",
    "width: 100px; height: 50px; border-left-width: 9px",
    "width: 100px; height: 50px; border-left-style: solid",
    "width: 100px; height: 50px; max-width: 80px; min-height: 70px; padding: 5px",
    "width: 100px; height: 50px; display: inline-flex; aspect-ratio: 1",
    "width: 100px; height: 50px; display: grid; position: absolute; margin: 10px",
  ];
  const tags = ["div", "p", "section", "article", "header", "footer", "main", "nav", "aside"];
  const { diagnostics } = await call("insert_html", {
    parent: pageId,
    html:
      told.map((style) => `<div style="${style}">Some words</div>`).join("") +
      tags.map((tag) => `<${tag} style="width: 90px; height: 40px"><b>x</b></${tag}>`).join(""),
  });
  expect(diagnostics).toEqual([]);
  type Board = { id: string; width: number | null; height: number | null; measured?: string[] };
  const boardsOf = async (args: Record<string, unknown>) =>
    ((await call("get_tree", args)) as { node: { children: Board[] } }).node.children.map(
      ({ id, width, height }) => ({ id, width, height }),
    );
  const read = await boardsOf({ nodeId: pageId });
  expect(read).toHaveLength(told.length + tags.length);
  expect(read.filter(({ width, height }) => width === null || height === null)).toEqual([]);
  expect(read).toEqual(await boardsOf({ nodeId: pageId, measure: true }));

  // A ratio lets the content widen one placed absolutely, whatever its `width`: only a render tells.
  const ratio = (await call("create_page", { name: "Ratio" }))["pageId"];
  await call("insert_html", {
    parent: ratio,
    html: ["absolute", "relative"]
      .map(
        (position) =>
          `<div style="position: ${position}; aspect-ratio: 1; width: 90px; height: 90px">` +
          `<div style="width: 200px; height: 9px"></div></div>`,
      )
      .join(""),
  });
  const shown = await boardsOf({ nodeId: ratio, measure: true });
  expect(shown.map(({ width }) => width)).toEqual([200, 90]);
  for (const [i, { width, height }] of (await boardsOf({ nodeId: ratio })).entries()) {
    expect([shown[i]?.width, null]).toContain(width);
    expect([shown[i]?.height, null]).toContain(height);
  }

  // Left to its content: get_document_info renders it, as get_tree does when asked.
  const other = (await call("create_page", { name: "Content" }))["pageId"];
  await call("insert_html", {
    parent: other,
    html: `<div style="width: 200px"><div style="margin: 30px; height: 60px; border: 1px solid red"></div></div>`,
  });
  const { document } = (await call("get_document_info")) as {
    document: { pages: { artboards: Board[] }[] };
  };
  expect(document.pages.at(-1)?.artboards).toMatchObject([
    // The margins of the child are its artboard's: none adds to its height.
    { width: 200, height: 62, measured: ["height"] },
  ]);
  const { node } = (await call("get_tree", { nodeId: other, depth: 2, measure: true })) as {
    node: { children: { height: number; children: { box: unknown }[] }[] };
  };
  expect(node.children[0]?.height).toBe(62);
  expect(node.children[0]?.children[0]?.box).toEqual({ x: 30, y: 0, width: 140, height: 62 });
  expect(await server.stop()).toBe(0);
});

test("an image the library does not hold is missing, and lint says so", async () => {
  const server = await start();
  const call = async (tool: string, args?: Record<string, unknown>) =>
    output(await server.agent.call(tool, args));
  const { pageId } = await call("create_file", { name: "card" });
  const size = { width: 100, height: 100 };
  const { nodeId } = await call("create_artboard", { pageId, name: "Board", ...size });
  const html = `<img src="asset://${"0d".repeat(32)}" style="width: 90px; height: 90px">`;
  await call("insert_html", { parent: nodeId, html });
  expect((await call("lint", { nodeId })).findings).toMatchObject([{ rule: "missing-image" }]);
  expect(await call("screenshot", { nodeId })).toEqual({ ...size, scale: 1 });
  expect(await server.stop()).toBe(0);
});

/** A render page whose node, 20 by 10, starts left of the page and holds `inside`. */
const page = (inside: string) =>
  `<!doctype html><link rel="stylesheet" href="/fonts.css"><body style="margin: 0">` +
  `<div data-od-id="box" style="width: 20px; height: 10px; margin-left: -5px; ` +
  `background-color: #00ff00">${inside}</div></body>`;

test("the render page reaches no network and runs no script", async () => {
  let asked = 0;
  const network = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      asked++;
      return new Response("");
    },
  });
  const renderer = createChromiumRenderer();
  const capture = (inside: string) =>
    renderer.capture({
      html: page(inside),
      assets: [],
      nodeId: "box",
      scale: 1,
      background: "white",
    });
  try {
    const origin = `http://127.0.0.1:${network.port}`;
    const shot = await capture(
      `<img src="${origin}/a.png"><iframe src="${origin}/b"></iframe>` +
        `<link rel="stylesheet" href="${origin}/c.css">` +
        `<script>document.querySelector("div").style.width = "99px"</script>`,
    );
    // Whole, although it starts left of the page.
    expect(shot).toMatchObject({ ok: true, width: 20, height: 10 });
    expect(asked).toBe(0);
    expect(
      await renderer.capture({
        html: page(""),
        assets: [],
        nodeId: "none",
        scale: 1,
        background: "white",
      }),
    ).toMatchObject({ ok: false, reason: "unknown-node" });
    // Captures asked together wait their turn.
    const together = await Promise.all([capture("a"), capture("b"), capture("c")]);
    expect(together.map(({ ok }) => ok)).toEqual([true, true, true]);
  } finally {
    await renderer.close();
    await network.stop(true);
  }
  expect(await capture("")).toMatchObject({ ok: false, reason: "render-failed" });
});

test("a browser that hangs ends the capture in time, and the next one starts another", async () => {
  const starts = join(folder, "starts");
  const hanging = join(folder, "browser.sh");
  await fs.writeFile(hanging, `#!/bin/sh\necho start >> "${starts}"\nexec sleep 5\n`, {
    mode: 0o755,
  });
  const renderer = createChromiumRenderer({ executablePath: hanging, timeoutMs: 1000 });
  const capture = () =>
    renderer.capture({ html: page(""), assets: [], nodeId: "box", scale: 1, background: "white" });
  expect(await capture()).toMatchObject({ ok: false, reason: "timeout" });
  expect(await capture()).toMatchObject({ ok: false, reason: "timeout" });
  expect(await fs.readFile(starts, "utf8")).toBe("start\nstart\n");
  await renderer.close();
});

test("export_file: images of the size and scale asked, a PDF of three pages of theirs, no file in place of another", async () => {
  const server = await start();
  const call = async (tool: string, args?: Record<string, unknown>) =>
    output(await server.agent.call(tool, args));
  const { pageId } = await call("create_file", { name: "card" });
  const sizes = [
    { width: 390, height: 844 },
    { width: 101, height: 57 },
    { width: 1440, height: 2000 },
  ];
  const boards: string[] = [];
  for (const [i, size] of sizes.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, in order
    const { nodeId } = await call("create_artboard", { pageId, name: `B${i}`, ...size });
    boards.push(nodeId as string);
  }
  const { nodeIds } = (await call("insert_html", {
    parent: boards[0],
    html:
      '<div style="width: 81px; height: 33px; border-radius: 16px; background-color: #ff0000"></div>' +
      '<div style="width: 50px; height: 50px">Hidden</div>',
  })) as { nodeIds: string[] };
  const [pill, hidden] = nodeIds as [string, string];
  await call("set_node_props", { nodeIds: [hidden], hidden: true });

  // The node's size times the scale, in each format, read from the file itself.
  for (const [format, extension] of [
    ["png", "png"],
    ["jpeg", "jpg"],
    ["webp", "webp"],
  ] as const) {
    for (const scale of [0.5, 1, 3]) {
      const path = join(folder, "out", `pill-${scale}.${extension}`);
      // oxlint-disable-next-line no-await-in-loop -- one render after the other
      const done = await call("export_file", { nodeIds: [pill], path, format, scale });
      // oxlint-disable-next-line no-await-in-loop -- the same
      const header = readImageHeader(new Uint8Array(await fs.readFile(path)));
      expect(header).toMatchObject({ ok: true, type: `image/${format}` });
      const { width, height } = header as unknown as { width: number; height: number };
      expect(Math.abs(width - 81 * scale)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(height - 33 * scale)).toBeLessThanOrEqual(0.5);
      expect(done).toMatchObject({ path, width, height });
    }
  }
  const bitmap = decodePng(new Uint8Array(await fs.readFile(join(folder, "out", "pill-1.png"))));
  // The corner a radius leaves: nothing is painted there.
  expect([bitmap?.data[3], bitmap?.data[(16 * 81 + 40) * 4 + 3]]).toEqual([0, 255]);

  const pdf = join(folder, "all.pdf");
  const done = await call("export_file", { nodeIds: boards, path: pdf, format: "pdf" });
  expect(done).toMatchObject({ pages: sizes });
  const printed = await fs.readFile(pdf);
  expect(pdfPages(printed)).toEqual(sizes);

  const refused = async (args: Record<string, unknown>) => {
    const answer = await server.agent.call("export_file", { nodeIds: boards, ...args });
    expect(answer.isError).toBe(true);
    return (answer.structuredContent as { error: object }).error;
  };
  expect(await refused({ path: pdf, format: "pdf" })).toMatchObject({ reason: "already-exists" });
  expect(await fs.readFile(pdf)).toEqual(printed);
  const again = { nodeIds: [boards[1]], path: pdf, format: "pdf", overwrite: true };
  await call("export_file", again);
  expect(pdfPages(await fs.readFile(pdf))).toEqual([sizes[1]!]);
  // Nothing is shown of a hidden node, and no file is made.
  for (const format of ["png", "pdf"]) {
    const path = join(folder, `hidden.${format}`);
    // oxlint-disable-next-line no-await-in-loop -- one render after the other
    expect(await refused({ nodeIds: [hidden], path, format })).toMatchObject({
      kind: "render",
      reason: "nothing-to-capture",
    });
  }
  await fs.writeFile(join(folder, "file"), "");
  const nowhere = { path: join(folder, "file", "a.pdf"), format: "pdf" };
  expect(await refused(nowhere)).toMatchObject({ kind: "file", reason: "write-failed" });
  expect((await fs.readdir(folder)).filter((name) => !name.startsWith("."))).toEqual(
    expect.arrayContaining(["all.pdf", "card.opendesign", "file", "out"]),
  );
  expect((await fs.readdir(folder)).filter((name) => /hidden|\.tmp$/.test(name))).toEqual([]);
  expect(await server.stop()).toBe(0);
});
