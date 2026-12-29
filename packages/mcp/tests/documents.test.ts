import { createDocument, createSession, type Document } from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryAssetStore,
  createMemoryFontService,
  createTransactions,
  type DocumentHost,
  hostFailure,
  ID_ARGUMENTS,
  type OpenDocument,
  TOOLS,
} from "../src/index.ts";
import {
  type Connection,
  connect,
  fakeApp,
  fakeRenderer,
  memoryFixture,
  openDocuments,
  output,
  toolError,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

const A = "/work/A.opendesign";
const B = "/work/B.opendesign";
const C = "/work/C.opendesign";

/** A document with one page and one artboard, its IDs ending with `suffix`. */
function sample(suffix: string): { document: Document; page: string; artboard: string } {
  const session = createSession({ document: createDocument(), sessionSuffix: suffix });
  const author = { kind: "human" } as const;
  const page = session.execute("createPage", { name: `Page ${suffix}` }, { author, time: 1 });
  if (!page.ok) throw new Error("no page");
  const pageId = page.output.pageId;
  const artboard = session.execute(
    "createArtboard",
    { pageId, name: `Board ${suffix}`, width: 100, height: 100 },
    { author, time: 2 },
  );
  if (!artboard.ok) throw new Error("no artboard");
  return { document: session.document, page: pageId, artboard: artboard.output.nodeId };
}

/** Every argument a tool's JSON schema names, those inside a list or an object included. */
function argumentNames(schema: unknown): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const { properties = {}, items } = schema as { properties?: object; items?: unknown };
  const inner = [...Object.values(properties), items].flatMap(argumentNames);
  return Object.keys(properties).concat(inner);
}

/** What every tool says of unknown IDs, after naming them (#198). */
const hint =
  "An unknown ID was deleted, never existed or belongs to another document: get_tree and " +
  "find_nodes give the IDs of this one.";
/** What is said of IDs of document `path`, open beside the one reached. */
const there = (ids: string, path: string) =>
  `${ids} in \`${path}\`, also open: check it there, then make another call for it, with that \`file\`.`;

/** An update of `set_node_props`. */
const rename = (nodeId: string) => ({ nodeId, name: "Renamed" });

/** Documents open side by side, and a client connected to them. `wrap` replaces a host. */
async function opened(
  files: { path: string; document: Document }[],
  wrap: (path: string, host: DocumentHost) => DocumentHost = (_path, host) => host,
) {
  const fixtures = files.map(({ path, document }) => {
    const { session, host, canvas } = memoryFixture(document);
    return { path, session, canvas, host: wrap(path, host) };
  });
  const given = openDocuments(
    fixtures.map(({ path, host }) => ({ host, file: { path, document: path, lastSave: null } })),
  );
  let id = 0;
  const transactions = createTransactions({ newId: () => `t${++id}` });
  const connection = await connect(given.documents, {
    transactions,
    app: fakeApp().app,
    assets: createMemoryAssetStore().store,
    renderer: fakeRenderer().renderer,
    fonts: createMemoryFontService([]),
  });
  open.push(connection);
  const pages = (index: number) =>
    Object.values(fixtures[index]?.session.document.pages ?? {}).map((page) => page.name);
  return { ...given, ...connection, fixtures, pages, transactions };
}

async function three(wrap?: (path: string, host: DocumentHost) => DocumentHost) {
  const a = sample("a");
  const b = sample("b");
  const c = sample("c");
  const on = await opened(
    [
      { path: A, document: a.document },
      { path: B, document: b.document },
      { path: C, document: c.document },
    ],
    wrap,
  );
  return { ...on, a, b, c };
}

describe("which document a call reaches", () => {
  test("`file` decides, and leaves the others as they are", async () => {
    const { call, pages } = await three();
    expect(output(await call("create_page", { name: "New", file: B }))).not.toHaveProperty("file");
    expect([pages(0), pages(1), pages(2)]).toEqual([["Page a"], ["Page b", "New"], ["Page c"]]);
  });

  test("`file` may be a link to the open file", async () => {
    const { call, pages } = await three();
    output(await call("create_page", { name: "New", file: "/link/B.opendesign" }));
    expect(pages(1)).toEqual(["Page b", "New"]);
  });

  test("a `file` that is not open, or no absolute path, is refused", async () => {
    const { call, pages } = await three();
    const other = "/work/Other.opendesign";
    expect(toolError(await call("create_page", { name: "New", file: other }))).toMatchObject({
      kind: "file",
      reason: "file-not-open",
      files: [A, B, C],
    });
    expect(toolError(await call("get_tree", { file: "B.opendesign" }))).toMatchObject({
      kind: "file",
      reason: "invalid-path",
    });
    expect(pages(0)).toEqual(["Page a"]);
  });

  test("a file renamed while open is reached by its old path too, until another is there", async () => {
    const { call, pages, all } = await three();
    const begun = output<{ transactionId: string }>(await call("begin_transaction", { file: B }));
    const [first, renamed] = all as [OpenDocument, OpenDocument];
    renamed.path = "/work/Renamed.opendesign";
    renamed.formerPaths = [B];
    output(await call("get_tree", { file: B, transactionId: begun.transactionId }));
    output(await call("rollback_transaction", { transactionId: begun.transactionId }));
    output(await call("create_page", { name: "Old path", file: B }));
    output(await call("create_page", { name: "New path", file: renamed.path }));
    expect(pages(1)).toEqual(["Page b", "Old path", "New path"]);
    // Another document is at the old path now: the path is its own.
    first.path = B;
    output(await call("create_page", { name: "Other", file: B }));
    expect([pages(0), pages(1)]).toEqual([
      ["Page a", "Other"],
      ["Page b", "Old path", "New path"],
    ]);
    const { transactionId } = output<{ transactionId: string }>(
      await call("begin_transaction", { file: "/work/Renamed.opendesign" }),
    );
    expect(toolError(await call("get_tree", { file: B, transactionId }))).toMatchObject({
      reason: "file-mismatch",
    });
  });

  test("a path two open files had is refused, whatever the order of the tabs", async () => {
    const { call, pages, all } = await three();
    const old = "/work/Untitled.opendesign";
    const [first, second] = all as [OpenDocument, OpenDocument];
    first.path = old;
    const { transactionId } = output<{ transactionId: string }>(
      await call("begin_transaction", { file: old }),
    );
    first.path = A;
    first.formerPaths = [old];
    second.formerPaths = [old];
    expect(toolError(await call("create_page", { name: "New", file: old }))).toMatchObject({
      reason: "file-not-open",
      files: [A, B],
    });
    expect([pages(0), pages(1)]).toEqual([["Page a"], ["Page b"]]);
    // A transaction says which of them it is.
    output(await call("get_tree", { file: old, transactionId }));
  });

  test("a file opened through a link is reached by the path it was given, whatever its name", async () => {
    const data = "/work/design.data";
    const { call, pages } = await opened([
      { path: data, document: sample("a").document },
      { path: B, document: sample("b").document },
    ]);
    output(await call("create_page", { name: "New", file: data }));
    expect(pages(0)).toEqual(["Page a", "New"]);
    output(await call("begin_transaction", { file: data }));
    output(await call("get_tree", { transactionId: "t1", file: data }));
    // Opening asks for a design's name still.
    expect(toolError(await call("open_file", { path: data }))).toMatchObject({
      reason: "invalid-path",
    });
  });

  test("get_document_info fails when its document closes while it reads", async () => {
    const on = await three();
    const target = on.documents.list()[0]!;
    target.file = async () => null;
    target.host.current = async () => hostFailure("no-document-open");
    for (const args of [{ file: A }, {}]) {
      // oxlint-disable-next-line no-await-in-loop -- two calls, one after the other
      expect(toolError(await on.call("get_document_info", args))).toMatchObject({
        kind: "host",
        reason: "no-document-open",
      });
    }
  });

  test("with no `file`, the call's IDs decide, and a write says which file it changed", async () => {
    const { call, fixtures, state, b } = await three();
    state.active = 2;
    const renamed = output(await call("rename_page", { pageId: b.page, name: "Renamed" }));
    expect(renamed["file"]).toBe(B);
    expect(fixtures[1]?.session.document.pages[b.page]?.name).toBe("Renamed");
    const deleted = output(await call("delete_nodes", { nodeIds: [b.artboard] }));
    expect(deleted["file"]).toBe(B);
    expect(fixtures[1]?.session.document.nodes[b.artboard]).toBeUndefined();
  });

  test("with no `file` and no ID: the only one open, else refused, whatever tab is shown", async () => {
    const { call, state, all, pages } = await three();
    expect(toolError(await call("create_page", { name: "New" }))).toMatchObject({
      kind: "file",
      reason: "file-required",
      files: [A, B, C],
    });
    expect(toolError(await call("get_tree"))).toMatchObject({ reason: "file-required" });
    expect([pages(0), pages(1), pages(2)]).toEqual([["Page a"], ["Page b"], ["Page c"]]);
    state.open = all.slice(1, 2);
    expect(output(await call("create_page", { name: "New" }))["file"]).toBe(B);
    expect(pages(1)).toEqual(["Page b", "New"]);
  });

  test("IDs that no open document holds, or of two documents, are refused", async () => {
    const { call, fixtures, a, b } = await three();
    expect(toolError(await call("delete_nodes", { nodeIds: ["gone"] }))).toMatchObject({
      reason: "file-required",
      files: [A, B, C],
    });
    const both = { nodeIds: [a.artboard, b.artboard] };
    expect(toolError(await call("delete_nodes", both))).toMatchObject({
      reason: "file-required",
      files: [A, B],
    });
    expect(fixtures[0]?.session.document.nodes[a.artboard]).toBeDefined();
    expect(fixtures[1]?.session.document.nodes[b.artboard]).toBeDefined();
  });

  test("a checkpoint reaches the document it was set on (#201)", async () => {
    const { call, pages } = await three();
    expect(toolError(await call("checkpoint", { name: "x" }))).toMatchObject({
      kind: "file",
      reason: "file-required",
    });
    const { checkpointId } = output<{ checkpointId: string }>(
      await call("checkpoint", { name: "Start", file: B }),
    );
    output(await call("create_page", { name: "New", file: A }));
    output(await call("create_page", { name: "New", file: B }));
    expect(output(await call("undo_my_changes", { to: checkpointId }))).toMatchObject({
      entries: 1,
      file: B,
    });
    expect([pages(0), pages(1)]).toEqual([["Page a", "New"], ["Page b"]]);
    // On another document, it is none.
    expect(toolError(await call("undo_my_changes", { to: checkpointId, file: A }))).toMatchObject({
      kind: "undo",
      reason: "unknown-checkpoint",
    });
    expect(pages(0)).toEqual(["Page a", "New"]);
    // One no open document has any more: told where to look for those left.
    const gone = toolError(await call("undo_my_changes", { to: "checkpoint-9-b" }));
    expect(gone).toMatchObject({ kind: "file", reason: "file-required" });
    expect(gone.message).toContain("list_checkpoints");
  });

  test("IDs one document holds in part reach it: the tool names the unknown one", async () => {
    const { call, fixtures, a } = await three();
    const error = toolError(await call("delete_nodes", { nodeIds: [a.artboard, "gone"] }));
    expect(error.kind).not.toBe("file");
    expect(JSON.stringify(error)).toContain("gone");
    expect(fixtures[0]?.session.document.nodes[a.artboard]).toBeDefined();
  });

  test("a copied file keeps its IDs: they tell nothing, so the call is refused", async () => {
    const a = sample("a");
    const { call, fixtures } = await opened([
      { path: A, document: a.document },
      { path: B, document: structuredClone(a.document) },
    ]);
    const args = { pageId: a.page, name: "Renamed" };
    expect(toolError(await call("rename_page", args))).toMatchObject({
      reason: "file-required",
      files: [A, B],
    });
    output(await call("rename_page", { ...args, file: B }));
    expect(fixtures.map(({ session }) => session.document.pages[a.page]?.name)).toEqual([
      "Page a",
      "Renamed",
    ]);
  });

  test("a document that does not answer may hold the IDs too: refused", async () => {
    const { call, fixtures, a } = await three((path, host) =>
      path === C ? { ...host, holds: async () => hostFailure("renderer-unavailable") } : host,
    );
    const error = toolError(await call("rename_page", { pageId: a.page, name: "Renamed" }));
    expect(error).toMatchObject({ reason: "file-required", files: [A, C] });
    expect(fixtures[0]?.session.document.pages[a.page]?.name).toBe("Page a");
  });

  test("a document closed while it was asked is out", async () => {
    const on: { state?: { open: unknown[] } } = {};
    const opening = await three((path, host) =>
      path !== C
        ? host
        : {
            ...host,
            async holds() {
              on.state?.open.pop();
              return hostFailure("no-document-open");
            },
          },
    );
    on.state = opening.state;
    const { call, a } = opening;
    expect(output(await call("rename_page", { pageId: a.page, name: "R" }))["file"]).toBe(A);
  });

  test("the IDs inside `updates` route a call as any other (#175)", async () => {
    const { call, a, b } = await three();
    const named = await call("set_node_props", { updates: [rename(b.artboard)] });
    expect(output<{ file: string }>(named).file).toBe(B);
    const styled = await call("set_styles", {
      updates: [{ nodeIds: [a.artboard], style: "gap: 8px" }],
    });
    expect(output<{ file: string }>(styled).file).toBe(A);
    const both = { updates: [rename(a.artboard), rename(b.artboard)] };
    expect(toolError(await call("set_node_props", both))).toMatchObject({
      kind: "file",
      reason: "file-required",
    });
    // `file` goes with `updates` as with a single change.
    expect(toolError(await call("set_node_props", { ...both, file: A })).message).toContain(
      `\`${b.artboard}\` (\`updates[1]\`) is not a node.`,
    );
  });

  describe("IDs the document reached has nothing for (#198)", () => {
    test("both are named, and the open document that holds one, in one shape for every tool", async () => {
      const { call, fixtures, a, b } = await three();
      const nodeIds = ["zzz-nope", a.artboard, b.artboard];
      const unknown = `\`zzz-nope\`, \`${b.artboard}\` are not nodes.`;
      const message = `${unknown} ${hint} ${there(`\`${b.artboard}\` is`, B)}`;
      const before = fixtures.map(({ session }) => session.serialize());
      for (const [tool, args] of [
        ["set_styles", { nodeIds, style: "gap: 8px" }],
        ["delete_nodes", { nodeIds }],
        ["move_nodes", { nodeIds, parent: a.page }],
        ["duplicate_nodes", { nodeIds }],
        ["set_node_props", { nodeIds, name: "X" }],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one command after the other
        const error = toolError(await call(tool, { ...args, file: A }));
        expect({ tool, ...error }).toEqual({ tool, kind: "command", reason: "rejected", message });
      }
      for (const tool of ["screenshot", "start_working_on_nodes"]) {
        // oxlint-disable-next-line no-await-in-loop -- one call after the other
        const error = toolError(await call(tool, { nodeIds, file: A }));
        expect({ tool, ...error }).toEqual({ tool, kind: "read", reason: "unknown-node", message });
      }
      // A page or a node: the same words but for what was wanted.
      expect(toolError(await call("get_node", { nodeIds, file: A })).message).toBe(
        message.replace("are not nodes", "are not pages or nodes"),
      );
      expect(fixtures.map(({ session }) => session.serialize())).toEqual(before);
    });

    test("a tool that takes one ID, and one that takes pages, say it too", async () => {
      const { call, a, b } = await three();
      for (const [tool, args] of [
        ["set_text", { nodeId: b.artboard, text: "x" }],
        ["insert_html", { parent: b.page, html: "<p>x</p>" }],
        ["insert_html", { replace: b.artboard, html: "<p>x</p>" }],
        ["create_artboard", { pageId: b.page, name: "X", width: 10, height: 10 }],
        ["get_tree", { nodeId: b.page }],
        ["find_nodes", { under: b.page }],
        ["export_html", { nodeId: b.artboard }],
        ["get_jsx", { nodeId: b.artboard }],
        ["get_tailwind", { nodeId: b.artboard }],
        ["lint", { nodeId: b.artboard }],
        ["render_breakpoints", { artboardId: b.artboard }],
        ["render_modes", { artboardId: b.artboard }],
        ["get_accessibility_tree", { nodeId: b.artboard }],
      ] as const) {
        const id = Object.values(args)[0];
        // oxlint-disable-next-line no-await-in-loop -- one call after the other
        const { message } = toolError(await call(tool, { ...args, file: A }));
        expect({ tool, message }).toEqual({
          tool,
          message: expect.stringMatching(/^`[^`]+` is not a (?:node|page|page or a node)\. An/),
        });
        expect(message).toEndWith(there(`\`${id}\` is`, B));
      }
      // Per node there, so the hint is said once, for them all.
      const { nodes } = output<{ nodes: { error?: { message: string } }[] }>(
        await call("get_computed_styles", { nodeIds: [a.page, "nope", b.artboard], file: A }),
      );
      expect(nodes.map(({ error }) => error?.message)).toEqual([
        `\`${a.page}\` is a page, not a node.`,
        `\`nope\` is not a node. ${hint} ${there(`\`${b.artboard}\` is`, B)}`,
        `\`${b.artboard}\` is not a node.`,
      ]);
    });

    test("every document that holds one is named; one that does not answer is left out", async () => {
      const a = sample("a");
      const b = sample("b");
      const silent = { holds: async () => hostFailure("renderer-unavailable") };
      const D = "/work/D.opendesign";
      const { call } = await opened(
        [
          { path: A, document: a.document },
          { path: B, document: b.document },
          { path: C, document: structuredClone(b.document) },
          { path: D, document: structuredClone(b.document) },
        ],
        (path, host) => (path === C ? { ...host, ...silent } : host),
      );
      const nodeIds = [b.artboard, b.page];
      const { message } = toolError(await call("delete_nodes", { nodeIds, file: A }));
      const both = `\`${b.artboard}\`, \`${b.page}\` are`;
      expect(message).toEndWith(`${hint} ${there(both, B)} ${there(both, D)}`);
    });

    test("one closed while another was asked is not said to be open", async () => {
      const on: { state?: { open: unknown[] } } = {};
      const opening = await three((path, host) =>
        path !== C
          ? host
          : {
              ...host,
              async holds() {
                on.state?.open.splice(1, 1); // B, which has answered.
                return { ok: true, ids: [] };
              },
            },
      );
      on.state = opening.state;
      const { call, b } = opening;
      const { message } = toolError(await call("delete_nodes", { nodeIds: [b.artboard], file: A }));
      expect(message).toBe(`\`${b.artboard}\` is not a node. ${hint}`);
    });

    test("in a transaction too, and an ID its own document lost there is only unknown", async () => {
      const { call, a, b } = await three();
      const { transactionId } = output<{ transactionId: string }>(
        await call("begin_transaction", { file: A }),
      );
      output(await call("delete_nodes", { nodeIds: [a.artboard], transactionId }));
      const { message } = toolError(
        await call("delete_nodes", { nodeIds: [a.artboard, b.artboard], transactionId }),
      );
      expect(message).toEndWith(`${hint} ${there(`\`${b.artboard}\` is`, B)}`);
    });

    test("a refusal for anything else keeps its message", async () => {
      const { call, a } = await three();
      const args = { nodeId: a.artboard, text: "x", file: A };
      expect(toolError(await call("set_text", args)).message).toBe(
        `\`${a.artboard}\` is a Frame: it has no text.`,
      );
      expect(toolError(await call("delete_nodes", { nodeIds: [a.page], file: A })).message).toBe(
        `\`${a.page}\` is a page, not a node.`,
      );
    });
  });

  test("every argument of every tool is known to be an ID or not", async () => {
    const { client } = await three();
    const { tools } = await client.listTools();
    const names = new Set(tools.flatMap(({ inputSchema }) => argumentNames(inputSchema)));
    // A new argument lands here: in `ID_ARGUMENTS` if it names pages, nodes, comments or
    // checkpoints.
    expect([...names].filter((name) => !ID_ARGUMENTS.has(name)).toSorted()).toEqual([
      "authors",
      "background",
      "compact",
      "count",
      "cursor",
      "declarations",
      "depth",
      "end",
      "family",
      "file",
      "format",
      "height",
      "hidden",
      "html",
      "index",
      "limit",
      "lint",
      "locked",
      "markup",
      "maxSize",
      "measure",
      "minSeverity",
      "mode",
      "name",
      "names",
      "newName",
      "offset",
      "path",
      "preview",
      "properties",
      "property",
      "quality",
      "query",
      "region",
      "resolved",
      "rules",
      "scale",
      "screenshot",
      "since",
      "source",
      "start",
      "style",
      "tag",
      "text",
      "timeoutMs",
      "token",
      "tokens",
      "topic",
      "transactionId",
      "type",
      "unresolvedOnly",
      "updates",
      "value",
      "width",
      "widths",
      "x",
      "y",
    ]);
    expect([...ID_ARGUMENTS].filter((name) => !names.has(name))).toEqual([]);
  });

  test("every tool takes `file` but those that touch no open document", async () => {
    const { client } = await three();
    const { tools } = await client.listTools();
    const without = tools.filter((tool) => !("file" in (tool.inputSchema.properties ?? {})));
    expect(without.map((tool) => tool.name)).toEqual(
      TOOLS.filter((tool) => tool.routing === "none").map((tool) => tool.name),
    );
    expect(without.map((tool) => tool.name)).toEqual([
      "add_image",
      "list_fonts",
      "add_google_font",
      "get_guide",
      "open_file",
      "create_file",
      "list_files",
      "get_transaction_diff",
      "commit_transaction",
    ]);
  });
});

describe("the tab the human looks at", () => {
  test("get_document_info lists the tabs, and describes the one shown unless `file` says", async () => {
    const { call, state } = await three();
    state.active = 1;
    const info = output(await call("get_document_info"));
    expect(info["tabs"]).toEqual([
      { path: A, name: "A.opendesign", active: false },
      { path: B, name: "B.opendesign", active: true },
      { path: C, name: "C.opendesign", active: false },
    ]);
    expect(info["document"]).toMatchObject({ path: B });
    expect(output(await call("get_document_info", { file: C }))["document"]).toMatchObject({
      path: C,
    });
    state.active = null;
    const home = output(await call("get_document_info"));
    expect(home["document"]).toBeNull();
    expect(home["tabs"]).toMatchObject([{ active: false }, { active: false }, { active: false }]);
  });

  test("get_selection reads the active tab and says which file it is", async () => {
    const { call, state, fixtures, b } = await three();
    state.active = 1;
    const canvas = fixtures[1]?.canvas;
    if (canvas === undefined) throw new Error("no canvas");
    canvas.selection = [b.artboard];
    const read = output(await call("get_selection"));
    expect(read["file"]).toBe(B);
    expect(JSON.stringify(read)).toContain(b.artboard);
    const other = output(await call("get_selection", { file: A }));
    expect(other["file"]).toBe(A);
    expect(JSON.stringify(other)).not.toContain(b.artboard);
  });

  test("get_selection on Home says so", async () => {
    const { call, state } = await three();
    state.active = null;
    const error = toolError(await call("get_selection"));
    expect(error).toMatchObject({ kind: "host", reason: "no-document-open" });
    expect(error.message).toContain("Home");
  });
});

describe("transactions, per document", () => {
  test("one is bound to its file: staged writes, commit and undo reach no other", async () => {
    const { call, pages, a } = await three();
    const begun = output(await call("begin_transaction", { file: A }));
    const transactionId = begun["transactionId"];
    // No `file` and no ID: the transaction knows its document.
    output(await call("create_page", { name: "Staged", transactionId }));
    expect(pages(0)).toEqual(["Page a"]);
    // Another document is free under the same name.
    output(await call("create_page", { name: "Live", file: B }));
    // Its own is not.
    expect(toolError(await call("rename_page", { pageId: a.page, name: "R" }))).toMatchObject({
      kind: "transaction",
      reason: "transaction-open",
    });
    expect(
      toolError(await call("create_page", { name: "X", transactionId, file: B })),
    ).toMatchObject({ kind: "file", reason: "file-mismatch" });
    expect(output(await call("commit_transaction", { transactionId }))["file"]).toBe(A);
    expect([pages(0), pages(1), pages(2)]).toEqual([
      ["Page a", "Staged"],
      ["Page b", "Live"],
      ["Page c"],
    ]);
    output(await call("undo_my_changes", { file: A }));
    expect([pages(0), pages(1)]).toEqual([["Page a"], ["Page b", "Live"]]);
  });

  test("a rollback with no ID drops the only one, or asks which of several", async () => {
    const { call, transactions } = await three();
    output(await call("begin_transaction", { file: A }));
    output(await call("begin_transaction", { file: B }));
    expect(toolError(await call("rollback_transaction"))).toMatchObject({
      kind: "transaction",
      reason: "several-transactions",
      files: [A, B],
    });
    expect(transactions.openCount).toBe(2);
    expect(output(await call("rollback_transaction", { file: B }))["transactionId"]).toBe("t2");
    expect(output(await call("rollback_transaction"))["transactionId"]).toBe("t1");
  });

  test("a document that closes ends its own only", async () => {
    // Each opening has a token of its own, as in the app.
    const { call, transactions, pages } = await three((path, host) => ({
      ...host,
      current: async () => ({ ok: true, document: path }),
      read: () => host.read(),
      applyBlock: (author, base, patches) => host.applyBlock(author, base, patches),
    }));
    output(await call("begin_transaction", { file: A }));
    output(await call("begin_transaction", { file: B }));
    output(await call("create_page", { name: "Staged", transactionId: "t2" }));
    transactions.documentGone(A);
    expect(toolError(await call("get_transaction_diff", { transactionId: "t1" }))).toMatchObject({
      reason: "transaction-ended",
      ended: "document-closed",
    });
    output(await call("get_transaction_diff", { transactionId: "t2" }));
    expect(output(await call("commit_transaction", { transactionId: "t2" }))["file"]).toBe(B);
    expect(pages(1)).toEqual(["Page b", "Staged"]);
  });

  test("a rollback naming another file than the transaction's drops nothing", async () => {
    const { call, transactions } = await three();
    output(await call("begin_transaction", { file: A }));
    output(await call("create_page", { name: "Staged", transactionId: "t1" }));
    const other = await call("rollback_transaction", { transactionId: "t1", file: B });
    expect(toolError(other)).toMatchObject({ kind: "file", reason: "file-mismatch" });
    expect(transactions.openCount).toBe(1);
    output(await call("rollback_transaction", { transactionId: "t1", file: A }));
    expect(transactions.openCount).toBe(0);
  });
});

test("working marks end in every document, or in the one asked", async () => {
  const { call, fixtures, a, b } = await three();
  const marks = () => fixtures.map(({ canvas }) => [...canvas.working.values()].flat());
  output(await call("start_working_on_nodes", { nodeIds: [a.artboard] }));
  output(await call("start_working_on_nodes", { nodeIds: [b.artboard] }));
  expect(marks()).toEqual([[a.artboard], [b.artboard], []]);
  output(await call("finish_working_on_nodes", { file: A }));
  expect(marks()).toEqual([[], [b.artboard], []]);
  output(await call("finish_working_on_nodes"));
  expect(marks()).toEqual([[], [], []]);
});

test("working marks end everywhere while another tab loads or closes: it holds none", async () => {
  const { call, documents, a } = await three();
  output(await call("start_working_on_nodes", { nodeIds: [a.artboard] }));
  const [, second, third] = documents.list();
  second!.host.setWorking = async () => hostFailure("no-document-open");
  expect(output(await call("finish_working_on_nodes"))).toEqual({});
  // A page that does not answer may still show them.
  third!.host.setWorking = async () => hostFailure("renderer-unavailable");
  expect(toolError(await call("finish_working_on_nodes"))).toMatchObject({
    reason: "renderer-unavailable",
  });
});

test("wait_for_changes watches the file asked", async () => {
  const { call, b } = await three();
  expect(toolError(await call("wait_for_changes", { timeoutMs: 0 }))).toMatchObject({
    reason: "file-required",
  });
  const start = output(await call("wait_for_changes", { timeoutMs: 0, file: A }));
  output(await call("rename_page", { pageId: b.page, name: "Renamed" }));
  const after = output(
    await call("wait_for_changes", { timeoutMs: 0, file: A, since: start["cursor"] }),
  );
  expect(after["changes"]).toEqual([]);
});
