// The views of `agentdesign serve` over real sockets (#265): who gets in, what each may read, and the
// same document at both ends. What the messages do is in `sync-hub.test.ts`; the build on Node, in
// `smoke/sync.ts`.

import {
  createSyncClient,
  fontPath,
  hostListPath,
  imagePath,
  libraryImagePath,
  MAX_SYNC_MESSAGE_LENGTH,
  missingImagesPath,
  readLibraryReport,
  readProjectsReport,
  SCHEMA_VERSION,
  serializeDocument,
  snapshotPath,
  SYNC_SOCKET_PATH,
  type SyncClient,
  type SyncScope,
  thumbnailPath,
} from "@opendesign/core";
import type { CaptureRequest } from "@opendesign/mcp";
import { type Agent, connectAgent } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChromiumRenderer } from "../src/chromium.ts";
import { FONT_INDEX_FILE, FONT_INDEX_VERSION } from "../src/font-cache.ts";
import { openImageLibrary } from "../src/image-library.ts";
import { type RunningService, serve } from "../src/serve.ts";
import { socketTransport, until } from "./sync-sockets.ts";

let captured: CaptureRequest[];
const PNG = new Uint8Array([1, 2, 3]);
const renderer: ChromiumRenderer = {
  async capture(request) {
    captured.push(request);
    return { ok: true, bytes: PNG, type: "image/png", width: 1, height: 1, scale: 1 };
  },
  measure: async () => ({ ok: true, elements: [] }),
  accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
  print: async () => ({ ok: true, bytes: new Uint8Array(), pages: [] }),
  close: async () => undefined,
};
const PHOTO = join(import.meta.dir, "../../core/tests/fixtures/images/photo.png");

let base: string;
let service: RunningService;
let origin: string;
let agent: Agent;
let file: string;
let ids: { pageId: string; board: string };
let clients: SyncClient[];

async function start(port = 0): Promise<void> {
  const started = await serve({
    folder: join(base, "designs"),
    port,
    renderer,
    assets: join(base, "assets"),
    fonts: join(base, "fonts"),
    page: join(base, "page"),
  });
  if (!started.ok) throw new Error(started.message);
  service = started;
  ({ origin } = new URL(service.url));
  agent = await connectAgent(service.url, "tester");
}
const call = async (tool: string, args: Record<string, unknown> = {}) => {
  const result = await agent.call(tool, args);
  if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent as Record<string, string>;
};

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-sync-")));
  await fs.mkdir(join(base, "designs"));
  await fs.mkdir(join(base, "page"));
  await fs.writeFile(join(base, "page/index.html"), "<!doctype html>The page");
  await fs.writeFile(join(base, "page/renderer.js"), "script");
  await fs.writeFile(join(base, "page/renderer.css"), "style");
  await fs.writeFile(join(base, "page/renderer.woff2"), "font");
  await fs.writeFile(join(base, "page/secret.txt"), "not handed out");
  captured = [];
  clients = [];
  await start();
  file = join(base, "designs/card.opendesign");
  const { pageId = "" } = await call("create_file", { path: file });
  const size = { width: 90, height: 90 };
  const { nodeId: board = "" } = await call("create_artboard", { pageId, name: "B", ...size });
  ids = { pageId, board };
});
afterEach(async () => {
  for (const client of clients) client.close();
  await agent.close();
  await service.close();
  await fs.rm(base, { recursive: true, force: true });
});

function connect(path = file): SyncClient {
  const client = createSyncClient({
    transport: socketTransport(origin),
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
    document: { path },
    features: ["write", "presence"],
  });
  clients.push(client);
  return client;
}
const live = (client: SyncClient) => until(() => client.status.state === "live");
const scopeOf = (client: SyncClient): SyncScope => {
  if (client.scope === null) throw new Error("Not connected.");
  return client.scope;
};

test("a view follows an agent, writes beside it, and holds what the file does", async () => {
  const client = connect();
  await live(client);
  await call("rename_page", { pageId: ids.pageId, name: "By the agent" });
  await until(() => client.document?.pages[ids.pageId]?.name === "By the agent");
  const made = await client.execute("createArtboard", {
    pageId: ids.pageId,
    name: "By a person",
    width: 10,
    height: 10,
  });
  expect(made).toMatchObject({ ok: true, revision: client.revision });
  const { matches } = (await call("find_nodes", { name: "By a person" })) as never as {
    matches: unknown[];
  };
  expect(matches).toHaveLength(1);
  client.select([ids.board]);
  await until(async () => JSON.stringify(await call("get_selection")).includes(ids.board));
  expect(client.document && serializeDocument(client.document)).toBe(
    await fs.readFile(file, "utf8"),
  );
});

test("the server stops and starts again: the view comes back by itself, on the same file", async () => {
  const client = connect();
  await live(client);
  const former = scopeOf(client);
  const { port } = new URL(origin);
  await agent.close();
  await service.close();
  await until(() => client.status.state === "connecting");
  const offline = client.execute("renamePage", { pageId: ids.pageId, name: "Offline" });
  await start(Number(port));
  await until(() => client.status.state === "live");
  expect(scopeOf(client).environment).not.toBe(former.environment);
  expect(await offline).toMatchObject({ reason: "expired-generation" });
  expect(client.drafts).toHaveLength(1);
  expect(await client.execute("renamePage", { pageId: ids.pageId, name: "Again" })).toMatchObject({
    ok: true,
  });
  expect(await fs.readFile(file, "utf8")).toContain("Again");
});

test("a path outside the folder is refused, as for an agent", async () => {
  await fs.writeFile(join(base, "theirs.opendesign"), await fs.readFile(file));
  const client = connect(join(base, "designs/../theirs.opendesign"));
  await until(() => client.status.state === "failed");
  expect(client.status).toMatchObject({ reason: "cannot-open" });
});

const hash = (added: unknown) => /[0-9a-f]{64}/.exec(JSON.stringify(added))?.[0] ?? "";
const get = async (path: string, init?: RequestInit) => {
  const response = await fetch(origin + path, init);
  return { status: response.status, headers: response.headers, body: await response.bytes() };
};

test("a resource is given to a view of its document only, and an image only when it is used", async () => {
  const bytes = await fs.readFile(PHOTO);
  const library = await openImageLibrary(join(base, "assets"));
  const [used, unused] = [
    await library.add(bytes),
    await library.add(await fs.readFile(join(PHOTO, "../image.png"))),
  ];
  await library.settled();
  await call("insert_html", {
    parent: ids.board,
    // The second is only written about.
    html: `<img src="asset://${hash(used)}" alt=""><p>asset://${hash(unused)}</p>`,
  });
  const client = connect();
  await live(client);
  const scope = scopeOf(client);
  const image = await get(imagePath(scope, hash(used)));
  expect([image.status, image.headers.get("content-type")]).toEqual([200, "image/png"]);
  expect(image.body).toEqual(new Uint8Array(bytes));
  expect((await get(snapshotPath(scope))).status).toBe(200);

  const status = async (path: string, init?: RequestInit) => (await get(path, init)).status;
  expect(hash(unused)).toHaveLength(64);
  expect(await status(imagePath(scope, hash(unused)))).toBe(404);
  expect(await status(imagePath(scope, "0d".repeat(32)))).toBe(404);
  expect((await get(missingImagesPath(scope))).body).toEqual(new Uint8Array(Buffer.from("[]")));
  for (const other of [
    { ...scope, view: "someone" },
    { ...scope, document: "another" },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one request after the other
    expect(await status(snapshotPath(other))).toBe(403);
    // oxlint-disable-next-line no-await-in-loop -- one request after the other
    expect(await status(imagePath(other, hash(used)))).toBe(403);
  }
  expect(await status(snapshotPath({ ...scope, generation: scope.generation + 1 }))).toBe(409);
  expect(await status("/sync")).toBe(404);
  expect(await status(snapshotPath(scope).replace("?", "/../../x?"))).toBe(404);
  expect(await status(snapshotPath(scope), { method: "POST" })).toBe(405);
  // As the MCP endpoint: no page of another site reads it.
  expect(await status(snapshotPath(scope), { headers: { origin: "https://evil.example" } })).toBe(
    403,
  );

  // Deleted from the library: the view is told which.
  await fs.rm(join(base, "assets", hash(used)));
  const missing = await get(missingImagesPath(scope));
  expect(JSON.parse(new TextDecoder().decode(missing.body))).toEqual([hash(used)]);

  // The view gone, so is what it could read.
  client.close();
  await until(async () => (await status(snapshotPath(scope))) === 403);
});

/** How a socket opened with `headers` ends: `opened`, or not. */
function tried(path: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve) => {
    const url = origin.replace("http", "ws") + path;
    const socket = new WebSocket(url, { headers } as never);
    socket.addEventListener("open", () => {
      resolve("opened");
      socket.close();
    });
    socket.addEventListener("close", () => resolve("refused"));
  });
}

test("an image just added is given while the change that shows it is still being saved", async () => {
  const library = await openImageLibrary(join(base, "assets"));
  const names = ["photo.png", "image.png"];
  const files = await Promise.all(names.map((name) => fs.readFile(join(PHOTO, "..", name))));
  const images = await Promise.all(files.map((bytes) => library.add(bytes)));
  await library.settled();
  const client = connect();
  await live(client);
  const scope = scopeOf(client);
  const statuses: number[] = [];
  for (const image of images) {
    const added = client.execute("createNode", {
      parent: ids.board,
      type: "Image",
      tag: "img",
      src: `asset://${hash(image)}`,
    });
    // As the page does: it shows the change before its answer. The second finds what is known of the
    // images as of the first.
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    statuses.push((await get(imagePath(scope, hash(image)))).status);
    // oxlint-disable-next-line no-await-in-loop -- as above
    expect(await added).toMatchObject({ ok: true });
    // oxlint-disable-next-line no-await-in-loop -- as above
    expect((await get(imagePath(scope, hash(image)))).status).toBe(200);
  }
  expect(statuses).toEqual([200, 200]);
});

test("an image asked for before the change that adds it came is given once it does", async () => {
  const library = await openImageLibrary(join(base, "assets"));
  const image = hash(await library.add(await fs.readFile(PHOTO)));
  await library.settled();
  const client = connect();
  await live(client);
  const scope = scopeOf(client);
  // Two connections, whose order nothing keeps.
  const asked = get(imagePath(scope, image));
  await Bun.sleep(60);
  const node = { parent: ids.board, type: "Image", tag: "img", src: `asset://${image}` };
  expect(await client.execute("createNode", node)).toMatchObject({ ok: true });
  expect((await asked).status).toBe(200);
  // The same for one that never comes: refused in the end.
  expect((await get(imagePath(scope, "0d".repeat(32)))).status).toBe(404);
});

test("a socket from another site, for another host or elsewhere does not open", async () => {
  expect(await tried(SYNC_SOCKET_PATH)).toBe("opened");
  expect(await tried(SYNC_SOCKET_PATH, { origin: "https://evil.example" })).toBe("refused");
  expect(await tried(SYNC_SOCKET_PATH, { host: "evil.example" })).toBe("refused");
  expect(await tried("/sync/other")).toBe("refused");
  expect(await tried("/mcp")).toBe("refused");
  // The server goes on.
  await call("get_tree");
});

test("a message that is no text, or longer than allowed, ends its socket alone", async () => {
  const client = connect();
  await live(client);
  for (const message of [new Uint8Array(4), "x".repeat(3 * MAX_SYNC_MESSAGE_LENGTH + 1)]) {
    const socket = new WebSocket(origin.replace("http", "ws") + SYNC_SOCKET_PATH);
    const ended = new Promise((resolve) => socket.addEventListener("close", resolve));
    socket.addEventListener("open", () => socket.send(message as never));
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await ended;
  }
  // The client never sends one: the change is refused here, and kept.
  const long = "x".repeat(MAX_SYNC_MESSAGE_LENGTH);
  expect(await client.execute("renamePage", { pageId: ids.pageId, name: long })).toMatchObject({
    reason: "too-large",
  });
  expect(client.status.state).toBe("live");
});

/** The messages a socket gets once it sent `texts`, one after each answer. */
function said(headers: Record<string, string>, texts: (heard: never[]) => string | null) {
  return new Promise<Record<string, unknown>[]>((resolve) => {
    const heard: Record<string, unknown>[] = [];
    const url = origin.replace("http", "ws") + SYNC_SOCKET_PATH;
    const socket = new WebSocket(url, { headers } as never);
    const next = () => {
      const text = texts(heard as never[]);
      if (text === null) socket.close();
      else if (text !== "") socket.send(text);
    };
    socket.addEventListener("open", next);
    socket.addEventListener("message", ({ data }) => {
      heard.push(JSON.parse(String(data)));
      next();
    });
    socket.addEventListener("close", () => resolve(heard));
  });
}

test("the page of this server writes as a program of this machine does", async () => {
  const hello = {
    type: "hello",
    protocols: [2],
    schema: SCHEMA_VERSION,
    features: ["write", "presence"],
    environment: null,
    document: { id: null, path: file },
    resume: null,
    focused: true,
    editing: true,
  };
  for (const headers of [{ origin }, {} as Record<string, string>]) {
    const name = `By ${headers.origin ?? "a program"}`;
    const operation = { kind: "command", name: "renamePage", input: { pageId: ids.pageId, name } };
    let asked = false;
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    const heard = await said(headers, (so: Record<string, unknown>[]) => {
      if (so.length === 0) return JSON.stringify(hello);
      const { generation, revision } = so[0] as { generation: number; revision: number };
      if (so.at(-1)?.type === "result") return null;
      if (asked || so.at(-1)?.type !== "editor") return "";
      asked = true;
      return JSON.stringify({ type: "operation", generation, n: 1, base: revision, operation });
    });
    expect(heard[0]).toMatchObject({ type: "welcome", features: ["write", "presence"] });
    expect(heard.find(({ type }) => type === "editor")).toEqual({ type: "editor", who: "self" });
    expect(heard.at(-1)).toMatchObject({ type: "result", outcome: { ok: true } });
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    expect(await fs.readFile(file, "utf8")).toContain(name);
  }
});

test("the page is given with a policy that lets it reach the views and nothing else", async () => {
  const page = await get("/");
  expect(new TextDecoder().decode(page.body)).toBe("<!doctype html>The page");
  const host = new URL(origin).host;
  const policy = page.headers.get("content-security-policy") ?? "";
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain(`connect-src http://${host}/sync/ ws://${host}/sync/;`);
  expect(policy).toContain(`img-src http://${host}/sync/ data:;`);
  expect(policy).toContain(`font-src http://${host}/renderer.woff2 http://${host}/sync/;`);
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).not.toMatch(/\*|https?:(?!\/\/127)|unsafe-eval|script-src[^;]*unsafe/);
  expect((await get("/renderer.js")).headers.get("content-type")).toContain("text/javascript");
  const font = await get("/renderer.woff2");
  expect(font.headers.get("content-type")).toBe("font/woff2");
  expect(new TextDecoder().decode(font.body)).toBe("font");
  for (const path of ["/secret.txt", "/../page/secret.txt", "/index.html", "/page"]) {
    // oxlint-disable-next-line no-await-in-loop -- one request after the other
    expect([path, (await get(path)).status]).toEqual([path, 404]);
  }
  // It cannot reach the MCP, which writes.
  const post = { method: "POST", headers: { origin }, body: "{}" };
  expect((await get("/mcp", post)).status).toBe(403);
});

test("another site cannot load what the page can, even with no `Origin`", async () => {
  for (const path of ["files", "fonts", "library"].map((list) => `/sync/${list}`)) {
    for (const site of ["cross-site", "same-site"]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after the other
      expect((await get(path, { headers: { "sec-fetch-site": site } })).status).toBe(403);
    }
    // oxlint-disable-next-line no-await-in-loop -- one request after the other
    const own = await get(path, { headers: { "sec-fetch-site": "same-origin" } });
    expect([own.status, own.headers.get("cross-origin-resource-policy")]).toEqual([
      200,
      "same-origin",
    ]);
  }
});

const listOf = async (list: "files" | "fonts" | "library"): Promise<unknown> =>
  JSON.parse(new TextDecoder().decode((await get(hostListPath(list))).body));

test("the designs are listed with a thumbnail each, rendered once when it is asked", async () => {
  await call("create_file", { path: join(base, "designs/empty.opendesign") });
  await fs.writeFile(join(base, "designs/broken.opendesign"), "not a design");
  const report = readProjectsReport(await listOf("files"));
  expect(report?.folder).toBe(join(base, "designs"));
  const byName = new Map(report?.projects.map((project) => [project.name, project]));
  expect([...byName.keys()].toSorted()).toEqual(["broken", "card", "empty"]);
  expect(byName.get("empty")).toMatchObject({ pages: 1, empty: true, thumbnail: null });
  expect(byName.get("broken")).toMatchObject({ pages: null, empty: false, thumbnail: null });
  const { thumbnail } = byName.get("card") ?? {};
  expect(captured).toHaveLength(0);
  const path = thumbnailPath(thumbnail ?? "");
  const shown = await Promise.all([get(path), get(path)]);
  expect(shown.map(({ status, body }) => [status, body])).toEqual([
    [200, PNG],
    [200, PNG],
  ]);
  expect((await get(path)).status).toBe(200);
  expect(captured).toHaveLength(1);
  expect(captured[0]).toMatchObject({ nodeId: ids.board, maxSize: 480 });

  // Changed: the file has another thumbnail, and nothing is told of the one before.
  await call("rename_page", { pageId: ids.pageId, name: "Changed" });
  const next = readProjectsReport(await listOf("files"))?.projects.find(
    ({ name }) => name === "card",
  );
  expect(next?.thumbnail).not.toBe(thumbnail);
  expect((await get(thumbnailPath("0d".repeat(32)))).status).toBe(404);
});

test("an image is listed and given only when a design of the folder uses it", async () => {
  const library = await openImageLibrary(join(base, "assets"));
  const used = hash(await library.add(await fs.readFile(PHOTO)));
  const other = hash(await library.add(await fs.readFile(join(PHOTO, "../image.png"))));
  await library.settled();
  expect((await get(libraryImagePath(used))).status).toBe(404);
  const { nodeIds } = await call("insert_html", {
    parent: ids.board,
    html: `<div style="background-image: url(asset://${used})"></div>`,
  });
  const report = readLibraryReport(await listOf("library"));
  expect(report?.images).toMatchObject([{ hash: used, usedBy: [file] }]);
  expect(report?.unused).toEqual([]);
  expect((await get(libraryImagePath(used))).status).toBe(200);
  expect((await get(libraryImagePath(other))).status).toBe(404);
  // The design uses it no more: nothing has listed the folder since.
  await call("delete_nodes", { nodeIds });
  expect((await get(libraryImagePath(used))).status).toBe(404);
});

test("a design moved keeps its thumbnail and images, one taken away gives none", async () => {
  const library = await openImageLibrary(join(base, "assets"));
  const used = hash(await library.add(await fs.readFile(PHOTO)));
  await library.settled();
  await call("insert_html", { parent: ids.board, html: `<img src="asset://${used}">` });
  // Another server's, so that no document is open here.
  const text = await fs.readFile(file, "utf8");
  await agent.close();
  await service.close();
  await start();
  const shown = readProjectsReport(await listOf("files"))?.projects[0]?.thumbnail ?? "";
  const status = async () => [
    (await get(thumbnailPath(shown))).status,
    (await get(libraryImagePath(used))).status,
  ];
  expect(await status()).toEqual([200, 200]);
  const moved = join(base, "designs/moved.opendesign");
  await fs.rename(file, moved);
  expect(await status()).toEqual([200, 200]);
  await fs.rename(moved, join(base, "away.opendesign"));
  expect(await status()).toEqual([404, 404]);
  await fs.writeFile(file, text);
  expect(await status()).toEqual([200, 200]);
  expect(captured).toHaveLength(1);
});

test("the downloaded fonts are listed, and their files given", async () => {
  expect(await listOf("fonts")).toEqual([]);
  const bytes = new TextEncoder().encode("a font file");
  const font = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  await fs.mkdir(join(base, "fonts"), { recursive: true });
  await fs.writeFile(join(base, "fonts", font), bytes);
  const face = { weight: 700, style: "italic" };
  const families = [{ family: "Lora", faces: [{ ...face, hash: font, type: "font/ttf" }] }];
  await fs.writeFile(
    join(base, "fonts", FONT_INDEX_FILE),
    JSON.stringify({ version: FONT_INDEX_VERSION, families }),
  );
  expect(await listOf("fonts")).toEqual([{ family: "Lora", ...face, src: `font://${font}` }]);
  expect((await get(fontPath(font))).body).toEqual(bytes);
  expect((await get(fontPath("0d".repeat(32)))).status).toBe(404);
});
