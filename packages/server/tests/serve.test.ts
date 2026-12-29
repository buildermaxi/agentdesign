import {
  type Agent,
  connectAgent,
  PROFILES,
  servedTools,
  type ToolResult,
} from "@opendesign/mcp/testing";
import { type CaptureRequest, type CaptureResult, serverInstructions } from "@opendesign/mcp";
import {
  createDocument,
  createSession,
  getPages,
  openDocument,
  SCHEMA_VERSION,
} from "@opendesign/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAssetUsage } from "../src/asset-usage.ts";
import type { ChromiumRenderer } from "../src/chromium.ts";
import { createChromiumRenderer } from "../src/chromium.ts";
import { serveFolder } from "../src/folder.ts";
import { newDocument } from "../src/new-document.ts";
import { type RunningService, serve } from "../src/serve.ts";
import { createWorkspace } from "../src/workspace.ts";

/** `designs` is served; `outside` is next to it. */
let base: string;
let designs: string;
let outside: string;
let service: RunningService;
let agent: Agent;
let captured: (request: CaptureRequest) => Promise<CaptureResult>;

const renderer: ChromiumRenderer = {
  capture: (request) => captured(request),
  measure: async () => ({ ok: true, elements: [] }),
  accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
  print: async () => ({ ok: true, bytes: new Uint8Array(), pages: [] }),
  close: async () => undefined,
};

async function startOn(folder: string, using = renderer): Promise<RunningService> {
  const started = await serve({ folder, port: 0, renderer: using, assets: join(base, "assets") });
  if (!started.ok) throw new Error(started.message);
  return started;
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-server-")));
  designs = join(base, "designs");
  outside = join(base, "outside");
  await fs.mkdir(designs);
  await fs.mkdir(outside);
  service = await startOn(designs);
  agent = await connectAgent(service.url, "tester");
});
afterEach(async () => {
  await agent.close();
  await service.close();
  await fs.rm(base, { recursive: true, force: true });
});

function output(result: ToolResult): Record<string, unknown> {
  if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent ?? {};
}
const call = async (tool: string, args?: Record<string, unknown>) =>
  output(await agent.call(tool, args));
async function refused(tool: string, args?: Record<string, unknown>) {
  const result = await agent.call(tool, args);
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: { reason: string; message: string } }).error;
}
const read = (path: string) => fs.readFile(path, "utf8");
const pagesIn = (text: string) => {
  const opened = openDocument(text);
  if (!opened.ok) throw new Error(opened.message);
  return getPages(opened.document).map((id) => opened.document.pages[id]?.name);
};

/** A design a human commented in the app: no tool of an agent makes a comment. */
function commentedDocument() {
  const document = createDocument();
  const session = createSession({ document, sessionSuffix: "human" });
  const meta = { author: { kind: "human" }, time: 0 } as const;
  const page = session.execute("createPage", { name: "Page 1" }, meta);
  if (!page.ok) throw new Error(page.message);
  const { pageId } = page.output;
  const board = session.execute("createArtboard", { pageId, name: "B", width: 9, height: 9 }, meta);
  if (!board.ok) throw new Error(board.message);
  const { nodeId } = board.output;
  const comment = session.execute("addComment", { nodeId, text: "Bigger." }, meta);
  if (!comment.ok) throw new Error(comment.message);
  return { commentId: comment.output.commentId, text: session.serialize() };
}

test("an agent is told and served what the folder's profile says", async () => {
  const { connection } = PROFILES.folder;
  const { tools } = await agent.client.listTools();
  expect(tools.map(({ name }) => name)).toEqual(servedTools(connection));
  expect(agent.client.getInstructions()).toBe(serverInstructions(connection));
  expect((await call("get_guide", { topic: "access" })).guide).toContain(designs);
});

test("an outside image is refused without a step this server does not have", async () => {
  const { pageId } = await call("create_file", { name: "card" });
  const size = { width: 90, height: 90 };
  const { nodeId } = await call("create_artboard", { pageId, name: "B", ...size });
  for (const html of [
    '<img src="https://example.com/a.png">',
    '<p style="background-image: url(https://example.com/a.png)">Sale</p>',
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one write after the other
    const { diagnostics } = (await call("insert_html", { parent: nodeId, html })) as {
      diagnostics: { message: string }[];
    };
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain("only an image of the library");
    expect(diagnostics[0]?.message).not.toMatch(/outside image|first|add_image/);
  }
});

describe("the folder served", () => {
  test("a path outside it is neither read, created nor listed, whatever leads there", async () => {
    const theirs = join(outside, "theirs.opendesign");
    await fs.writeFile(theirs, newDocument().text);
    await fs.symlink(theirs, join(designs, "file-link.opendesign"));
    await fs.symlink(outside, join(designs, "folder-link"));
    await fs.symlink(join(outside, "none"), join(designs, "broken-folder"));
    await fs.symlink(join(outside, "none.opendesign"), join(designs, "broken-file.opendesign"));
    // A sibling whose name starts as the folder's is not inside it.
    await fs.mkdir(`${designs}-more`);

    const outsideFiles = [
      theirs,
      `${designs}/../outside/theirs.opendesign`,
      join(designs, "file-link.opendesign"),
      join(designs, "folder-link/theirs.opendesign"),
    ];
    const newOutside = [
      join(outside, "new.opendesign"),
      `${designs}-more/new.opendesign`,
      `${designs}/../outside/new.opendesign`,
      join(designs, "folder-link/new.opendesign"),
      join(designs, "folder-link/deep/er/new.opendesign"),
    ];
    const refusals = await Promise.all([
      ...outsideFiles.map((path) => refused("open_file", { path })),
      ...newOutside.map((path) => refused("create_file", { path })),
    ]);
    expect(refusals.map(({ reason }) => reason)).toEqual(refusals.map(() => "invalid-path"));
    // Links that lead nowhere yet: nothing is created at their other end.
    const broken = await Promise.all(
      ["broken-file.opendesign", "broken-folder/new.opendesign"].map((path) =>
        refused("create_file", { path: join(designs, path) }),
      ),
    );
    expect(broken.map(({ reason }) => reason)).toEqual(["already-exists", "write-failed"]);
    expect(await fs.readdir(outside)).toEqual(["theirs.opendesign"]);
    expect(await fs.readdir(`${designs}-more`)).toEqual([]);
    expect((await call("list_files")).files).toEqual([]);
  });

  test("a link put in place of an open file, or of its folder, is not followed by a save", async () => {
    const path = join(designs, "sub/card.opendesign");
    await call("create_file", { path });
    const theirs = join(outside, "card.opendesign");
    // The same text: only where it is tells it apart.
    await fs.copyFile(path, theirs);
    const before = await read(theirs);

    await fs.rm(path);
    await fs.symlink(theirs, path);
    expect(await refused("create_page", { name: "Lost" })).toMatchObject({ reason: "save-failed" });
    await fs.rm(join(designs, "sub"), { recursive: true });
    await fs.symlink(outside, join(designs, "sub"));
    expect(await refused("create_page", { name: "Lost" })).toMatchObject({ reason: "save-failed" });
    expect(await read(theirs)).toBe(before);
    // Nothing else either: no draft, no lock.
    expect(await fs.readdir(outside)).toEqual(["card.opendesign"]);
  });

  test("a folder replaced by a link is not listed at the link's other end", async () => {
    await call("create_file", { name: "mine" });
    await fs.writeFile(join(outside, "theirs.opendesign"), newDocument().text);
    await fs.writeFile(join(outside, "mine.opendesign"), newDocument().text);
    await fs.rename(designs, join(base, "moved"));
    await fs.symlink(outside, designs);
    // The one open is still known, with nothing of the file that is there now.
    expect((await call("list_files")).files).toEqual([
      {
        path: join(designs, "mine.opendesign"),
        name: "mine",
        modified: null,
        pages: null,
        missing: false,
      },
    ]);
  });

  test("a link inside it leads to the file itself, open once", async () => {
    const path = join(designs, "card.opendesign");
    await call("create_file", { path });
    await fs.symlink(path, join(designs, "alias.opendesign"));
    expect(await call("open_file", { path: join(designs, "alias.opendesign") })).toEqual({ path });
    expect((await call("get_document_info")).tabs).toHaveLength(1);
  });

  test("it must exist and be a folder", async () => {
    await fs.writeFile(join(designs, "a-file"), "");
    const results = await Promise.all(
      [join(base, "none"), join(designs, "a-file")].map((folder) =>
        serve({ folder, port: 0, renderer, assets: join(base, "assets") }),
      ),
    );
    expect(results.map(({ ok }) => ok)).toEqual([false, false]);
  });
});

test("--assets takes an image library or an empty folder, and leaves any other as it is", async () => {
  const given = async (name: string, files: Record<string, string>) => {
    const assets = join(base, name);
    await fs.mkdir(assets, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      // oxlint-disable-next-line no-await-in-loop -- one small file after the other
      await fs.writeFile(join(assets, file), text);
      // oxlint-disable-next-line no-await-in-loop -- one small file after the other
      await fs.utimes(join(assets, file), 0, 0);
    }
    const started = await serve({ folder: designs, port: 0, renderer, assets });
    if (started.ok) await started.close();
    const left = await Promise.all(
      Object.keys(files).map((file) => read(join(assets, file)).catch(() => null)),
    );
    expect(left).toEqual(Object.values(files));
    return started.ok ? null : started.message;
  };
  const site = await given("site", { "index.json": '{"pages":[]}', "logo.svg": "<svg/>" });
  expect(site).toContain("is not an image library");
  expect(await given("photos", { "one.jpg": "a photo" })).toContain("is not an image library");
  const hash = "a".repeat(64);
  expect(await given("both", { "index.json": '{"pages":[]}', [hash]: "" })).toContain("is not an");
  const logos = { "index.json": '{"version":1,"images":{"logo":"logo.svg"}}', "logo.svg": "" };
  expect(await given("logos", logos)).toContain("is not an");
  const counts = { "usage.json": '{"visits":3}', [hash]: "" };
  expect(await given("counts", counts)).toContain("is not an");
  // Another program's temporary file is not agentdesign's to remove.
  expect(await given("empty", { ".unrelated.tmp": "theirs" })).toBeNull();
  const again = await serve({ folder: designs, port: 0, renderer, assets: join(base, "empty") });
  expect(again.ok).toBe(true);
  if (again.ok) await again.close();
  // A library with no image that lost its index is known by its record.
  await fs.rm(join(base, "empty/index.json"));
  expect(await given("empty", {})).toBeNull();
});

describe("saving", () => {
  test("a write is on disk when it is answered, and an open file is one document", async () => {
    const path = join(designs, "card.opendesign");
    await fs.writeFile(path, newDocument().text);
    await Promise.all([1, 2, 3].map(() => call("open_file", { path })));
    await Promise.all(["A", "B", "C"].map((name) => call("create_page", { name })));
    expect(pagesIn(await read(path)).toSorted()).toEqual(["A", "B", "C", "Page 1"]);
    expect((await call("get_document_info")).document).toMatchObject({ lastSave: { ok: true } });
  });

  test("a write that cannot be saved says so and is taken back, alone", async () => {
    const path = join(designs, "sub/card.opendesign");
    await call("create_file", { path });
    await call("create_page", { name: "Kept" });
    const { cursor } = await call("wait_for_changes", { timeoutMs: 0, authors: "all" });
    await fs.rm(join(designs, "sub"), { recursive: true });

    const error = await refused("create_page", { name: "Lost" });
    expect(error).toMatchObject({ reason: "save-failed" });
    expect(error.message).toContain(path);
    const { pages } = (await call("get_document_info")).document as { pages: { name: string }[] };
    expect(pages.map(({ name }) => name)).toEqual(["Page 1", "Kept"]);
    const other = await connectAgent(service.url, "other");
    const since = { since: cursor, timeoutMs: 0, authors: "all" };
    expect(output(await other.call("wait_for_changes", since)).changes).toEqual([]);
    await other.close();

    // The disk is back: the next write saves everything.
    await fs.mkdir(join(designs, "sub"));
    await call("create_page", { name: "After" });
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Kept", "After"]);
    expect(await call("undo_my_changes")).toMatchObject({ entries: 2 });
    expect(pagesIn(await read(path))).toEqual(["Page 1"]);
  });

  test("a comment whose resolution cannot be saved stays with the agent that took it", async () => {
    const path = join(designs, "sub/card.opendesign");
    const { commentId, text } = commentedDocument();
    await fs.mkdir(join(designs, "sub"));
    await fs.writeFile(path, text);
    await call("open_file", { path });
    await call("claim_comment", { commentId });
    const comments = async () => (await call("get_comments", { file: path })).comments;
    const before = await comments();
    expect(before).toMatchObject([{ claimedBy: "tester" }]);
    await fs.rm(join(designs, "sub"), { recursive: true });
    expect(await refused("resolve_comment", { commentId })).toMatchObject({
      reason: "save-failed",
    });
    expect(await comments()).toEqual(before);
  });

  test("a commit that cannot be saved stays to be made, then is made once", async () => {
    const path = join(designs, "sub/card.opendesign");
    await call("create_file", { path });
    const { transactionId } = await call("begin_transaction");
    await call("create_page", { name: "Staged", transactionId });
    await fs.rm(join(designs, "sub"), { recursive: true });
    expect(await refused("commit_transaction", { transactionId })).toMatchObject({
      reason: "save-failed",
    });
    await fs.mkdir(join(designs, "sub"));
    expect(await call("commit_transaction", { transactionId })).toMatchObject({
      alreadyCommitted: false,
    });
    expect(await call("commit_transaction", { transactionId })).toMatchObject({
      alreadyCommitted: true,
    });
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Staged"]);
  });

  test("a file another program changed is not written over: opened again, it is theirs", async () => {
    const path = join(designs, "card.opendesign");
    await call("create_file", { path });
    const theirs = newDocument().text.replace("Page 1", "Theirs");
    await fs.writeFile(path, theirs);
    const { transactionId } = await call("begin_transaction");
    await call("create_page", { name: "Mine", transactionId });
    const error = await refused("commit_transaction", { transactionId });
    expect(error.reason).toBe("save-failed");
    expect(error.message).toContain("open_file");
    expect(await read(path)).toBe(theirs);

    await call("open_file", { path });
    // Begun on the document that is gone.
    expect(await refused("commit_transaction", { transactionId })).toMatchObject({
      reason: "transaction-ended",
    });
    await call("create_page", { name: "Mine" });
    expect(pagesIn(await read(path))).toEqual(["Theirs", "Mine"]);
  });

  test("a file of an older version is copied aside before its first write", async () => {
    const path = join(designs, "old.opendesign");
    const old = JSON.stringify({ ...JSON.parse(newDocument().text), schema: SCHEMA_VERSION - 1 });
    const opened = openDocument(old);
    if (!opened.ok) throw new Error(opened.message);
    await fs.writeFile(path, old);
    await call("open_file", { path });
    expect(await fs.readdir(designs)).toEqual(["old.opendesign"]);
    await call("create_page", { name: "New" });
    await call("create_page", { name: "Newer" });
    expect((await fs.readdir(designs)).toSorted()).toEqual([
      "old.opendesign",
      `old.opendesign.schema-${SCHEMA_VERSION - 1}.bak`,
    ]);
    expect(await read(`${path}.schema-${SCHEMA_VERSION - 1}.bak`)).toBe(old);
  });
});

test("create_file never replaces a file, and names one Untitled when asked for none", async () => {
  expect((await call("create_file")).path).toBe(join(designs, "Untitled.opendesign"));
  expect((await call("create_file")).path).toBe(join(designs, "Untitled 2.opendesign"));
  expect(await refused("create_file", { name: "Untitled" })).toMatchObject({
    reason: "already-exists",
  });
  await fs.writeFile(join(designs, "broken.opendesign"), "{");
  expect(await refused("open_file", { path: join(designs, "broken.opendesign") })).toMatchObject({
    reason: "invalid-file",
  });
  expect(await refused("open_file", { path: join(designs, "none.opendesign") })).toMatchObject({
    reason: "read-failed",
  });
  const { files } = (await call("list_files")) as {
    files: { name: string; pages: number | null }[];
  };
  expect(new Map(files.map(({ name, pages }) => [name, pages]))).toEqual(
    new Map([
      ["Untitled", 1],
      ["Untitled 2", 1],
      ["broken", null],
    ]),
  );
});

test("export_file writes in the folder served alone, and a failed render leaves no file", async () => {
  const { pageId } = await call("create_file", { name: "card" });
  const board = { pageId, name: "B", width: 90, height: 90 };
  const { nodeId } = await call("create_artboard", board);
  const bytes = new Uint8Array([1, 2, 3]);
  captured = async ({ scale }) => {
    return { ok: true, bytes, type: "image/png", width: 90 * scale, height: 90 * scale, scale };
  };
  const nodeIds = [nodeId];
  const path = join(designs, "out", "b.png");
  const done = await call("export_file", { nodeIds, path, format: "png", scale: 3 });
  expect(done).toMatchObject({ path, bytes: 3, width: 270, height: 270 });
  expect(new Uint8Array(await fs.readFile(path))).toEqual(bytes);
  for (const there of [join(outside, "b.png"), join(designs, "..", "b.png")]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    const error = await refused("export_file", { nodeIds, path: there, format: "png" });
    expect(error).toMatchObject({ kind: "file", reason: "invalid-path" });
  }
  captured = async () => ({ ok: false, reason: "render-failed", message: "Gone." });
  const other = join(designs, "out", "c.png");
  expect(await refused("export_file", { nodeIds, path: other, format: "png" })).toMatchObject({
    kind: "render",
    reason: "render-failed",
  });
  expect(await fs.readdir(join(designs, "out"))).toEqual(["b.png"]);
  expect((await fs.readdir(base)).toSorted()).toEqual(["assets", "designs", "outside"]);
});

test("a render that fails is the screenshot's answer", async () => {
  const { pageId } = await call("create_file", { name: "card" });
  const { nodeId } = await call("create_artboard", { pageId, name: "B", width: 10, height: 10 });
  captured = async () => ({ ok: false, reason: "timeout", message: "Too slow." });
  expect(await refused("screenshot", { nodeId })).toMatchObject({
    reason: "timeout",
    message: "Too slow.",
  });
  // The real one, its browser not there.
  const real = createChromiumRenderer({ executablePath: join(base, "no-browser") });
  captured = () =>
    real.capture({ html: "", assets: [], nodeId: String(nodeId), scale: 1, background: "white" });
  const error = await refused("screenshot", { nodeId });
  expect(error.reason).toBe("render-failed");
  expect(error.message).toContain("bun run install-browser");
  await real.close();
});

test("a render is of the revision read, and holds no write", async () => {
  const { pageId } = await call("create_file", { name: "card" });
  const { nodeId } = await call("create_artboard", { pageId, name: "B", width: 10, height: 10 });
  const rendering = Promise.withResolvers<CaptureRequest>();
  const ended = Promise.withResolvers<CaptureResult>();
  captured = (request) => {
    rendering.resolve(request);
    return ended.promise;
  };
  const shot = agent.call("screenshot", { nodeId });
  const { html } = await rendering.promise;
  // Answered, so saved, while the render runs.
  await call("set_styles", { nodeIds: [nodeId], style: "background-color: #123456" });
  expect((await call("export_html", { nodeId })).html).toContain("#123456");
  expect(html).toContain("width: 10px");
  expect(html).not.toContain("#123456");
  ended.resolve({ ok: false, reason: "timeout", message: "Too slow." });
  expect((await shot).isError).toBe(true);
});

test("stopping writes no file that was only opened, and brings none back", async () => {
  const compact = join(designs, "compact.opendesign");
  const old = join(designs, "old.opendesign");
  const gone = join(designs, "gone.opendesign");
  const text = JSON.stringify(JSON.parse(newDocument().text));
  const former = JSON.stringify({ ...JSON.parse(text), schema: SCHEMA_VERSION - 1 });
  await fs.writeFile(compact, text);
  await fs.writeFile(old, former);
  await fs.writeFile(gone, text);
  for (const path of [compact, old, gone]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, as an agent does
    await call("open_file", { path });
  }
  await fs.rm(gone);
  await service.close();
  expect((await fs.readdir(designs)).toSorted()).toEqual(["compact.opendesign", "old.opendesign"]);
  expect(await read(compact)).toBe(text);
  expect(await read(old)).toBe(former);
});

test("a write answered while a file is read again from the disk is not lost", async () => {
  const served = await serveFolder(designs);
  if (!served.ok) throw new Error(served.message);
  const usage = await openAssetUsage(join(base, "own-usage.json"), { libraryEmpty: true });
  const workspace = createWorkspace(served.folder, { version: "test", usage, savesFirst: false });
  const path = join(designs, "card.opendesign");
  await fs.writeFile(path, newDocument().text);
  await workspace.app.open(path);
  const document = workspace.service.at(path);
  if (document === undefined) throw new Error("It is not open.");
  await fs.writeFile(path, newDocument().text.replace("Page 1", "Theirs"));
  const { load } = workspace.service;
  workspace.service.load = async (loaded) => {
    expect((await document.human.execute("createPage", { name: "Ours" })).ok).toBe(true);
    return load(loaded);
  };
  expect(await workspace.app.open(path)).toEqual({ ok: true, path });
  expect(workspace.service.at(path)).toBe(document);
  // The document still has the change: told as it is, with no draft.
  const saved = await document.save();
  expect(saved).toMatchObject({ ok: false, message: expect.stringContaining("changed on disk") });
  expect(await document.file()).not.toHaveProperty("drafts");
  expect((await fs.readdir(designs)).toSorted()).toEqual(["card.opendesign"]);
  await workspace.close({ discard: true });
  await usage.settled();
});

test("closing waits for the writes running, then refuses the rest", async () => {
  const path = join(designs, "card.opendesign");
  await call("create_file", { path });
  const writing = agent.call("create_page", { name: "Last" }).catch(() => undefined);
  await Bun.sleep(5);
  await Promise.all([service.close(), service.close()]);
  await writing;
  // Whole, with the write or without it.
  expect(["Page 1", "Page 1,Last"]).toContain(pagesIn(await read(path)).join(","));
  expect((await fs.readdir(designs)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

describe("whose work undo_my_changes takes back", () => {
  test.each([
    ["one declared name is one author", "same", "same", []],
    ["two names are two", "one", "two", ["B"]],
  ])("%s", async (_, first, second, stay) => {
    const [a, b] = [
      await connectAgent(service.url, first),
      await connectAgent(service.url, second),
    ];
    try {
      const { path: file } = output(await a.call("create_file", { name: "card" }));
      for (const [each, name] of [
        [a, "A"],
        [b, "B"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        output(await each.call("create_page", { file, name }));
      }
      const pages = async () => pagesIn(await read(file as string)).slice(1);
      const seen = output(await a.call("undo_my_changes", { file, preview: true }));
      expect(await pages()).toEqual(["A", "B"]);
      expect(seen.whose).toContain(`every client that calls itself \`${first}\``);
      const { entries } = output(await a.call("undo_my_changes", { file }));
      expect(entries).toBe(seen.entries);
      expect(await pages()).toEqual(stay);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});
