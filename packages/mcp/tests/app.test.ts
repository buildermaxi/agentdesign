import { afterEach, describe, expect, test } from "bun:test";
import { SCHEMA_VERSION } from "@opendesign/core";
import {
  type AppFile,
  buildGuide,
  checkFilePath,
  type DocumentHost,
  type FileFailureReason,
  fileFailure,
  type FileResult,
  type KnownFile,
  hostFailure,
  type OpenDocuments,
  SERVER_INSTRUCTIONS,
  type ToolError,
} from "../src/index.ts";
import {
  type Connection,
  connect,
  expectSchemaRefusal,
  failingHost,
  fakeApp,
  memoryFixture,
  openDocuments,
  output,
  toolError,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

async function connectTo(
  host: DocumentHost | OpenDocuments,
  app: ReturnType<typeof fakeApp>["app"],
) {
  const connection = await connect(host, { app });
  open.push(connection);
  return connection;
}

const FILE: AppFile = {
  path: "/work/Wallet.opendesign",
  document: "memory",
  lastSave: { ok: false, message: "disk full" },
};

/** Two pages, the first with two artboards and a node, and two tokens. */
function document() {
  const { session, host } = memoryFixture();
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  const home = run<{ pageId: string }>("createPage", { name: "Home" }).pageId;
  const board = run<{ nodeId: string }>("createArtboard", {
    pageId: home,
    name: "A",
    width: 10,
    height: 10,
  }).nodeId;
  const other = run<{ nodeId: string }>("createArtboard", {
    pageId: home,
    name: "B",
    width: 10,
    height: 10,
  }).nodeId;
  run("insertHtml", { parent: board, html: "<p>x</p>" });
  const empty = run<{ pageId: string }>("createPage", { name: "Empty" }).pageId;
  run("setToken", { name: "--a", type: "color", value: "red" });
  run("setToken", { name: "--b", type: "dimension", value: "8px" });
  return { host, home, empty, a: board, b: other };
}

/** `host` as the only open document, at `FILE`. */
const onFile = (host: DocumentHost) => openDocuments([{ host, file: FILE }]).documents;

describe("get_document_info", () => {
  const TABS = [{ path: "/work/Wallet.opendesign", name: "Wallet.opendesign", active: true }];

  test("the open file and its document: pages with their artboards, counts, schema, last save", async () => {
    const { host: inner, home, empty, a, b } = document();
    // Read in the opening the app says.
    const reads: unknown[] = [];
    const host: DocumentHost = {
      ...inner,
      read(options) {
        reads.push(options);
        return inner.read(options);
      },
    };
    const { call } = await connectTo(onFile(host), fakeApp().app);
    expect(output(await call("get_document_info"))).toEqual({
      appVersion: "1.2.3",
      tabs: TABS,
      document: {
        name: "Wallet.opendesign",
        path: "/work/Wallet.opendesign",
        schema: SCHEMA_VERSION,
        notesLength: 0,
        pageCount: 2,
        pages: [
          {
            id: home,
            name: "Home",
            artboardCount: 2,
            artboards: [
              { id: a, name: "A", x: 0, y: 0, width: 10, height: 10 },
              { id: b, name: "B", x: 90, y: 0, width: 10, height: 10 },
            ],
          },
          { id: empty, name: "Empty", artboardCount: 0, artboards: [] },
        ],
        fontCount: 0,
        fonts: [],
        tokenCount: 2,
        tokens: { types: { color: 1, dimension: 1 }, modeCount: 1, modes: ["default"] },
        nodeCount: 3,
        lastSave: { ok: false, message: "disk full" },
      },
    });
    expect(reads).toEqual([{ document: "memory" }]);
  });

  test("with no file open: the app's version, no tab and no document", async () => {
    const { call } = await connectTo(openDocuments([]).documents, fakeApp().app);
    expect(output(await call("get_document_info"))).toEqual({
      appVersion: "1.2.3",
      tabs: [],
      document: null,
    });
  });

  test("a renderer that does not answer is a host error", async () => {
    const { call } = await connectTo(onFile(failingHost("renderer-unavailable")), fakeApp().app);
    expect(toolError(await call("get_document_info"))).toMatchObject({
      kind: "host",
      reason: "renderer-unavailable",
    });
  });

  test("refuses other arguments", async () => {
    const { call } = await connectTo(memoryFixture().host, fakeApp().app);
    expectSchemaRefusal(await call("get_document_info", { path: "/a.opendesign" }));
  });
});

describe("open_file and create_file", () => {
  const TOOLS = [
    ["open_file", "open"],
    ["create_file", "create"],
  ] as const;

  test.each(TOOLS)("%s asks the app and returns the path it opened", async (tool, call) => {
    const { app, calls } = fakeApp((_call, path) => ({
      ok: true,
      path: path.replace("/link/", "/real/"),
    }));
    const connection = await connectTo(memoryFixture().host, app);
    expect(output(await connection.call(tool, { path: "/link/new.opendesign" }))).toEqual({
      path: "/real/new.opendesign",
      ...(tool === "create_file" ? { pageId: "page-1" } : {}),
    });
    expect(calls).toEqual([{ call, path: "/link/new.opendesign" }]);
  });

  test.each(TOOLS)(
    "%s needs no open document: it works from a host in either failure state",
    async (tool) => {
      for (const reason of ["no-document-open", "renderer-unavailable"] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one connection at a time
        const { call } = await connectTo(failingHost(reason), fakeApp().app);
        // oxlint-disable-next-line no-await-in-loop -- one connection at a time
        expect(output(await call(tool, { path: "/a.opendesign" }))).toMatchObject({
          path: "/a.opendesign",
        });
      }
    },
  );

  const BAD_PATHS = [
    "a.opendesign",
    "./a.opendesign",
    "~/a.opendesign",
    "/a.json",
    "/a.opendesign.bak",
    "/a.OPENDESIGN",
    "/folder/.opendesign",
    "/a.opendesign/",
    "",
  ];
  test.each(TOOLS)(
    "%s refuses a path that is not absolute or not a .opendesign file, before asking the app",
    async (tool) => {
      const { app, calls } = fakeApp();
      const { call } = await connectTo(memoryFixture().host, app);
      for (const path of BAD_PATHS) {
        // oxlint-disable-next-line no-await-in-loop -- one call at a time
        const error = toolError(await call(tool, { path }));
        const expected = checkFilePath(path);
        expect([path, error.kind, error.reason, error.message]).toEqual([
          path,
          "file",
          "invalid-path",
          expected?.message ?? "",
        ]);
      }
      expect(calls).toEqual([]);
    },
  );

  const FAILURES: [string, FileResult, ToolError["kind"]][] = [
    ["open_file", fileFailure("too-many-tabs", "50 open."), "file"],
    ["open_file", fileFailure("read-failed", "ENOENT"), "file"],
    ["open_file", fileFailure("invalid-file", "Not a document."), "file"],
    ["open_file", hostFailure("renderer-unavailable"), "host"],
    ["create_file", fileFailure("already-exists", "There."), "file"],
    ["create_file", fileFailure("write-failed", "EACCES"), "file"],
    ["create_file", fileFailure("too-many-tabs", "50 open."), "file"],
    ["create_file", hostFailure("renderer-unavailable"), "host"],
  ];
  test.each(FAILURES)("%s passes a `%o` failure on as a %s error", async (tool, failure, kind) => {
    const { call } = await connectTo(memoryFixture().host, fakeApp(() => failure).app);
    const { reason, message } = failure as { reason: FileFailureReason; message: string };
    expect(toolError(await call(tool, { path: "/a.opendesign" }))).toEqual({
      kind,
      reason,
      message,
    });
  });

  test("are listed with an app service only, with get_document_info", async () => {
    const plain = await connect(memoryFixture().host);
    open.push(plain);
    const names = (await plain.client.listTools()).tools.map((tool) => tool.name);
    for (const tool of ["get_document_info", "open_file", "create_file"]) {
      expect(names).not.toContain(tool);
    }
  });

  test.each(TOOLS)("%s refuses a path of another type, or more arguments", async (tool) => {
    const { app, calls } = fakeApp();
    const { call } = await connectTo(memoryFixture().host, app);
    expectSchemaRefusal(await call(tool, { path: 1 }));
    expectSchemaRefusal(await call(tool, { path: "/a.opendesign", overwrite: true }));
    if (tool === "open_file") expectSchemaRefusal(await call(tool, {}));
    expect(calls).toEqual([]);
  });

  test("create_file without a path creates as New does, under `name` when given", async () => {
    const { app, calls } = fakeApp();
    const { call } = await connectTo(failingHost("no-document-open"), app);
    expect(output(await call("create_file"))).toEqual({
      path: "/projects/Untitled.opendesign",
      pageId: "page-1",
    });
    expect(output(await call("create_file", { name: "Landing page" }))).toEqual({
      path: "/projects/Landing page.opendesign",
      pageId: "page-1",
    });
    expect(calls).toEqual([{ call: "createNew" }, { call: "createNew", name: "Landing page" }]);
  });

  test("create_file passes on why a file could not be created without a path", async () => {
    const taken = fileFailure("already-exists", "There.");
    const { call } = await connectTo(memoryFixture().host, fakeApp(() => taken).app);
    expect(toolError(await call("create_file", { name: "Taken" }))).toEqual({
      kind: "file",
      reason: "already-exists",
      message: "There.",
    });
  });

  test("create_file refuses a name no file can have, and a name with a path", async () => {
    const { app, calls } = fakeApp();
    const { call } = await connectTo(memoryFixture().host, app);
    for (const name of ["", " a", "../a", "a/b", "/a", ".a", "a.", "a:b", "x".repeat(201)]) {
      // oxlint-disable-next-line no-await-in-loop -- one call at a time
      expect([name, toolError(await call("create_file", { name })).reason]).toEqual([
        name,
        "invalid-name",
      ]);
    }
    expectSchemaRefusal(await call("create_file", { path: "/a.opendesign", name: "a" }));
    expect(calls).toEqual([]);
  });
});

const knownFile = (name: string, modified: string | null, pages: number | null = 1): KnownFile => ({
  path: `/work/${name}.opendesign`,
  name,
  modified,
  pages,
  missing: modified === null,
});

describe("list_files", () => {
  /** Three files of the projects folder and one known elsewhere, one of them deleted. */
  const KNOWN: KnownFile[] = [
    knownFile("Wallet", "2026-12-10T10:00:00.000Z", 3),
    knownFile("Change — convertisseur", "2026-12-14T09:00:00.000Z", 2),
    { ...knownFile("Gone", null, null), path: "/elsewhere/Gone.opendesign" },
    knownFile("Change logo", "2026-12-12T10:00:00.000Z"),
    knownFile("Broken", "2026-12-11T10:00:00.000Z", null),
  ];

  async function listing(known: readonly KnownFile[] = KNOWN) {
    const { app, calls } = fakeApp(undefined, known);
    const connection = await connectTo(failingHost("no-document-open"), app);
    const list = async (args: Record<string, unknown> = {}) =>
      output<{ files: KnownFile[]; total: number; nextCursor?: string }>(
        await connection.call("list_files", args),
      );
    return { ...connection, list, calls };
  }

  test("lists every file the app knows, the latest changed first, missing ones last, with no document open", async () => {
    const { list } = await listing();
    expect(await list()).toEqual({
      files: [KNOWN[1], KNOWN[3], KNOWN[4], KNOWN[0], KNOWN[2]] as KnownFile[],
      total: 5,
    });
  });

  test("`query` keeps the files whose name holds it, case ignored", async () => {
    const { list } = await listing();
    const found = await list({ query: "CHANGE" });
    expect(found.files.map((known) => known.name)).toEqual([
      "Change — convertisseur",
      "Change logo",
    ]);
    expect(found.total).toBe(2);
    expect(await list({ query: "nothing" })).toEqual({ files: [], total: 0 });
  });

  test("pages with `limit` and `nextCursor`, every file once, until no cursor is left", async () => {
    const { list } = await listing();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      // oxlint-disable-next-line no-await-in-loop -- each page needs the previous cursor
      const got = await list(cursor === undefined ? { limit: 2 } : { limit: 2, cursor });
      expect(got.total).toBe(5);
      seen.push(...got.files.map((known) => known.name));
      cursor = got.nextCursor;
      if (cursor === undefined) break;
    }
    expect(seen).toEqual(["Change — convertisseur", "Change logo", "Broken", "Wallet", "Gone"]);
  });

  test("a cursor stays right when files come and go between calls", async () => {
    const first = await listing();
    const { nextCursor } = await first.list({ limit: 2 });
    expect(nextCursor).toEqual(expect.any(String));
    // "Change logo", the last one returned, was deleted; a newer file appeared.
    const changed = [
      ...KNOWN.filter((known) => known.name !== "Change logo"),
      knownFile("Newest", "2026-12-14T12:00:00.000Z"),
    ];
    const second = await listing(changed);
    const rest = await second.list({ cursor: nextCursor });
    expect(rest.files.map((known) => known.name)).toEqual(["Broken", "Wallet", "Gone"]);
  });

  test("refuses a cursor it did not give, a limit out of range and unknown arguments", async () => {
    const { call, calls } = await listing();
    for (const cursor of ["nope", Buffer.from("[1,2]").toString("base64url"), ""]) {
      // oxlint-disable-next-line no-await-in-loop -- one call at a time
      expect(toolError(await call("list_files", { cursor }))).toMatchObject({
        kind: "read",
        reason: "invalid-cursor",
      });
    }
    expectSchemaRefusal(await call("list_files", { limit: 0 }));
    expectSchemaRefusal(await call("list_files", { limit: 201 }));
    expectSchemaRefusal(await call("list_files", { limit: 1.5 }));
    expectSchemaRefusal(await call("list_files", { query: 1 }));
    expectSchemaRefusal(await call("list_files", { path: "/work" }));
    expect(calls).toEqual([]);
  });

  test("is in the guide and the server's instructions", () => {
    expect(buildGuide()).toContain("list_files");
    expect(SERVER_INSTRUCTIONS).toContain("list_files");
  });

  test("is read-only, and listed with an app service only", async () => {
    const { client } = await listing();
    const tool = (await client.listTools()).tools.find((listed) => listed.name === "list_files");
    expect(tool?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const plain = await connect(memoryFixture().host);
    open.push(plain);
    const names = (await plain.client.listTools()).tools.map((listed) => listed.name);
    expect(names).not.toContain("list_files");
  });
});
