import { type Agent, connectAgent, PROFILES } from "@opendesign/mcp/testing";
import { buildGuide, decodePng, type Renderer, SERVER_INSTRUCTIONS } from "@opendesign/mcp";
import {
  type AgentWork,
  getPages,
  type HostList,
  MAX_EXPORT_NODES,
  MAX_TABS,
  openDocument,
  SCHEMA_VERSION,
  SYNC_PROTOCOLS,
} from "@opendesign/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppHost, type AppHostTests, type NativeSide, startAppHost } from "../src/app-host.ts";
import { writeDesignFile } from "../src/asset-usage.ts";
import { createHostClient, type HostClient } from "../src/host-client.ts";
import { type HostDocument, incompatibility } from "../src/host-protocol.ts";
import { newDocument } from "../src/new-document.ts";
import { type RunningService, serve } from "../src/serve.ts";
import { designWith, image } from "./library-fixtures.ts";
import { until } from "./sync-sockets.ts";

/** `designs` is Home's folder. */
let base: string;
let designs: string;
let host: AppHost;
let client: HostClient;
let openedByAgents: HostDocument[];
let closed: string[];
let trashed: string[];
let said: string[];
/** What the window's page says it would lose, and what is asked of it, in order. */
let page: { lost: string | null; asked: string[] };
const agents: Agent[] = [];
const services: RunningService[] = [];

const png = async () => (await image("image.png")).bytes;
const renderer: Renderer = {
  async capture({ html }) {
    rendering.html.push(html);
    await rendering.during();
    return { ok: true, bytes: await png(), width: 1, height: 1, scale: 1 } as never;
  },
  measure: async () => ({ ok: true, elements: [] }),
  accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
  print: async () => ({ ok: true, bytes: new Uint8Array(), pages: [] }),
};
/** What renders next, and what is done meanwhile. */
const rendering = { html: [] as string[], during: async (): Promise<unknown> => undefined };
const native: NativeSide = {
  renderer,
  shrink: async (bytes) => bytes,
  async trash(path) {
    trashed.push(path);
    await fs.rm(path);
  },
  async agentOpened(document) {
    openedByAgents.push(document);
  },
  async settle({ path }) {
    page.asked.push(`settle ${path}`);
    return page.lost;
  },
  resume: ({ path }) => void page.asked.push(`resume ${path}`),
  closed: (_document, message) => void closed.push(message),
  report: (message) => void said.push(message),
};

async function start(tests: AppHostTests = {}, port = 0): Promise<AppHost> {
  host = await startAppHost(
    {
      version: "0.1.0",
      port,
      assets: join(base, "assets"),
      fonts: join(base, "fonts"),
      thumbnails: join(base, "thumbnails"),
      record: join(base, "projects.json"),
      folder: designs,
    },
    native,
    tests,
  );
  client = createHostClient(host.origin);
  return host;
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-app-host-")));
  designs = join(base, "designs");
  await fs.mkdir(designs);
  [openedByAgents, closed, trashed, said] = [[], [], [], []];
  page = { lost: null, asked: [] };
  await start();
});
afterEach(async () => {
  await Promise.all(agents.splice(0).map((one) => one.close()));
  await end();
  await Promise.all(services.splice(0).map((service) => service.close()));
  await fs.rm(base, { recursive: true, force: true });
});

/** Ends the app's server, whatever it could not save. */
async function end(): Promise<void> {
  const first = await host.quit([]);
  if (!first.ok) await host.quit(first.unsaved);
}

async function agent(url = `${host.origin}/mcp`): Promise<Agent> {
  const connected = await connectAgent(url, "tester");
  agents.push(connected);
  return connected;
}
async function call(on: Agent, tool: string, args: Record<string, unknown> = {}) {
  const result = await on.call(tool, args);
  if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent as Record<string, unknown>;
}
const read = (path: string) => fs.readFile(path, "utf8");
const file = (name: string) => join(designs, `${name}.opendesign`);
async function put(name: string, text = newDocument().text): Promise<string> {
  await fs.writeFile(file(name), text);
  return file(name);
}
/** Opens the file as the person does. */
async function open(path: string): Promise<HostDocument> {
  const opened = await client.act("open", { path });
  if (opened?.ok !== true) throw new Error(opened?.message);
  return opened.document;
}
const pagesIn = (text: string) => {
  const opened = openDocument(text);
  if (!opened.ok) throw new Error(opened.message);
  return getPages(opened.document).map((id) => opened.document.pages[id]?.name);
};

test("it says which server it is, to a program and never to a page", async () => {
  const there = await client.identity();
  if (!there.ok) throw new Error(there.message);
  expect(there.identity).toMatchObject({ kind: "app", schema: SCHEMA_VERSION, folder: designs });
  expect(there.identity.environment).toBe(host.workspace.service.environmentId);
  expect(incompatibility(there.identity)).toBeUndefined();
  const [ours = 0] = SYNC_PROTOCOLS;
  const why = (other: object) => incompatibility({ ...there.identity, version: "9.9.9", ...other });
  // Another build is no reason by itself, nor a protocol more than this one speaks.
  expect(why({})).toBeUndefined();
  expect(why({ protocols: [ours, ours + 1] })).toBeUndefined();
  const [app, server] = ["this app is the older", "the server is the older"];
  expect(why({ protocols: [ours + 1] })).toContain(app);
  expect(why({ protocols: [ours - 1] })).toContain(server);
  // The format of the designs counts on its own, whatever is spoken.
  expect(why({ schema: SCHEMA_VERSION + 1 })).toContain(app);
  expect(why({ schema: SCHEMA_VERSION - 1 })).toContain(server);
  expect(why({ protocols: [ours, ours + 1], schema: SCHEMA_VERSION - 1 })).toContain(server);

  const headers = { "sec-fetch-site": "same-origin" };
  for (const path of ["/sync/host", "/sync/events"]) {
    // oxlint-disable-next-line no-await-in-loop -- two requests
    expect((await fetch(host.origin + path, { headers })).status).toBe(403);
  }
  const target = await put("a");
  for (const asks of [headers, { origin: host.origin }]) {
    // oxlint-disable-next-line no-await-in-loop -- two requests
    const refused = await fetch(`${host.origin}/sync/actions/trash`, {
      method: "POST",
      headers: asks as Record<string, string>,
      body: JSON.stringify({ paths: [target] }),
    });
    expect(refused.status).toBe(403);
  }
  expect(trashed).toEqual([]);
});

test("a program's own socket is a view of a document, and says when the server goes", async () => {
  const document = await open(await put("a"));
  const heard: { type: string }[] = [];
  let cut = false;
  const socket = client.open({
    opened: () =>
      socket.send(
        JSON.stringify({
          type: "hello",
          protocols: SYNC_PROTOCOLS,
          schema: SCHEMA_VERSION,
          features: ["write"],
          environment: null,
          document: { id: document.id, path: null },
          resume: null,
          focused: true,
          editing: true,
        }),
      ),
    received: (text) => void heard.push(JSON.parse(text) as { type: string }),
    closed: () => (cut = true),
  });
  await until(() => heard.length > 0);
  expect(heard[0]).toMatchObject({ type: "welcome", features: ["write"] });
  expect(cut).toBe(false);
  await end();
  await until(() => cut);
});

test("what listens at an address is told apart: nothing, another program, a server", async () => {
  const other = createServer((_req, res) => void res.end('{"name":"other"}'));
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const at = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  expect(await createHostClient(at).identity()).toMatchObject({ ok: false, reason: "other" });
  await new Promise((resolve) => other.close(resolve));
  expect(await createHostClient(at).identity()).toMatchObject({ ok: false, reason: "nothing" });

  const silent = createServer(() => undefined);
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const mute = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
  expect(await createHostClient(mute).identity(50)).toMatchObject({ ok: false, reason: "other" });
  silent.closeAllConnections();
  await new Promise((resolve) => silent.close(resolve));
});

test("an input that is none of the action's is refused before it runs", async () => {
  const path = await put("a");
  const post = (name: string, body: string) =>
    fetch(`${host.origin}/sync/actions/${name}`, { method: "POST", body });
  const inputs = ["", "[]", "{}", '{"paths":"x"}', JSON.stringify({ paths: [path], more: 1 })];
  for (const body of inputs) {
    // oxlint-disable-next-line no-await-in-loop -- a few requests
    expect((await post("trash", body)).status).toBe(400);
  }
  expect((await post("constructor", "{}")).status).toBe(404);
  expect((await fetch(`${host.origin}/sync/actions/trash`)).status).toBe(405);
  expect(trashed).toEqual([]);
});

describe("the agents' port", () => {
  test("taken, the window has its server and the agents are told of none", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const { port } = taken.address() as AddressInfo;
    await end();
    await start({}, port);
    expect(host.agents).toMatchObject({ on: false, reason: "port-taken" });
    expect(host.origin).not.toEndWith(`:${port}`);
    expect((await client.identity()).ok).toBe(true);
    await open(await put("a"));
    await new Promise((resolve) => taken.close(resolve));
  });
});

describe("what a person does to files", () => {
  test("New, a change, and close: the file has it", async () => {
    const created = await client.act("new", {});
    if (created?.ok !== true) throw new Error(created?.message);
    const { id, path } = created.document;
    expect(path).toBe(file("Untitled"));
    const bot = await agent();
    await call(bot, "create_page", { name: "Second", file: path });
    expect(await client.act("leave", { document: id, discard: null })).toEqual({ ok: true });
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Second"]);
    expect(host.workspace.service.find(id)).toBeUndefined();
  });

  test("a rename keeps the document, and its former path for the agent told of it", async () => {
    const bot = await agent();
    await call(bot, "open_file", { path: await put("a") });
    const { id } = openedByAgents[0] as HostDocument;
    expect(await client.act("rename", { document: id, name: "b" })).toEqual({ ok: true });
    await call(bot, "create_page", { name: "Second", file: file("a") });
    expect(await client.act("save", { document: id })).toEqual({ ok: true, path: file("b") });
    expect(pagesIn(await read(file("b")))).toEqual(["Page 1", "Second"]);
    await put("c");
    const taken = await client.act("rename", { document: id, name: "c" });
    expect(taken).toMatchObject({ ok: false, message: "c.opendesign already exists." });
    const other = await open(file("c"));
    expect(await client.act("rename", { document: other.id, name: "b" })).toMatchObject({
      ok: false,
      message: "b.opendesign is open in a tab.",
    });
  });

  test("a copy, over another or not, has the last changes", async () => {
    const { id, path } = await open(await put("a"));
    const bot = await agent();
    await call(bot, "create_page", { name: "Second", file: path });
    const to = file("copy");
    expect(await client.act("copy", { document: id, to, replace: false })).toEqual({ ok: true });
    expect(pagesIn(await read(to))).toEqual(["Page 1", "Second"]);
    const again = await client.act("copy", { document: id, to, replace: false });
    expect(again).toMatchObject({ ok: false, message: "copy.opendesign already exists." });
    await call(bot, "create_page", { name: "Third", file: path });
    expect(await client.act("copy", { document: id, to, replace: true })).toEqual({ ok: true });
    expect(pagesIn(await read(to))).toEqual(["Page 1", "Second", "Third"]);
  });

  test("a bundle holds the images, and is extracted where nothing is", async () => {
    const { bytes, hash } = await image("image.png");
    const added = await client.addImage(bytes);
    expect(added).toMatchObject({ ok: true, src: `asset://${hash}` });
    const { id } = await open(await put("a", designWith([hash])));
    const to = join(base, "a.opendesign.zip");
    expect(await client.act("export", { document: id, to })).toMatchObject({
      ok: true,
      missing: [],
    });
    const extracted = await client.act("extract", { bundle: to, to: null });
    expect(extracted).toEqual({ ok: true, path: join(base, "a.opendesign") });
    const again = await client.act("extract", { bundle: to, to: null });
    if (again?.ok !== false || !("suggested" in again)) throw new Error("It was extracted.");
    expect(again).toMatchObject({ reason: "taken", suggested: join(base, "a.opendesign") });
    // Never where an open document is saved.
    expect(await client.act("extract", { bundle: to, to: file("a") })).toMatchObject({
      reason: "taken",
    });
    expect(await client.act("extract", { bundle: to, to: file("b") })).toEqual({
      ok: true,
      path: file("b"),
    });
  });

  test("a bundle's name is the one given, though it is a link: nothing it leads to is replaced", async () => {
    const { id } = await open(await put("a"));
    const [link, archive] = [join(base, "deliverable"), join(base, "archive.zip")];
    await fs.writeFile(archive, "theirs");
    await fs.symlink(archive, link);
    expect(await client.act("export", { document: id, to: link })).toMatchObject({
      ok: true,
      path: `${link}.opendesign.zip`,
    });
    expect(await read(archive)).toBe("theirs");
  });

  test("a bundle picked by a link's name replaces what it leads to, and the link stays", async () => {
    const { id } = await open(await put("a"));
    const [link, archive] = [join(base, "shortcut.zip"), join(designs, "archive.zip")];
    await fs.writeFile(archive, "old");
    await fs.symlink(archive, link);
    const other = await folderServer();
    const there = await other.act("open", { path: await put("b") });
    if (there?.ok !== true) throw new Error(there?.message);
    // The link is out of the folder of that server, and what it leads to is in it.
    for (const [on, document] of [
      [client, id],
      [other, there.document.id],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      await fs.writeFile(archive, "old");
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      expect(await on.act("export", { document, to: link })).toMatchObject({ ok: true });
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      expect((await fs.readFile(archive)).subarray(0, 2).toString()).toBe("PK");
    }
  });

  test("nodes are exported where the person says, over what they agreed to replace alone", async () => {
    const bot = await agent();
    const { path } = await call(bot, "create_file", { path: file("a") });
    const { pageId } = await call(bot, "create_page", { name: "P", file: path });
    const size = { width: 90, height: 90 };
    const board = async (name: string) =>
      (await call(bot, "create_artboard", { pageId, name, ...size, file: path })).nodeId as string;
    const nodes = [await board("A"), await board("B")];
    const { id } = openedByAgents[0] as HostDocument;
    const asked = { document: id, names: [], scale: 1, mode: "default", replace: false };
    const to = join(base, "out", "a.pdf");
    const pdf = { ...asked, nodes, to, format: "pdf" };
    expect(await client.act("export-nodes", pdf)).toEqual({ ok: true, notice: null });
    expect(await fs.readdir(join(base, "out"))).toEqual(["a.pdf"]);
    await fs.writeFile(to, "theirs");
    expect(await client.act("export-nodes", pdf)).toMatchObject({ reason: "already-exists" });
    expect(await read(to)).toBe("theirs");
    expect(await client.act("export-nodes", { ...pdf, replace: true })).toEqual({
      ok: true,
      notice: null,
    });
    expect(await read(to)).not.toBe("theirs");
    for (const wrong of [
      { format: "svg" },
      { scale: 100 },
      { mode: "nope" },
      { nodes: ["nope"] },
      { nodes: [] },
      { nodes: Array.from({ length: MAX_EXPORT_NODES + 1 }, () => nodes[0] as string) },
      { names: ["a.pdf"] },
      { document: "nope" },
      { to: join(base, "out", "a.png") },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await client.act("export-nodes", { ...pdf, replace: true, ...wrong })).toMatchObject({
        ok: false,
      });
    }
    expect(await fs.readdir(join(base, "out"))).toEqual(["a.pdf"]);
  });

  test("several images are of one state of the design, each at the first name that is free", async () => {
    const bot = await agent();
    const { path } = await call(bot, "create_file", { path: file("a") });
    const { pageId } = await call(bot, "create_page", { name: "P", file: path });
    const nodes: string[] = [];
    for (const name of ["A", "B", "C"]) {
      const board = { pageId, name, width: 90, height: 90, file: path };
      // oxlint-disable-next-line no-await-in-loop -- one after the other, in order
      nodes.push((await call(bot, "create_artboard", board)).nodeId as string);
    }
    const out = join(base, "out");
    await fs.mkdir(out);
    await fs.writeFile(join(out, "A.png"), "theirs");
    const { id } = openedByAgents[0] as HostDocument;
    const names = ["A.png", "B.png", "A.png"];
    const same = { document: id, names, scale: 1, mode: "default", replace: false };
    const asked = { ...same, nodes, to: out, format: "png" };
    // An agent works on, while the first image renders.
    rendering.html = [];
    const declarations = [{ property: "background-color", value: "#123456" }];
    rendering.during = async () => {
      rendering.during = async () => undefined;
      await call(bot, "set_styles", { nodeIds: nodes, declarations, file: path });
    };
    expect(await client.act("export-nodes", asked)).toEqual({ ok: true, notice: null });
    expect(rendering.html).toHaveLength(3);
    expect(rendering.html.join("")).not.toContain("#123456");
    expect((await fs.readdir(out)).toSorted()).toEqual(["A 2.png", "A 3.png", "A.png", "B.png"]);
    expect(await read(join(out, "A.png"))).toBe("theirs");

    // One that fails ends it, and says how many are there.
    const wrong = { ...asked, nodes: [nodes[0]!, "nope", nodes[2]!] };
    expect(await client.act("export-nodes", wrong)).toMatchObject({
      ok: false,
      message: expect.stringMatching(
        /^“B\.png” was not exported: .+ 1 of 3 were exported before it\.$/,
      ),
    });
    expect(await fs.readdir(out)).toHaveLength(5);
  });

  test("Home's actions leave an open design alone", async () => {
    const path = await put("a");
    await put("b");
    await client.list("files");
    await open(path);
    const message = "a.opendesign is open in a tab: close it first.";
    expect(await client.act("trash", { paths: [file("b"), path] })).toEqual({ message });
    expect(await client.act("rename-file", { path, name: "c" })).toEqual({ message });
    expect(trashed).toEqual([]);
    expect(await client.act("trash", { paths: [file("b")] })).toEqual({
      message: "Moved 1 file to the Trash.",
    });
    expect(trashed).toEqual([file("b")]);
  });

  test("a rename says where the file is, for who still has its former name", async () => {
    const path = await put("a");
    await client.list("files");
    expect(await client.act("rename-file", { path, name: "b" })).toEqual({
      message: "Renamed a.opendesign to b.opendesign.",
      path: file("b"),
    });
  });

  test("a duplicate of an open design has its last changes", async () => {
    const { path } = await open(await put("a"));
    await client.list("files");
    await call(await agent(), "create_page", { name: "Second", file: path });
    await client.act("duplicate", { path });
    expect(pagesIn(await read(file("a copy")))).toEqual(["Page 1", "Second"]);
  });
});

describe("what an agent does", () => {
  test("it is told what the app's profile says", async () => {
    const bot = await agent();
    expect(bot.client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect((await call(bot, "get_guide", { topic: "access" })).guide).toBe(
      buildGuide("access", PROFILES.app.connection),
    );
  });

  test("a file it opens leaves the one in front, which is the active one", async () => {
    const [mine, path] = [await put("mine"), await put("a")];
    const { id } = await open(mine);
    host.shown(id);
    const bot = await agent();
    await call(bot, "open_file", { path });
    expect(openedByAgents.map((one) => one.path)).toEqual([path]);
    // Without `file`, it is the one the person looks at: the agent names its own.
    expect(await call(bot, "get_document_info")).toMatchObject({ document: { path: mine } });
    expect(await call(bot, "get_selection")).toMatchObject({ file: mine });
    expect(await call(bot, "get_document_info", { file: path })).toMatchObject({
      document: { path },
      tabs: [
        { path: mine, active: true },
        { path, active: false },
      ],
    });
    // With Home in front, none is active.
    host.shown(null);
    expect(await call(bot, "get_document_info")).toMatchObject({
      document: null,
      tabs: [{ active: false }, { active: false }],
    });
  });

  test("a file it creates, opens or works in is told to Home, which may be in front", async () => {
    const changed: HostList[] = [];
    const stop = client.listen(
      (list) => changed.push(list),
      () => undefined,
    );
    const bot = await agent();
    // The stream is open once it says something: asked again until then.
    await until(async () => {
      await call(bot, "get_document_info");
      return changed.includes("agents");
    });
    expect(changed).not.toContain("files");
    const { path } = await call(bot, "create_file", { path: file("a") });
    await until(() => changed.includes("files"));
    const listed = (await client.list("files")) as { projects: { path: string }[] };
    expect(listed.projects.map((one) => one.path)).toContain(path as string);
    changed.length = 0;
    const elsewhere = join(base, "elsewhere.opendesign");
    await fs.copyFile(path as string, elsewhere);
    await call(bot, "open_file", { path: elsewhere });
    await until(() => changed.includes("files"));
    // Its work in one too, once saved: the card says the pages and shows the drawing.
    changed.length = 0;
    await call(bot, "create_page", { name: "Second", file: path });
    await until(() => changed.includes("files"));
    const { projects } = (await client.list("files")) as {
      projects: { path: string; pages: number }[];
    };
    expect(projects.find((one) => one.path === path)?.pages).toBe(2);
    stop();
  });

  test("its calls are told, and in whose lists something changed", async () => {
    const changed: HostList[] = [];
    const stop = client.listen(
      (list) => changed.push(list),
      () => undefined,
    );
    // The stream is open once it says something: asked again until then.
    const bot = await agent();
    await until(async () => {
      await call(bot, "get_document_info");
      return changed.includes("agents");
    });
    const told = (await client.list("agents")) as {
      agents: { name: string }[];
      calls: { tool: string }[];
    };
    expect(told.agents.map(({ name }) => name)).toEqual(["tester"]);
    expect(told.calls[0]?.tool).toBe("get_document_info");
    stop();
  });

  test("what it changed is told, and once it is saved", async () => {
    const changed: HostList[] = [];
    const stop = client.listen(
      (list) => changed.push(list),
      () => undefined,
    );
    const { path, id } = await open(await put("a"));
    const bot = await agent();
    const saved = async () => {
      const [work] = (await client.list("work")) as AgentWork;
      return work?.document === id && work.requests.every((request) => request.saved === "saved");
    };
    await call(bot, "create_page", { name: "New", file: path });
    await until(saved);
    // The stream may have opened since: told of the next one.
    await until(async () => {
      await call(bot, "create_page", { name: "Next", file: path });
      return changed.includes("work");
    });
    stop();
  });

  test("its listing renders no thumbnail, and Home in sight does", async () => {
    const { hash } = await image("image.png");
    await put("a", designWith([hash]));
    const { path } = await open(await put("b"));
    host.shown(host.workspace.service.at(path)?.documentId ?? null);
    await call(await agent(), "list_files");
    await client.list("files");
    await host.thumbnails.settled();
    expect(host.thumbnails.renders).toBe(0);
    host.shown(null);
    await client.list("files");
    await until(() => host.thumbnails.renders === 1);
    await host.thumbnails.settled();
    const report = (await client.list("files")) as { projects: { thumbnail: string | null }[] };
    const thumbnail = report.projects.find((one) => one.thumbnail !== null)?.thumbnail;
    const given = await client.get(`/sync/files/${thumbnail}`);
    expect(given).toMatchObject({ status: 200, type: "image/png" });
    expect(decodePng(given.bytes)).toBeDefined();
  });

  test("a Home listed before the server knows it is in sight is listed again for its thumbnails", async () => {
    const { hash } = await image("image.png");
    await put("a", designWith([hash]));
    const { id } = await open(await put("b"));
    host.shown(id);
    const changed: HostList[] = [];
    const lists: Promise<unknown>[] = [];
    const stop = client.listen(
      (list) => {
        changed.push(list);
        // As the window does while Home is in front.
        if (list === "files") lists.push(client.list("files"));
      },
      () => undefined,
    );
    const bot = await agent();
    /** Resolves once a new change is told, with those before it: at first, once the stream is open. */
    const told = async () => {
      changed.length = 0;
      await until(async () => {
        await call(bot, "get_document_info");
        return changed.includes("agents");
      });
    };
    await told();
    // The window asks over HTTP and says what it shows by its process: either may come first.
    await client.list("files");
    host.shown(null);
    // Once for the list that asked for none, once for the thumbnail rendered.
    await until(() => lists.length === 2);
    await Promise.all(lists);
    expect(host.thumbnails.renders).toBe(1);
    // With no list missed meanwhile, Home is listed by the window alone.
    host.shown(id);
    host.shown(null);
    await told();
    expect(changed).not.toContain("files");
    stop();
  });
});

describe("a disk that refuses", () => {
  let fails: boolean;
  beforeEach(async () => {
    await end();
    fails = false;
    await start({
      writeFile: async (path, text, how) =>
        fails ? { ok: false, message: "The disk is full." } : writeDesignFile(path, text, how),
    });
  });

  test("leaving keeps the document, unless what is lost is what was told", async () => {
    const { id, path } = await open(await put("a"));
    const before = await read(path);
    const bot = await agent();
    fails = true;
    await call(bot, "create_page", { name: "Second", file: path });
    const first = await client.act("leave", { document: id, discard: null });
    expect(first).toMatchObject({ ok: false, reason: "unsaved" });
    const { change } = first as { change: number };
    // Another change since: it was never told that it would be lost.
    await call(bot, "create_page", { name: "Third", file: path });
    const second = await client.act("leave", { document: id, discard: change });
    expect(second).toMatchObject({ ok: false, reason: "unsaved" });
    expect(host.workspace.service.find(id)).toBeDefined();
    const now = (second as { change: number }).change;
    expect(await client.act("leave", { document: id, discard: now })).toEqual({ ok: true });
    expect(await read(path)).toBe(before);
  });

  test("a cleanup ends, and keeps the images of what is not on the disk", async () => {
    const [used, unused] = [await image("image.png"), await image("image.gif")];
    await client.addImage(used.bytes);
    await client.addImage(unused.bytes);
    const { path } = await open(await put("a"));
    fails = true;
    const bot = await agent();
    const { pageId } = await call(bot, "create_page", { file: path, name: "P" });
    const { nodeId } = await call(bot, "create_artboard", {
      file: path,
      pageId,
      width: 100,
      height: 100,
      name: "B",
    });
    const html = `<img src="asset://${used.hash}" style="width: 10px; height: 10px">`;
    await call(bot, "insert_html", { file: path, parent: nodeId, html });
    const hashes = [used.hash, unused.hash];
    const done = await client.act("delete-images", { hashes, forget: [] });
    expect(done?.report.images.map(({ hash }) => hash)).toEqual([used.hash]);
  }, 20_000);

  test("the end of the app keeps everything open, until it is told to go", async () => {
    const [a, b] = [await open(await put("a")), await open(await put("b"))];
    const bot = await agent();
    fails = true;
    await call(bot, "create_page", { name: "Second", file: a.path });
    const refused = await host.quit([]);
    if (refused.ok) throw new Error("It ended.");
    expect(refused.unsaved).toMatchObject([
      { document: a.id, path: a.path, message: expect.stringContaining("The disk is full.") },
    ]);
    // Everything goes on, the other document too.
    await call(bot, "create_page", { name: "Third", file: b.path });
    fails = false;
    expect(await host.quit([])).toEqual({ ok: true });
    expect(pagesIn(await read(a.path))).toEqual(["Page 1", "Second"]);
    expect(pagesIn(await read(b.path))).toEqual(["Page 1", "Third"]);
  });
});

async function folderServer(): Promise<HostClient> {
  const service = await serve({
    folder: designs,
    port: 0,
    assets: join(base, "assets"),
    fonts: join(base, "fonts"),
    renderer: { ...renderer, close: async () => undefined },
  });
  if (!service.ok) throw new Error(service.message);
  services.push(service);
  return createHostClient(new URL(service.url).origin);
}
const designOnServer = async () => {
  const { bytes, hash } = await image("image.png");
  await client.addImage(bytes);
  return put("a", designWith([hash]));
};

describe("one design from one server to another", () => {
  test("the app's to a server of its own, and back, each change in the file", async () => {
    const path = await designOnServer();
    await open(path);
    const bot = await agent();
    await call(bot, "create_page", { name: "In the app", file: path });
    const { transactionId } = await call(bot, "begin_transaction", { file: path });
    const released = await client.act("release", { path });
    if (released?.ok !== true) throw new Error(released?.message);
    const { manifest } = released;
    expect(manifest.images).toHaveLength(1);
    expect(manifest.hash).toBe(
      createHash("sha256")
        .update(await read(path))
        .digest("hex"),
    );
    expect(await read(manifest.copy)).toBe(await read(path));
    expect(closed).toEqual(["a.opendesign was handed over to another agentdesign server."]);

    // This one writes it no more, whoever asks and however.
    const late = await bot.call("create_page", { name: "Late", file: path, transactionId });
    expect(late.isError).toBe(true);
    expect((await bot.call("open_file", { path })).isError).toBe(true);
    expect(await client.act("open", { path })).toMatchObject({
      ok: false,
      message: expect.stringContaining("handed over"),
    });

    const other = await folderServer();
    expect(await other.act("take", { manifest })).toEqual({ ok: true });
    const there = await agent(`${other.address}/mcp`);
    await call(there, "create_page", { name: "Elsewhere", file: path });

    const back = await other.act("release", { path });
    if (back?.ok !== true) throw new Error(back?.message);
    expect((await there.call("create_page", { name: "Late", file: path })).isError).toBe(true);
    expect(await client.act("take", { manifest: back.manifest })).toEqual({ ok: true });
    await call(bot, "create_page", { name: "Home again", file: path });
    await client.act("save", { document: (await open(path)).id });
    expect(pagesIn(await read(path))).toEqual(["P", "In the app", "Elsewhere", "Home again"]);
  });

  test("a failed return at capacity keeps the prior handoff in force", async () => {
    const path = await put("handed");
    const outgoing = await client.act("release", { path });
    if (outgoing?.ok !== true) throw new Error(outgoing?.message);
    const other = await folderServer();
    expect(await other.act("take", { manifest: outgoing.manifest })).toEqual({ ok: true });
    const full = await Promise.all(
      Array.from({ length: MAX_TABS }, async (_, i) => open(await put(String(i)))),
    );
    const back = await other.act("release", { path });
    if (back?.ok !== true) throw new Error(back?.message);
    const { manifest } = back;
    expect(await client.act("take", { manifest })).toMatchObject({
      ok: false,
      reason: "not-taken",
      message: expect.stringContaining(`${MAX_TABS} files`),
    });
    expect(await other.act("take", { manifest })).toEqual({ ok: true });
    expect(await client.act("leave", { document: full[0]!.id, discard: null })).toEqual({
      ok: true,
    });
    expect(await client.act("open", { path })).toMatchObject({
      ok: false,
      message: expect.stringContaining("handed over"),
    });
    const refused = { ok: false, message: expect.stringContaining("another agentdesign server") };
    const replace = { document: full[1]!.id, to: path, replace: true };
    expect(await client.act("copy", replace)).toMatchObject(refused);
    expect(await client.act("move", replace)).toMatchObject(refused);
    const retry = await other.act("release", { path });
    if (retry?.ok !== true) throw new Error(retry?.message);
    expect(await client.act("take", { manifest: retry.manifest })).toEqual({ ok: true });
  });

  test("take needs a usable font face, even when its bytes are present", async () => {
    const path = await put("face");
    const other = await folderServer();
    const released = await client.act("release", { path });
    if (released?.ok !== true) throw new Error(released?.message);
    const bytes = await fs.readFile(join(import.meta.dir, "fixtures/fonts/Redacted-Regular.ttf"));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const fonts = join(base, "fonts");
    await fs.mkdir(fonts, { recursive: true });
    await fs.writeFile(join(fonts, hash), bytes);
    const face = { hash, weight: 400, style: "normal" as const, type: "font/ttf" as const };
    const manifest = { ...released.manifest, fonts: [{ family: "Redacted", ...face }] };
    const take = () => other.act("take", { manifest });
    const index = (weight: number) =>
      fs.writeFile(
        join(fonts, "index.json"),
        JSON.stringify({
          version: 1,
          families: [{ family: "Redacted", faces: [{ ...face, weight }] }],
        }),
      );
    expect(await take()).toMatchObject({ ok: false, reason: "not-taken" });
    await index(700);
    expect(await take()).toMatchObject({ ok: false, reason: "not-taken" });
    await index(400);
    expect(await take()).toEqual({ ok: true });
  });

  test("one that lacks an image, or finds another text, takes nothing, and both versions stay", async () => {
    const path = await designOnServer();
    const released = await client.act("release", { path });
    if (released?.ok !== true) throw new Error(released?.message);
    const { manifest } = released;
    const text = await read(path);
    const other = await folderServer();
    const missing = join(base, "assets", manifest.images[0] ?? "");
    const kept = await fs.readFile(missing);
    await fs.rm(missing);
    expect(await other.act("take", { manifest })).toMatchObject({
      ok: false,
      message: expect.stringContaining("images it shows are not here"),
    });
    await fs.writeFile(missing, kept);
    await fs.appendFile(path, "\n");
    expect(await other.act("take", { manifest })).toMatchObject({
      ok: false,
      message: expect.stringContaining("changed since"),
    });
    expect(await read(manifest.copy)).toBe(text);
    await fs.writeFile(path, text);
    // The first one has it again with what it said.
    expect(await client.act("take", { manifest })).toEqual({ ok: true });
    await open(path);
  });

  test("what the person is doing in it is done first, or it is not let go of", async () => {
    const path = await put("a");
    const { id } = await open(path);
    page.lost = "the server did not take a change of yours";
    expect(await client.act("release", { path })).toMatchObject({
      ok: false,
      message: expect.stringContaining("did not take a change of yours"),
    });
    // The page goes on, on the same document.
    expect(page.asked).toEqual([`settle ${path}`, `resume ${path}`]);
    expect(closed).toEqual([]);
    expect(host.workspace.service.find(id)).toBeDefined();
    [page.lost, page.asked] = [null, []];
    expect(await client.act("release", { path })).toMatchObject({ ok: true });
    expect(page.asked).toEqual([`settle ${path}`]);
    expect(closed).toHaveLength(1);
  });

  test("one let go of is written by nothing here: a copy, a move, a bundle, Home", async () => {
    const [mine, theirs] = [await put("mine"), await put("theirs", designWith([]))];
    await client.list("files");
    const { id } = await open(mine);
    const released = await client.act("release", { path: theirs });
    if (released?.ok !== true) throw new Error(released?.message);
    const text = await read(theirs);
    const bundle = join(designs, "theirs.opendesign.zip");
    expect(await client.act("export", { document: id, to: bundle })).toMatchObject({ ok: true });
    const refused = { ok: false, message: expect.stringContaining("another agentdesign server") };
    expect(await client.act("copy", { document: id, to: theirs, replace: true })).toMatchObject(
      refused,
    );
    expect(await client.act("move", { document: id, to: theirs, replace: true })).toMatchObject(
      refused,
    );
    expect(await client.act("extract", { bundle, to: null })).toMatchObject({
      ok: false,
      reason: "taken",
    });
    const { message } = refused;
    expect(await client.act("trash", { paths: [theirs] })).toEqual({ message });
    expect(await client.act("rename-file", { path: theirs, name: "b" })).toEqual({ message });
    expect(trashed).toEqual([]);
    expect(await read(theirs)).toBe(text);
    expect(await read(mine)).not.toBe(text);
  });

  test("one with changes that no disk took is not let go of", async () => {
    await end();
    let fails = false;
    await start({
      writeFile: async (path, text, how) =>
        fails ? { ok: false, message: "The disk is full." } : writeDesignFile(path, text, how),
    });
    const path = await put("a");
    const { id } = await open(path);
    fails = true;
    const bot = await agent();
    await call(bot, "create_page", { name: "Second", file: path });
    const refused = await client.act("release", { path });
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("disk is full") });
    expect(host.workspace.service.find(id)).toBeDefined();
    fails = false;
    await call(bot, "create_page", { name: "Third", file: path });
    await client.act("save", { document: id });
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Second", "Third"]);
  });
});

test("a server that no window owns: a bundle stays in its folder, New takes no place among the open", async () => {
  const other = await folderServer();
  const opened = await other.act("open", { path: await put("a") });
  if (opened?.ok !== true) throw new Error(opened?.message);
  const { id } = opened.document;
  const outside = join(base, "a.opendesign.zip");
  expect(await other.act("export", { document: id, to: outside })).toMatchObject({
    ok: false,
    message: expect.stringContaining("outside the folder"),
  });
  expect(await fs.stat(outside).catch(() => null)).toBeNull();
  // Nor out of it by a link, on the name as it is completed.
  await fs.writeFile(join(base, "away.zip"), "theirs");
  await fs.symlink(join(base, "away.zip"), join(designs, "out.opendesign.zip"));
  for (const to of [join(designs, "out"), join(designs, "out.opendesign.zip")]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    expect((await other.act("export", { document: id, to }))?.ok).toBe(false);
  }
  expect(await read(join(base, "away.zip"))).toBe("theirs");
  const inside = join(designs, "a.opendesign.zip");
  expect(await other.act("export", { document: id, to: inside })).toMatchObject({ ok: true });

  for (let made = 0; made <= MAX_TABS; made++) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, as a person makes them
    const created = await other.act("new", {});
    if (created?.ok !== true) throw new Error(`${made}: ${created?.message}`);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await other.act("leave", { document: created.document.id, discard: null });
  }
}, 60_000);

test("a cleanup counts what is open, saved or not", async () => {
  const { bytes, hash } = await image("image.png");
  await client.addImage(bytes);
  const path = await put("a", designWith([hash]));
  const { id } = await open(path);
  const bot = await agent();
  await call(bot, "create_page", { name: "Second", file: path });
  const kept = await client.act("delete-images", { hashes: [hash], forget: [] });
  expect(kept?.report.images.map((one) => one.hash)).toEqual([hash]);
  await client.act("leave", { document: id, discard: null });
  await fs.rm(path);
  const gone = await client.act("delete-images", { hashes: [hash], forget: [path] });
  expect(gone?.message).toStartWith("Deleted 1 image.");
});
