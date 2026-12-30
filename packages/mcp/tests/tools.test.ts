import {
  ALLOWED_KEYWORDS,
  ALLOWED_UNITS,
  EXCLUDED_PROPERTIES,
  EXPLAINED_FUNCTIONS,
  EXPLAINED_KEYWORDS,
  getChildren,
  WORKING_MARK_TTL_MS,
  type CommandName,
  computeCommand,
  createIdGenerator,
  type Document,
  importHtml,
  MAX_VARIANTS,
  MVP_PROPERTIES,
  type NodeId,
  OTHER_NAMES,
  SHORTHANDS,
} from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AssetStore,
  buildGuide,
  createMemoryAssetStore,
  createMemoryFontService,
  createTransactions,
  type DocumentHost,
  type FoundNode,
  FALLBACK_AGENT_ID,
  GUIDE_SECTIONS,
  hostFailure,
  MAX_FIND_LIMIT,
  MAX_IMAGES_PER_CALL,
  MAX_TREE_DEPTH,
  SERVER_INSTRUCTIONS,
  TOOLS,
  TREE_TEXT_LIMIT,
  type TreeEntry,
  recoveryHint,
} from "../src/index.ts";
import {
  canonical,
  type Connection,
  connect,
  everyService,
  expectSchemaRefusal,
  failingHost,
  fakeApp,
  fakeFiles,
  fakeRenderer,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

async function connectTo(
  host: Parameters<typeof connect>[0],
  options: Parameters<typeof connect>[1] = {},
): Promise<Connection> {
  const connection = await connect(host, options);
  open.push(connection);
  return connection;
}

const ASSET = `asset://${"ab".repeat(32)}`;
const IMAGES = join(import.meta.dir, "../../core/tests/fixtures/images");
const PNG = new Uint8Array(readFileSync(join(IMAGES, "image.png")));
const JPEG = new Uint8Array(readFileSync(join(IMAGES, "image.jpg")));
const PNG_DATA_URL = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;
const PNG_REF = `asset://${createHash("sha256").update(PNG).digest("hex")}`;

/** A valid PNG header, padded to 90 MB with `fill`: the third one passes a call's 200 MB budget. */
function bigPng(fill: number): Uint8Array {
  const bytes = new Uint8Array(90 * 1024 * 1024);
  bytes.set(PNG);
  bytes.fill(fill, PNG.length);
  return bytes;
}
const JPEG_REF = `asset://${createHash("sha256").update(JPEG).digest("hex")}`;

const SMALL_CARD =
  `<div data-od-name="Card" style="border-top-width: var(--space); border-top-style: solid">` +
  `<p data-od-name="Body">Hello</p>` +
  `<div data-od-name="Row"><span data-od-name="Label">A</span></div>` +
  `</div>`;

/** A `p` Frame (its content is an element): a valid parent for inline content only. */
const PARA = `<p data-od-name="Lead"><span data-od-name="LeadText">x</span></p>`;

/**
 * Page "Wallet" > artboard "Board" > [Card > [Body (p, Text), Row > Label (span, Text)], Lead (p,
 * Frame) > LeadText], tokens `--brand` and `--space` (used by Card), built straight on the session.
 * Then a client connected.
 */
async function fixture(options: Parameters<typeof connect>[1] = {}) {
  const { session, host, canvas } = memoryFixture();
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  const { pageId } = run<{ pageId: string }>("createPage", { name: "Wallet" });
  const board = run<{ nodeId: string }>("createArtboard", {
    pageId,
    name: "Board",
    width: 390,
    height: 844,
  }).nodeId;
  run("setToken", { name: "--brand", type: "color", value: "#F7931A" });
  run("setToken", { name: "--space", type: "dimension", value: "8px" });
  run("insertHtml", { parent: board, html: SMALL_CARD + PARA });
  const byName = (name: string): NodeId => nodeNamed(session.document, name);
  const ids = {
    pageId,
    board,
    card: byName("Card"),
    body: byName("Body"),
    row: byName("Row"),
    label: byName("Label"),
    para: byName("Lead"),
    leadText: byName("LeadText"),
  };
  const connection = await connectTo(host, options);
  return { session, host, canvas, ids, call: connection.call };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Ids = Fixture["ids"];

function nodeNamed(doc: Document, name: string): NodeId {
  const id = Object.keys(doc.nodes).find((key) => doc.nodes[key]?.name === name);
  if (id === undefined) throw new Error(`No node named ${name}.`);
  return id;
}

/**
 * Calls `tool` with `args`, which `command` must refuse for `reason`: the tool error carries the
 * command's own reason and message, and the document is unchanged.
 */
async function expectCommandFailure(
  f: Fixture,
  tool: string,
  command: CommandName,
  args: Record<string, unknown>,
  reason: "invalid-input" | "rejected",
  message?: string,
): Promise<void> {
  const before = canonical(f.session);
  const expected = computeCommand(f.session.document, command, args, {
    ids: createIdGenerator("x"),
  });
  expect(expected).toMatchObject({ ok: false, reason });
  if (expected.ok) return;
  if (message !== undefined) expect(expected.message).toContain(message);
  const error = toolError(await f.call(tool, args));
  // To unknown IDs, the tool adds how to find the right ones (#198).
  const hint = expected.unknownIds === undefined ? "" : ` ${recoveryHint(expected.unknownIds, [])}`;
  expect(error).toEqual({
    kind: "command",
    reason: expected.reason,
    message: expected.message + hint,
  });
  expect(canonical(f.session)).toBe(before);
}

/** Calls `tool` with arguments its schema refuses: the document is unchanged. */
async function expectRefused(f: Fixture, tool: string, args: Record<string, unknown>) {
  const before = canonical(f.session);
  expectSchemaRefusal(await f.call(tool, args));
  expect(canonical(f.session)).toBe(before);
}

type FailureCase = [
  description: string,
  args: (ids: Ids) => Record<string, unknown>,
  reason: "invalid-input" | "rejected",
  /** A part of the expected message, so the case fails for the reason it names. */
  message?: string,
];

/** Runs each failure case of `tool` / `command` as its own test. */
function commandFailures(tool: string, command: CommandName, cases: FailureCase[]): void {
  // Every row gets a message: Bun passes a callback in place of a missing last argument.
  const rows = cases.map(
    ([description, args, reason, message]) => [description, args, reason, message ?? ""] as const,
  );
  test.each(rows)(`${tool} fails like ${command}: %s`, async (_, args, reason, message) => {
    const f = await fixture();
    await expectCommandFailure(f, tool, command, args(f.ids), reason, message);
  });
}

test("lists the document tools, each with a description and an object input schema", async () => {
  const { client } = await connectTo(memoryFixture().host);
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([
    "insert_html",
    "set_styles",
    "set_text",
    "set_text_styles",
    "set_svg",
    "move_nodes",
    "delete_nodes",
    "create_page",
    "create_artboard",
    "get_tree",
    "get_node",
    "export_html",
    "get_jsx",
    "get_tailwind",
    "get_tokens",
    "set_token",
    "set_tokens",
    "delete_token",
    "add_mode",
    "rename_mode",
    "delete_mode",
    "move_mode",
    "duplicate_nodes",
    "create_variants",
    "set_node_props",
    "rename_page",
    "delete_page",
    "move_page",
    "find_nodes",
    "get_guide",
    "get_notes",
    "set_notes",
    "get_selection",
    "start_working_on_nodes",
    "finish_working_on_nodes",
    "undo_my_changes",
    "undo_comment_changes",
    "checkpoint",
    "list_checkpoints",
    "wait_for_changes",
    "get_comments",
    "claim_comment",
    "release_comment",
    "reply_to_comment",
    "resolve_comment",
  ]);
  for (const tool of tools) {
    expect(tool.description?.length ?? 0).toBeGreaterThan(20);
    expect(tool.inputSchema.type).toBe("object");
  }
  for (const name of ["insert_html", "set_styles"]) {
    const description = tools.find((tool) => tool.name === name)?.description ?? "";
    expect(description).toContain("inline CSS only");
    expect(description).toContain("never silently dropped");
  }
  expect(client.getInstructions()).toContain("get_tree");
  expect(client.getInstructions()).toContain("diagnostics");
});

describe("insert_html", () => {
  test("inserts under a node and returns the top-level IDs, the named nodes and diagnostics", async () => {
    const f = await fixture();
    const result = output<{
      nodeIds: string[];
      named: { id: string; name: string }[];
      diagnostics: unknown[];
    }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        index: 0,
        html: `<h2 data-od-name="Title">Hi</h2><p>Two</p><div><span data-od-name="Tag">t</span></div>`,
      }),
    );
    expect(result.nodeIds).toHaveLength(3);
    expect(result.diagnostics).toEqual([]);
    const { relations } = f.session.document;
    expect(result.named).toEqual([
      { id: result.nodeIds[0] as string, name: "Title" },
      { id: expect.any(String), name: "Tag" },
    ]);
    const tagId = result.named[1]?.id as string;
    expect(f.session.document.nodes[tagId]?.name).toBe("Tag");
    expect(relations[tagId]?.parent).toBe(result.nodeIds[2] as string);
    expect(result).not.toHaveProperty("namedCut");
    expect(f.session.document.nodes[result.nodeIds[0] as string]?.name).toBe("Title");
    expect(f.session.document.relations[result.nodeIds[0] as string]?.parent).toBe(f.ids.card);
  });

  test("inserts an asset image, drops an https one and names its source (acceptance)", async () => {
    const f = await fixture();
    const remote = "https://example.com/photo.png";
    const result = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: `<img src="${ASSET}" style="width: 40px; height: 40px"><img src="${remote}">`,
      }),
    );
    expect(result.nodeIds).toHaveLength(1);
    expect(f.session.document.nodes[result.nodeIds[0] as string]).toMatchObject({
      type: "Image",
      tag: "img",
      src: ASSET,
    });
    expect(result.diagnostics).toEqual([
      {
        reason: "unsupported-image-source",
        tag: "img",
        attribute: "src",
        value: remote,
        message: expect.stringContaining(remote),
      },
    ]);
  });

  test("the description and the guide say how to place an image", async () => {
    const { client } = await connectTo(memoryFixture().host, everyService());
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === "insert_html")?.description ?? "";
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    for (const text of [description, buildGuide()]) {
      expect(text).toContain("asset://<sha256>");
      expect(text).toContain("add_image");
      expect(text).toContain("data:");
    }
  });

  test("the description shows what a clone takes, and `import` what it does (#204)", async () => {
    const { client } = await connectTo(memoryFixture().host);
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === "insert_html")?.description ?? "";
    expect(description).toContain('<od-clone node="ID" style="…" data-od-name="…">7</od-clone>');
    expect(buildGuide("import")).toContain("clone-text-ambiguous");
  });

  test("inserts the rest and returns every diagnostic: script, unsupported property, unknown token", async () => {
    const f = await fixture();
    const html =
      `<div data-od-name="Box"><script>alert(1)</script>` +
      `<p data-od-name="Para" style="float: left; color: var(--nope); padding: 4px">Hi</p></div>`;
    const expected = importHtml(html, f.session.document.tokens).diagnostics;
    const result = output<{ nodeIds: string[]; diagnostics: { reason: string }[] }>(
      await f.call("insert_html", { parent: f.ids.board, html }),
    );
    expect(result.diagnostics).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(result.diagnostics).toHaveLength(3);
    const para = f.session.document.nodes[nodeNamed(f.session.document, "Para")];
    expect(para?.styles).toEqual({
      "padding-top": "4px",
      "padding-right": "4px",
      "padding-bottom": "4px",
      "padding-left": "4px",
    });
    expect(result.nodeIds).toEqual([nodeNamed(f.session.document, "Box")]);
  });

  commandFailures("insert_html", "insertHtml", [
    ["unknown parent", () => ({ parent: "zz-z", html: "<p>x</p>" }), "rejected"],
    [
      "a Text node as parent",
      (ids) => ({ parent: ids.body, html: "<span>x</span>" }),
      "rejected",
      "is not a Frame",
    ],
    [
      "a nesting violation",
      (ids) => ({ parent: ids.para, html: "<div>x</div>" }),
      "rejected",
      "cannot be inside a `p`",
    ],
    [
      "negative index",
      (ids) => ({ parent: ids.card, index: -1, html: "<p>x</p>" }),
      "invalid-input",
    ],
    [
      "fractional index",
      (ids) => ({ parent: ids.card, index: 0.5, html: "<p>x</p>" }),
      "invalid-input",
    ],
  ]);

  test("the schema refuses a missing or non-string `html`", async () => {
    const f = await fixture();
    await expectRefused(f, "insert_html", { parent: f.ids.card });
    await expectRefused(f, "insert_html", { parent: f.ids.card, html: 1 });
  });
});

describe("images: add_image and insert_html with the image library", () => {
  const PHOTO = "https://images.test/photo.png";
  const SECOND = "https://images.test/second.jpg";
  const MISSING = "https://images.test/missing.png";

  test("the tool list has add_image only with an image library", async () => {
    const plain = await connectTo(memoryFixture().host);
    expect((await plain.client.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "add_image",
    );
    const { store } = createMemoryAssetStore();
    const withLibrary = await connectTo(memoryFixture().host, { assets: store });
    const names = (await withLibrary.client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(
      TOOLS.filter(
        (tool) =>
          !["renderer", "app", "fonts", "transactions"].some((need) =>
            tool.needs.includes(need as never),
          ),
      ).map((tool) => tool.name),
    );
    expect(names).toContain("add_image");
    // With every service, every tool.
    const { host } = memoryFixture();
    const all = await connectTo(host, {
      assets: store,
      renderer: fakeRenderer().renderer,
      app: fakeApp().app,
      fonts: createMemoryFontService([]),
      transactions: createTransactions(),
      files: fakeFiles().files,
    });
    expect((await all.client.listTools()).tools.map((tool) => tool.name)).toEqual(
      TOOLS.map((tool) => tool.name),
    );
  });

  test("add_image adds a URL, a data: URL and a local file, with no document open", async () => {
    const { store, images } = createMemoryAssetStore({ [PHOTO]: PNG }, { "/photos/a.jpg": JPEG });
    const { call } = await connectTo(failingHost("no-document-open"), { assets: store });
    const expected = { src: PNG_REF, width: 5, height: 3, type: "image/png" };
    expect(output(await call("add_image", { source: PHOTO }))).toEqual(expected);
    // The same bytes give the same reference, whatever the source.
    expect(output(await call("add_image", { source: PNG_DATA_URL }))).toEqual(expected);
    expect(output(await call("add_image", { source: "/photos/a.jpg" }))).toEqual({
      src: JPEG_REF,
      width: 5,
      height: 3,
      type: "image/jpeg",
    });
    expect(output(await call("add_image", { source: "file:///photos/a.jpg" }))).toMatchObject({
      src: JPEG_REF,
    });
    expect([...images.keys()].toSorted()).toEqual(
      [PNG_REF, JPEG_REF].map((ref) => ref.slice("asset://".length)).toSorted(),
    );
  });

  test.each([
    ["an unreachable URL", MISSING, "unreachable"],
    ["a relative path", "photos/a.png", "invalid-source"],
    ["another scheme", "ftp://images.test/a.png", "not-allowed"],
    ["text", `data:text/plain,${encodeURIComponent("not an image")}`, "unsupported-type"],
    [
      "an svg file",
      `data:image/svg+xml,${encodeURIComponent('<svg viewBox="0 0 1 1"></svg>')}`,
      "unsupported-type",
    ],
  ])("add_image refuses %s with a reason", async (_, source, reason) => {
    const { store, images } = createMemoryAssetStore();
    const { call } = await connectTo(memoryFixture().host, { assets: store });
    const error = toolError(await call("add_image", { source }));
    expect(error).toMatchObject({ kind: "image", reason });
    expect(error.message.length).toBeGreaterThan(0);
    expect(images.size).toBe(0);
  });

  test("insert_html adds a resolvable image, drops an unresolvable one with its reason", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<img data-od-name="Photo" src="${PHOTO}" style="width: 40px; height: 40px">` +
          `<img data-od-name="Broken" src="${MISSING}"><img src="${MISSING}">`,
      }),
    );
    expect(result.nodeIds).toHaveLength(1);
    expect(f.session.document.nodes[result.nodeIds[0] as string]).toMatchObject({
      type: "Image",
      name: "Photo",
      src: PNG_REF,
    });
    // One diagnostic per image not added, not the import's `unsupported-image-source` too (#129).
    expect(result.diagnostics).toEqual([
      {
        reason: "image-not-added",
        cause: "unreachable",
        tag: "img",
        attribute: "src",
        value: MISSING,
        message: expect.stringContaining(MISSING),
      },
    ]);
    expect(requests).toEqual([PHOTO, MISSING]);
  });

  test("insert_html resolves a data: URL and refuses a local path, which add_image takes", async () => {
    const { store, requests } = createMemoryAssetStore({}, { "/photos/a.jpg": JPEG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: `<img src="${PNG_DATA_URL}"><img src="/photos/a.jpg"><img src="file:///photos/a.jpg">`,
      }),
    );
    expect(result.nodeIds.map((id) => f.session.document.nodes[id])).toMatchObject([
      { type: "Image", src: PNG_REF },
    ]);
    expect(
      result.diagnostics
        .filter((diagnostic) => diagnostic.reason === "image-not-added")
        .map((diagnostic) => [diagnostic.value, diagnostic.cause]),
    ).toEqual([
      ["/photos/a.jpg", "not-allowed"],
      ["file:///photos/a.jpg", "not-allowed"],
    ]);
    // Nothing was read from disk for the HTML.
    expect(requests).toEqual([]);
    expect(output(await f.call("add_image", { source: "/photos/a.jpg" }))).toMatchObject({
      src: JPEG_REF,
    });
  });

  test("an image in a subtree the import drops is never requested", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG, [SECOND]: JPEG });
    const f = await fixture({ assets: store });
    output(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<template><img src="${SECOND}"></template>` +
          `<p><button><div><img src="${SECOND}"></div></button></p><img src="${PHOTO}">`,
      }),
    );
    expect(requests).toEqual([PHOTO]);
  });

  test("the same source is requested once per call", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: `<img src="${PHOTO}"><img src="${PHOTO}">`,
      }),
    );
    expect(result.nodeIds).toHaveLength(2);
    expect(requests).toEqual([PHOTO]);
  });

  test(`one call resolves at most ${MAX_IMAGES_PER_CALL} images; the next are refused`, async () => {
    const responses: Record<string, Uint8Array> = {};
    const sources = Array.from(
      { length: MAX_IMAGES_PER_CALL + 2 },
      (_, i) => `https://images.test/${i}.png`,
    );
    for (const source of sources) responses[source] = PNG;
    const { store, requests } = createMemoryAssetStore(responses);
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: sources.map((source) => `<img src="${source}">`).join(""),
      }),
    );
    expect(result.nodeIds).toHaveLength(MAX_IMAGES_PER_CALL);
    expect(requests).toEqual(sources.slice(0, MAX_IMAGES_PER_CALL));
    expect(
      result.diagnostics
        .filter((diagnostic) => diagnostic.reason === "image-not-added")
        .map((diagnostic) => [diagnostic.value, diagnostic.cause]),
    ).toEqual(sources.slice(MAX_IMAGES_PER_CALL).map((source) => [source, "call-limit"]));
  });

  test("one call adds at most its byte budget; the next images are refused", async () => {
    const sources = ["a", "b", "c", "d"].map((name) => `https://images.test/${name}.png`);
    const { store, requests } = createMemoryAssetStore(
      Object.fromEntries(sources.map((source, index) => [source, bigPng(index + 1)])),
    );
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: sources.map((source) => `<img src="${source}">`).join(""),
      }),
    );
    expect(result.nodeIds).toHaveLength(2);
    // The third is read up to what is left, which spends the budget: the fourth is not requested.
    expect(requests).toEqual(sources.slice(0, 3));
    expect(
      result.diagnostics
        .filter((diagnostic) => diagnostic.reason === "image-not-added")
        .map((diagnostic) => [diagnostic.value, diagnostic.cause]),
    ).toEqual([
      [sources[2], "call-limit"],
      [sources[3], "call-limit"],
    ]);
  });

  test("bytes read by a failed image count against the call's budget", async () => {
    // 75 MB each that are no image: the third would pass the 200 MB budget.
    const junk = new Uint8Array(75 * 1024 * 1024);
    const sources = ["a", "b", "c"].map((name) => `https://images.test/${name}.png`);
    const { store } = createMemoryAssetStore(
      Object.fromEntries(sources.map((source) => [source, junk])),
    );
    const f = await fixture({ assets: store });
    const result = output<{ diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: sources.map((source) => `<img src="${source}">`).join(""),
      }),
    );
    expect(
      result.diagnostics
        .filter((diagnostic) => diagnostic.reason === "image-not-added")
        .map((diagnostic) => diagnostic.cause),
    ).toEqual(["unsupported-type", "unsupported-type", "call-limit"]);
  });

  test("a document opened while images download is not written to: document-changed", async () => {
    const first = memoryFixture();
    const second = memoryFixture();
    const board = (session: typeof first.session) => {
      const run = (name: string, input: unknown) => {
        const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
        if (!result.ok) throw new Error(result.message);
        return result.output as Record<string, string>;
      };
      const { pageId } = run("createPage", { name: "P" });
      return run("createArtboard", { pageId, name: "B", width: 10, height: 10 }).nodeId as string;
    };
    // The same IDs in both: a copy of the file, opened in its place.
    const parent = board(first.session);
    expect(board(second.session)).toBe(parent);
    let shown = first.host;
    let token = "first";
    const host: DocumentHost = {
      current: async () => ({ ok: true, document: token }),
      execute: (name, input, author, options) =>
        options?.document !== undefined && options.document !== token
          ? Promise.resolve(hostFailure("document-changed"))
          : shown.execute(name, input, author),
      read: () => shown.read(),
      tree: (nodeId, depth) => shown.tree(nodeId, depth),
      describe: (ids, compact) => shown.describe(ids, compact),
      holds: (ids) => shown.holds(ids),
      undoAuthor: (author, to) => shown.undoAuthor(author, to),
      undoComment: (author, id) => shown.undoComment(author, id),
      checkpoint: (author, name) => shown.checkpoint(author, name),
      checkpoints: (author) => shown.checkpoints(author),
      selection: () => shown.selection(),
      setWorking: (agent, nodeIds) => shown.setWorking(agent, nodeIds),
      claimComment: (agent, id) => shown.claimComment(agent, id),
      releaseComment: (agent, id) => shown.releaseComment(agent, id),
      claims: () => shown.claims(),
      waitForChanges: (request) => shown.waitForChanges(request),
      applyBlock: (author, base, patches) => shown.applyBlock(author, base, patches),
      agentActive: (author) => shown.agentActive(author),
    };
    const { store } = createMemoryAssetStore({ [PHOTO]: PNG });
    const switching: AssetStore = {
      async add(source, options) {
        // The user opens the other file while the image downloads.
        shown = second.host;
        token = "second";
        return store.add(source, options);
      },
      has: (hash) => store.has(hash),
    };
    const before = [canonical(first.session), canonical(second.session)];
    const { call } = await connectTo(host, { assets: switching });
    const error = toolError(await call("insert_html", { parent, html: `<img src="${PHOTO}">` }));
    expect(error).toMatchObject({ kind: "host", reason: "document-changed" });
    expect([canonical(first.session), canonical(second.session)]).toEqual(before);
  });

  test("with no document open, insert_html downloads nothing", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const { call } = await connectTo(failingHost("no-document-open"), { assets: store });
    const error = toolError(
      await call("insert_html", { parent: "p", html: `<img src="${PHOTO}">` }),
    );
    expect(error).toMatchObject({ kind: "host", reason: "no-document-open" });
    expect(requests).toEqual([]);
  });

  test("without an image library, insert_html keeps the import's own diagnostic only", async () => {
    const f = await fixture();
    const result = output<{ nodeIds: string[]; diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", { parent: f.ids.card, html: `<img src="${PHOTO}">` }),
    );
    expect(result.nodeIds).toEqual([]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.reason)).toEqual([
      "unsupported-image-source",
    ]);
  });
});

describe("images: background-image url() and unknown asset references", () => {
  const PHOTO = "https://images.test/photo.png";
  const MISSING = "https://images.test/missing.png";
  const UNKNOWN = `asset://${"0".repeat(64)}`;

  test("insert_html downloads a background url() and stores its asset reference", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<div style="width: 40px; height: 40px; background: url('${PHOTO}') center / cover"></div>` +
          `<div style="background-image: url(${PNG_DATA_URL}), linear-gradient(red, blue)"></div>`,
      }),
    );
    expect(result.diagnostics).toEqual([]);
    const [first, second] = result.nodeIds.map((id) => f.session.document.nodes[id]?.styles);
    expect(first?.["background-image"]).toBe(`url(${PNG_REF})`);
    expect(first?.["background-size"]).toBe("cover");
    expect(second?.["background-image"]).toBe(`url(${PNG_REF}),linear-gradient(red,blue)`);
    expect(requests).toEqual([PHOTO]);
  });

  test("a replacement left with nothing says why its image was not added, once (#129)", async () => {
    const { store } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const error = toolError(
      await f.call("insert_html", { replace: f.ids.label, html: `<img src="${MISSING}">` }),
    );
    expect(error.message).toContain("cannot be reached");
    expect(error.message).not.toContain("only an image of the library is kept");
  });

  test("a background image not added gives one diagnostic, its declaration dropped", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<div style="width: 4px; background-image: url(${MISSING})"></div>` +
          `<p style="background: url(${MISSING}) no-repeat, url(${PHOTO})">Hi</p>` +
          `<div style="background-image: url(/photos/a.png)"></div>`,
      }),
    );
    expect(result.diagnostics).toEqual([
      {
        reason: "image-not-added",
        cause: "unreachable",
        message: expect.stringContaining(MISSING),
        tag: "div",
        attribute: "style",
        property: "background-image",
        value: MISSING,
      },
      {
        reason: "image-not-added",
        cause: "not-allowed",
        message: expect.stringContaining("/photos/a.png"),
        tag: "div",
        attribute: "style",
        property: "background-image",
        value: "/photos/a.png",
      },
    ]);
    expect(result.nodeIds.map((id) => f.session.document.nodes[id]?.styles)).toEqual([
      { width: "4px" },
      {},
      {},
    ]);
    // The same source is requested once, for both declarations.
    expect(requests).toEqual([MISSING, PHOTO]);
  });

  test("img sources and background images share the call's limit", async () => {
    const responses: Record<string, Uint8Array> = {};
    const sources = Array.from(
      { length: MAX_IMAGES_PER_CALL + 1 },
      (_, i) => `https://images.test/${i}.png`,
    );
    for (const source of sources) responses[source] = PNG;
    const { store, requests } = createMemoryAssetStore(responses);
    const f = await fixture({ assets: store });
    const html = sources
      .map((source, i) =>
        i % 2 === 0
          ? `<img src="${source}">`
          : `<div style="background-image: url(${source})"></div>`,
      )
      .join("");
    const result = output<{ diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", { parent: f.ids.card, html }),
    );
    expect(requests).toEqual(sources.slice(0, MAX_IMAGES_PER_CALL));
    expect(
      result.diagnostics
        .filter((diagnostic) => diagnostic.reason === "image-not-added")
        .map((diagnostic) => [diagnostic.value, diagnostic.cause]),
    ).toEqual([[sources[MAX_IMAGES_PER_CALL], "call-limit"]]);
  });

  test("insert_html keeps an asset reference the library lacks, with an unknown-asset diagnostic", async () => {
    const { store } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    output(await f.call("add_image", { source: PHOTO }));
    const result = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<img src="${UNKNOWN}"><img src="${PNG_REF}">` +
          `<div style="background-image: url(${UNKNOWN}), url(${PNG_REF})"></div>`,
      }),
    );
    expect(result.diagnostics).toEqual([
      {
        reason: "unknown-asset",
        message: expect.stringContaining(UNKNOWN),
        tag: "img",
        attribute: "src",
        value: UNKNOWN,
      },
    ]);
    expect(result.nodeIds.map((id) => f.session.document.nodes[id])).toMatchObject([
      { type: "Image", src: UNKNOWN },
      { type: "Image", src: PNG_REF },
      { styles: { "background-image": `url(${UNKNOWN}),url(${PNG_REF})` } },
    ]);
  });

  test("a clone's `style` override is resolved like any style: downloaded, or an unknown asset", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.board,
        html:
          `<od-clone node="${f.ids.row}" style="background-image: url(${PHOTO})"></od-clone>` +
          `<od-clone node="${f.ids.row}" style="background-image: url(${UNKNOWN})"/>`,
      }),
    );
    expect(requests).toEqual([PHOTO]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        reason: "unknown-asset",
        tag: "od-clone",
        attribute: "style",
        property: "background-image",
        value: UNKNOWN,
      }),
    ]);
    expect(result.nodeIds.map((id) => f.session.document.nodes[id]?.styles)).toEqual([
      { "background-image": `url(${PNG_REF})` },
      { "background-image": `url(${UNKNOWN})` },
    ]);
  });

  test("set_styles and insert_html download a background url() beside a token color (#124)", async () => {
    const { store } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const value = `url("${PHOTO}") no-repeat var(--brand)`;
    // Copied: an asymmetric matcher in `toMatchObject` may be written into the object it reads.
    const background = (id: string) => {
      const styles = f.session.document.nodes[id]?.styles ?? {};
      return [styles["background-image"], styles["background-color"]];
    };
    const set = output<{ diagnostics: unknown[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card],
        declarations: [{ property: "background", value }],
      }),
    );
    expect(set.diagnostics).toEqual([]);
    const [image, color] = background(f.ids.card);
    expect(image).toMatch(/^url\(asset:\/\/[0-9a-f]{64}\)$/);
    expect(color).toBe("var(--brand)");
    const inserted = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: `<div style='background: ${value}'>x</div>`,
      }),
    );
    expect(inserted.diagnostics).toEqual([]);
    expect(background(inserted.nodeIds[0] ?? "")).toEqual([image, "var(--brand)"]);
  });

  test("set_styles downloads a background url(), drops one not added, warns on an unknown asset", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ diagnostics: unknown[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card, f.ids.row],
        declarations: [
          { property: "background", value: `url("${PHOTO}") center / cover no-repeat` },
          { property: "background-image", value: `url(${MISSING})` },
          { property: "background-color", value: "red" },
        ],
      }),
    );
    expect(result.diagnostics).toEqual([
      {
        reason: "image-not-added",
        cause: "unreachable",
        message: expect.stringContaining(MISSING),
        property: "background-image",
        value: MISSING,
      },
    ]);
    for (const id of [f.ids.card, f.ids.row]) {
      expect(f.session.document.nodes[id]?.styles).toMatchObject({
        "background-image": `url(${PNG_REF})`,
        "background-size": "cover",
        "background-color": "red",
      });
    }
    expect(requests).toEqual([PHOTO, MISSING]);

    const unknown = output<{ diagnostics: unknown[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card],
        declarations: [{ property: "background-image", value: `url(${UNKNOWN})` }],
      }),
    );
    expect(unknown.diagnostics).toEqual([
      {
        reason: "unknown-asset",
        message: expect.stringContaining(UNKNOWN),
        property: "background-image",
        value: UNKNOWN,
      },
    ]);
    expect(f.session.document.nodes[f.ids.card]?.styles["background-image"]).toBe(
      `url(${UNKNOWN})`,
    );
  });

  test("set_styles with `style` text downloads, drops and warns as with the list", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ diagnostics: unknown[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card, f.ids.row],
        style:
          `background: url("${PHOTO}") center / cover no-repeat; ` +
          `background-image: url(${MISSING}); color: url(${PHOTO}); background-color: red`,
      }),
    );
    // The command's own diagnostics first, then the tool's, as with the list.
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ reason: "invalid-value", property: "color" }),
      {
        reason: "image-not-added",
        cause: "unreachable",
        message: expect.stringContaining(MISSING),
        property: "background-image",
        value: MISSING,
      },
    ]);
    for (const id of [f.ids.card, f.ids.row]) {
      expect(f.session.document.nodes[id]?.styles).toMatchObject({
        "background-image": `url(${PNG_REF})`,
        "background-size": "cover",
        "background-color": "red",
      });
    }
    // A declaration refused anyway (`color`) is never fetched.
    expect(requests).toEqual([PHOTO, MISSING]);

    const unknown = output<{ diagnostics: unknown[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card],
        style: `background-image: url(${UNKNOWN})`,
      }),
    );
    expect(unknown.diagnostics).toEqual([
      {
        reason: "unknown-asset",
        message: expect.stringContaining(UNKNOWN),
        property: "background-image",
        value: UNKNOWN,
      },
    ]);
    expect(f.session.document.nodes[f.ids.card]?.styles["background-image"]).toBe(
      `url(${UNKNOWN})`,
    );
  });

  test("create_artboard downloads the background of its `style`", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeId: string; diagnostics: unknown[] }>(
      await f.call("create_artboard", {
        pageId: f.ids.pageId,
        name: "Hero",
        width: 390,
        height: 844,
        style: `background: url(${PHOTO}) center / cover; background-image: url(${MISSING})`,
      }),
    );
    expect(requests).toEqual([PHOTO, MISSING]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ reason: "image-not-added", property: "background-image" }),
    ]);
    expect(f.session.document.nodes[result.nodeId]?.styles).toMatchObject({
      "background-image": `url(${PNG_REF})`,
      "background-size": "cover",
    });
  });

  test("set_styles downloads nothing for a declaration refused anyway", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ diagnostics: { property: string; reason: string }[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card],
        declarations: [
          { property: "color", value: `url(${PHOTO})` },
          { property: "background-image", value: `url(${PHOTO}) 4px` },
        ],
      }),
    );
    expect(requests).toEqual([]);
    expect(result.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["color", "invalid-value"],
      ["background-image", "invalid-value"],
    ]);
  });

  test("a background url() on an inline element is resolved, in a block or a flex parent", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    output(
      await f.call("set_styles", {
        nodeIds: [f.ids.row],
        declarations: [{ property: "display", value: "flex" }],
      }),
    );
    const block = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: `<div><span style="background-image: url(${PHOTO})">hi</span></div>`,
      }),
    );
    const flex = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.row,
        html: `<span style="background-image: url(${PHOTO})">a</span><span>b</span>`,
      }),
    );
    expect([block.diagnostics, flex.diagnostics]).toEqual([[], []]);
    const withImage = Object.values(f.session.document.nodes).filter(
      (node) => node.styles["background-image"] === `url(${PNG_REF})`,
    );
    expect(withImage.map((node) => [node.type, node.tag])).toEqual([
      ["Text", "span"],
      ["Text", "span"],
    ]);
    expect(requests).toEqual([PHOTO, PHOTO]);
  });

  test("each background declaration is resolved on its own: overrides and fallbacks", async () => {
    const { store } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const result = output<{ nodeIds: string[]; diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          // A later longhand overrides the image only: the color stays.
          `<div style="background: url(${PHOTO}) red; background-image: linear-gradient(red, blue)"></div>` +
          // The later image fails: the earlier one applies.
          `<div style="background-image: url(${PHOTO}); background-image: url(${MISSING})"></div>` +
          // Wholly overridden: nothing to say.
          `<div style="background-image: url(${PHOTO}); background: red"></div>`,
      }),
    );
    expect(result.diagnostics.map((d) => [d.reason, d.value])).toEqual([
      ["image-not-added", MISSING],
    ]);
    const styles = result.nodeIds.map((id) => f.session.document.nodes[id]?.styles);
    expect(styles[0]).toMatchObject({
      "background-color": "red",
      "background-image": "linear-gradient(red,blue)",
    });
    expect(styles[1]).toEqual({ "background-image": `url(${PNG_REF})` });
    expect(styles[2]).toMatchObject({ "background-color": "red", "background-image": "none" });
  });

  test("a color goes with the background whose image was not added, said once (#123)", async () => {
    const { store } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    const background = `url(${MISSING}) center / cover`;
    const expected = [
      ["depends-on-refused", "color", "white"],
      ["image-not-added", "background", MISSING],
    ];
    type Result = {
      nodeId: string;
      nodeIds: string[];
      diagnostics: { reason: string; property: string; value: string }[];
    };
    const refusals = ({ diagnostics }: Result) =>
      diagnostics.map(({ reason, property, value }) => [reason, property, value]);
    const colorOf = (id: string | undefined) => f.session.document.nodes[id ?? ""]?.styles.color;

    const inserted = output<Result>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<div style="background: ${background}; color: white"><p>x</p></div>` +
          `<div style="background: ${background}; background-color: #000; color: white"></div>` +
          `<div style="background: url(${PHOTO}); color: white"></div>`,
      }),
    );
    expect(refusals(inserted)).toEqual(expected);
    expect(inserted.nodeIds.map(colorOf)).toEqual([undefined, "white", "white"]);

    const board = output<Result>(
      await f.call("create_artboard", {
        pageId: f.ids.pageId,
        name: "Hero",
        width: 390,
        height: 844,
        style: `background: ${background}; color: white`,
      }),
    );
    expect(refusals(board)).toEqual(expected);
    expect(colorOf(board.nodeId)).toBeUndefined();

    const before = f.session.document.nodes[f.ids.card]?.styles;
    const set = (write: Record<string, unknown>) =>
      f.call("set_styles", { nodeIds: [f.ids.card], ...write }).then(output<Result>);
    const text = await set({ style: `background: ${background}; color: white` });
    const list = await set({
      declarations: [
        { property: "background", value: background },
        { property: "color", value: "white" },
      ],
    });
    expect([refusals(text), refusals(list)]).toEqual([expected, expected]);
    expect(f.session.document.nodes[f.ids.card]?.styles).toEqual(before);
  });

  test("an image the command would not use is neither fetched nor reported (review of #191)", async () => {
    const { store, requests } = createMemoryAssetStore({ [PHOTO]: PNG });
    const f = await fixture({ assets: store });
    output(await f.call("set_token", { name: "--brand", type: "color", value: "#3366ff" }));
    type Result = { diagnostics: { reason: string }[] };
    const reasons = ({ diagnostics }: Result) => diagnostics.map(({ reason }) => reason);
    const set = (write: Record<string, unknown>) =>
      f.call("set_styles", { nodeIds: [f.ids.card], ...write }).then(output<Result>);
    const insert = (style: string) =>
      f
        .call("insert_html", { parent: f.ids.card, html: `<div style="${style}"></div>` })
        .then(output<Result>);

    const REFUSED_CLIP = "clip-path: path('M0 0h9v9z')";
    // The background goes with its `clip-path`: nothing is downloaded for it.
    const clipped = `${REFUSED_CLIP}; background-image: url(${PHOTO})`;
    await set({ style: clipped });
    await set({
      declarations: [
        { property: "clip-path", value: "path('M0 0h9v9z')" },
        { property: "background-image", value: `url(${PHOTO})` },
      ],
    });
    await insert(clipped);
    // An unknown reference is not said to be kept.
    const unknown = `${REFUSED_CLIP}; background-image: url(${UNKNOWN})`;
    const refused = ["unsupported-function", "depends-on-refused"];
    expect(reasons(await set({ style: unknown }))).toEqual(refused);
    expect(reasons(await insert(unknown))).toEqual(refused);
    // Nor with the shape the node has already: the command refuses the two together (review of #213).
    await set({ style: "clip-path: circle(50%)" });
    await set({ style: clipped });
    expect(reasons(await set({ style: unknown }))).toEqual(refused);
    // The fallback of a token that exists is never used.
    const fallback = `var(--brand, url(${MISSING}))`;
    expect(reasons(await set({ style: `background: ${fallback}` }))).toEqual([]);
    expect(reasons(await insert(`background: ${fallback}`))).toEqual([]);
    expect(f.session.document.nodes[f.ids.card]?.styles["background-color"]).toBe("var(--brand)");
    expect(requests).toEqual([]);
  });

  test("no unknown-asset warning for a reference whose declaration or img was dropped", async () => {
    const { store } = createMemoryAssetStore();
    const f = await fixture({ assets: store });
    const inserted = output<{ diagnostics: Record<string, unknown>[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<div style="background-image: url(${MISSING}), url(${UNKNOWN})"></div>` +
          `<img src="${MISSING}" style="background-image: url(${UNKNOWN})">`,
      }),
    );
    expect(inserted.diagnostics.map((d) => d.reason)).not.toContain("unknown-asset");
    const styled = output<{ diagnostics: Record<string, unknown>[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card],
        declarations: [{ property: "background-image", value: `url(${MISSING}), url(${UNKNOWN})` }],
      }),
    );
    expect(styled.diagnostics.map((d) => d.reason)).toEqual(["image-not-added"]);
  });

  test("set_styles runs in the document open before the download: document-changed", async () => {
    const f = await fixture();
    let token = "first";
    const executed: unknown[] = [];
    const host: DocumentHost = {
      ...f.host,
      current: async () => ({ ok: true, document: token }),
      execute: (name, input, author, options) => {
        executed.push(options?.document);
        return options?.document !== undefined && options.document !== token
          ? Promise.resolve(hostFailure("document-changed"))
          : f.host.execute(name, input, author);
      },
    };
    const { store } = createMemoryAssetStore({ [PHOTO]: PNG });
    const switching: AssetStore = {
      async add(source, options) {
        token = "second";
        return store.add(source, options);
      },
      has: (hash) => store.has(hash),
    };
    const { call } = await connectTo(host, { assets: switching });
    const error = toolError(
      await call("set_styles", {
        nodeIds: [f.ids.card],
        declarations: [{ property: "background-image", value: `url(${PHOTO})` }],
      }),
    );
    expect(error).toMatchObject({ kind: "host", reason: "document-changed" });
    expect(executed).toEqual(["first"]);
  });

  test("without an image library, a background url() is refused as before", async () => {
    const f = await fixture();
    const result = output<{ diagnostics: { property: string; reason: string }[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card],
        declarations: [{ property: "background-image", value: `url(${PHOTO})` }],
      }),
    );
    expect(result.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["background-image", "unsupported-value"],
    ]);
  });
});

describe("set_styles", () => {
  test("applies valid declarations and returns the rejected ones", async () => {
    const f = await fixture();
    const result = output<{ diagnostics: { property: string; reason: string }[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card, f.ids.row],
        declarations: [
          { property: "padding", value: "8px 16px" },
          { property: "float", value: "left" },
          { property: "width", value: "10vw" },
          { property: "color", value: "var(--nope)" },
          { property: "background-color", value: "var(--brand)" },
          { property: "border-top-width", value: null },
        ],
      }),
    );
    expect(result.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["float", "unsupported-property"],
      ["width", "unsupported-unit"],
      ["color", "unknown-token"],
    ]);
    const card = f.session.document.nodes[f.ids.card];
    expect(card?.styles).toEqual({
      "background-color": "var(--brand)",
      "border-top-style": "solid",
      "padding-top": "8px",
      "padding-right": "16px",
      "padding-bottom": "8px",
      "padding-left": "16px",
    });
    expect(f.session.document.nodes[f.ids.row]?.styles["padding-left"]).toBe("16px");
  });

  commandFailures("set_styles", "setStyles", [
    [
      "unknown node",
      (ids) => ({
        nodeIds: [ids.card, "zz-z"],
        declarations: [{ property: "color", value: "red" }],
      }),
      "rejected",
    ],
    ["empty `nodeIds`", () => ({ nodeIds: [], declarations: [] }), "invalid-input"],
  ]);

  test("`style` text sets what the list sets; syntax errors and `!important` are reported as in HTML", async () => {
    const f = await fixture();
    const style =
      "padding: 8px 16px; float: left; color: red !important; width: ; " +
      "background-color: var(--brand)";
    const result = output<{ diagnostics: { property: string; reason: string; value: string }[] }>(
      await f.call("set_styles", { nodeIds: [f.ids.card, f.ids.row], style }),
    );
    expect(result.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["float", "unsupported-property"],
      ["color", "important-not-supported"],
      ["width", "syntax-error"],
    ]);
    // The same diagnostics as a `style` attribute of insert_html.
    const imported = importHtml(`<div style="${style}"></div>`, f.session.document.tokens);
    expect(result.diagnostics.map(({ reason, value }) => [reason, value])).toEqual(
      imported.diagnostics.map(({ reason, value }) => [reason, value ?? ""]),
    );
    for (const id of [f.ids.card, f.ids.row]) {
      expect(f.session.document.nodes[id]?.styles).toMatchObject({
        "background-color": "var(--brand)",
        "padding-top": "8px",
        "padding-left": "16px",
      });
    }
  });

  test("the schema refuses both forms, neither, and a `style` that is not a string", async () => {
    const f = await fixture();
    await expectRefused(f, "set_styles", { nodeIds: [f.ids.card] });
    await expectRefused(f, "set_styles", {
      nodeIds: [f.ids.card],
      style: "color: red",
      declarations: [],
    });
    await expectRefused(f, "set_styles", { nodeIds: [f.ids.card], style: 3 });
    await expectRefused(f, "set_styles", { nodeIds: [f.ids.card], style: null });
  });

  test("the schema refuses declarations that are not a list of { property, value }", async () => {
    const f = await fixture();
    await expectRefused(f, "set_styles", { nodeIds: [f.ids.card], declarations: "color: red" });
    await expectRefused(f, "set_styles", {
      nodeIds: [f.ids.card],
      declarations: [{ property: "color", value: 1 }],
    });
  });
});

describe("set_text", () => {
  test("sets a Text node's text, normalized", async () => {
    const f = await fixture();
    expect(output(await f.call("set_text", { nodeId: f.ids.body, text: "  Send   it " }))).toEqual(
      {},
    );
    expect(f.session.document.nodes[f.ids.body]).toMatchObject({ text: "Send it" });
  });

  commandFailures("set_text", "setText", [
    ["unknown node", () => ({ nodeId: "zz-z", text: "x" }), "rejected"],
    ["a Frame node", (ids) => ({ nodeId: ids.card, text: "x" }), "rejected"],
  ]);

  test("the schema refuses a missing `text`, and `text` with `html`", async () => {
    const f = await fixture();
    await expectRefused(f, "set_text", { nodeId: f.ids.body });
    await expectRefused(f, "set_text", { nodeId: f.ids.body, text: "x", html: "x" });
  });

  test("a newline is a line break; get_node returns it, with the ranges `html` made", async () => {
    const f = await fixture();
    output(await f.call("set_text", { nodeId: f.ids.body, text: "Line one\nLine two" }));
    expect(f.session.document.nodes[f.ids.body]).toMatchObject({ text: "Line one\nLine two" });
    const result = output<{ diagnostics: { reason: string }[] }>(
      await f.call("set_text", {
        nodeId: f.ids.body,
        html: `Send <b>now</b><br><i class="x">ok</i>`,
      }),
    );
    expect(result.diagnostics.map(({ reason }) => reason)).toEqual(["unsupported-attribute"]);
    const { node } = output<{ node: { text: string; ranges: unknown } }>(
      await f.call("get_node", { nodeId: f.ids.body }),
    );
    expect(node.text).toBe("Send now\nok");
    expect(node.ranges).toEqual([
      { start: 5, end: 8, styles: { "font-weight": "bolder" } },
      { start: 9, end: 11, styles: { "font-style": "italic" } },
    ]);
    // Plain text keeps the ranges through a small change.
    output(await f.call("set_text", { nodeId: f.ids.body, text: "Send NOW\nok" }));
    expect(f.session.document.nodes[f.ids.body]).toMatchObject({
      ranges: [
        { start: 5, end: 8, styles: { "font-weight": "bolder" } },
        { start: 9, end: 11, styles: { "font-style": "italic" } },
      ],
    });
  });

  test("refuses `html` that is not inline", async () => {
    const f = await fixture();
    const error = toolError(await f.call("set_text", { nodeId: f.ids.body, html: "<div>x</div>" }));
    expect(error.message).toContain("insert_html");
  });
});

describe("set_text_styles", () => {
  test("styles a part of a text, and says what it refuses", async () => {
    const f = await fixture();
    output(await f.call("set_text", { nodeId: f.ids.body, text: "Send it now" }));
    const result = output<{ diagnostics: { property: string }[] }>(
      await f.call("set_text_styles", {
        nodeId: f.ids.body,
        start: 8,
        end: 11,
        declarations: [
          { property: "font-weight", value: "700" },
          { property: "color", value: "var(--brand)" },
          { property: "padding", value: "4px" },
        ],
      }),
    );
    expect(result.diagnostics.map(({ property }) => property)).toEqual(["padding"]);
    expect(f.session.document.nodes[f.ids.body]).toMatchObject({
      ranges: [{ start: 8, end: 11, styles: { "font-weight": "700", color: "var(--brand)" } }],
    });
  });

  test("takes `style` text too, and refuses both forms or neither", async () => {
    const f = await fixture();
    output(await f.call("set_text", { nodeId: f.ids.body, text: "Send it now" }));
    const result = output<{ diagnostics: { property: string; reason: string }[] }>(
      await f.call("set_text_styles", {
        nodeId: f.ids.body,
        start: 0,
        end: 4,
        style: "font-weight: 700; padding: 4px; color: blue !important",
      }),
    );
    expect(result.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["padding", "unsupported-property"],
      ["color", "important-not-supported"],
    ]);
    expect(f.session.document.nodes[f.ids.body]).toMatchObject({
      ranges: [{ start: 0, end: 4, styles: { "font-weight": "700" } }],
    });
    const at = { nodeId: f.ids.body, start: 0, end: 1 };
    await expectRefused(f, "set_text_styles", at);
    await expectRefused(f, "set_text_styles", { ...at, style: "color: red", declarations: [] });
  });

  commandFailures("set_text_styles", "setTextStyles", [
    [
      "a Frame node",
      (ids) => ({ nodeId: ids.card, start: 0, end: 0, declarations: [] }),
      "rejected",
    ],
    [
      "past the end",
      (ids) => ({ nodeId: ids.body, start: 0, end: 999, declarations: [] }),
      "rejected",
    ],
  ]);
});

describe("insert_html and set_svg: inline svg", () => {
  const ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M5 12h14"/></svg>`;

  test("inserts an svg as one Svg node, strips what is never kept and says so", async () => {
    const f = await fixture();
    const result = output<{ nodeIds: string[]; diagnostics: { reason: string; tag: string }[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html:
          `<svg data-od-name="Arrow" style="width: 24px; color: #3366ff" onload="alert(1)" viewBox="0 0 24 24">` +
          `<script>alert(1)</script><path d="M5 12h14" stroke="currentColor"/></svg>`,
      }),
    );
    expect(result.nodeIds).toHaveLength(1);
    expect(f.session.document.nodes[result.nodeIds[0] as string]).toEqual({
      type: "Svg",
      tag: "svg",
      name: "Arrow",
      styles: { width: "24px", color: "#3366ff" },
      hidden: false,
      locked: false,
      markup: `<svg viewBox="0 0 24 24"><path d="M5 12h14" stroke="currentColor"></path></svg>`,
    });
    expect(result.diagnostics.map(({ reason, tag }) => [reason, tag])).toEqual([
      ["unsupported-attribute", "svg"],
      ["unsupported-element", "script"],
    ]);
  });

  test("set_svg replaces an Svg's markup and returns what it dropped", async () => {
    const f = await fixture();
    const [iconId = ""] = output<{ nodeIds: string[] }>(
      await f.call("insert_html", { parent: f.ids.card, html: ICON }),
    ).nodeIds;
    const result = output<{ diagnostics: { reason: string; tag: string; attribute?: string }[] }>(
      await f.call("set_svg", {
        nodeId: iconId,
        markup: `<svg viewBox="0 0 16 16"><circle r="4" onclick="x()"/><image href="https://example.com/a.png"/></svg>`,
      }),
    );
    expect(result.diagnostics.map(({ reason, tag }) => [reason, tag])).toEqual([
      ["unsupported-attribute", "circle"],
      ["unsupported-element", "image"],
    ]);
    expect(f.session.document.nodes[iconId]).toMatchObject({
      markup: `<svg viewBox="0 0 16 16"><circle r="4"></circle></svg>`,
    });
  });

  test("a token inside the markup is dropped by insert_html and set_svg: no tool misses it (#113)", async () => {
    const f = await fixture();
    const tokenIcon = `<svg viewBox="0 0 24 24"><path d="M5 12h14" stroke="var(--brand)"/></svg>`;
    type Dropped = {
      nodeIds: string[];
      diagnostics: { reason: string; tag: string; message: string }[];
    };
    const inserted = output<Dropped>(
      await f.call("insert_html", { parent: f.ids.card, html: tokenIcon }),
    );
    const [iconId = ""] = inserted.nodeIds;
    expect(inserted.diagnostics.map(({ reason, tag }) => [reason, tag])).toEqual([
      ["unsupported-token", "path"],
    ]);
    expect(inserted.diagnostics[0]?.message).toContain("currentColor");
    const replaced = output<Dropped>(
      await f.call("set_svg", { nodeId: iconId, markup: tokenIcon.replace("stroke", "fill") }),
    );
    expect(replaced.diagnostics.map(({ reason, tag }) => [reason, tag])).toEqual([
      ["unsupported-token", "path"],
    ]);
    expect(f.session.document.nodes[iconId]).toMatchObject({
      markup: `<svg viewBox="0 0 24 24"><path d="M5 12h14"></path></svg>`,
    });
    const found = output<{ matches: { id: string }[] }>(
      await f.call("find_nodes", { token: "--brand" }),
    );
    expect(found.matches).toEqual([]);
    // Nothing on the canvas draws with it any more: deleting it changes no pixel.
    expect(output(await f.call("delete_token", { name: "--brand" }))).toEqual({});
  });

  test("an icon painted with a token through its `color` is seen by find_nodes, delete_token and set_token", async () => {
    const f = await fixture();
    output(await f.call("set_token", { name: "--accent", type: "color", value: "var(--brand)" }));
    const [iconId = ""] = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: `<svg style="color: var(--accent)" viewBox="0 0 24 24"><path d="M5 12h14" stroke="currentColor"/></svg>`,
      }),
    ).nodeIds;
    const found = output<{ matches: { id: string }[] }>(
      await f.call("find_nodes", { token: "--accent" }),
    );
    expect(found.matches.map((match) => match.id)).toEqual([iconId]);
    expect(toolError(await f.call("delete_token", { name: "--accent" })).message).toContain(
      "still used",
    );
    // `--brand` reaches the icon through the alias.
    expect(toolError(await f.call("delete_token", { name: "--brand" })).message).toContain(
      "--accent",
    );
    output(await f.call("add_mode", { name: "dark" }));
    output(
      await f.call("set_token", { name: "--brand", type: "color", value: "#000000", mode: "dark" }),
    );
    expect(f.session.document.tokens.items["--brand"]?.values).toEqual({
      default: "#f7931a",
      dark: "#000000",
    });
  });

  test("a token written in a shorthand or with a fallback is seen by find_nodes, delete_token and renameToken (#124)", async () => {
    const f = await fixture();
    output(await f.call("set_token", { name: "--pad", type: "dimension", value: "8px" }));
    output(await f.call("set_token", { name: "--line", type: "color", value: "#d0d5dd" }));
    const html =
      `<div style="padding: var(--pad) 0; border: 1px solid var(--line, red)">a</div>` +
      `<div style="gap: var(--pad, 4px); background: var(--brand)">b</div>`;
    const inserted = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", { parent: f.ids.card, html }),
    );
    expect(inserted.diagnostics).toEqual([]);
    const [first = "", second = ""] = inserted.nodeIds;
    const find = async (token: string) =>
      output<{ matches: { id: string }[] }>(await f.call("find_nodes", { token })).matches.map(
        (match) => match.id,
      );
    expect(await find("--pad")).toEqual([first, second]);
    expect(await find("--line")).toEqual([first]);
    expect(await find("--brand")).toContain(second);
    expect(toolError(await f.call("delete_token", { name: "--pad" })).message).toContain(
      "still used",
    );
    expect(toolError(await f.call("delete_token", { name: "--line" })).message).toContain(
      "still used",
    );
    // Renaming is the panel's (no MCP tool): the command rewrites every longhand.
    const renamed = f.session.execute(
      "renameToken",
      { name: "--pad", newName: "--gap" },
      { author: { kind: "human" }, time: 0 },
    );
    expect(renamed.ok).toBe(true);
    expect(f.session.document.nodes[first]?.styles).toMatchObject({
      "padding-top": "var(--gap)",
      "padding-bottom": "var(--gap)",
      "padding-left": "0",
    });
    expect(f.session.document.nodes[second]?.styles).toMatchObject({
      "row-gap": "var(--gap)",
      "column-gap": "var(--gap)",
    });
    expect(await find("--gap")).toEqual([first, second]);
  });

  test("a token in the border of one side is seen by find_nodes, its color search and the exports (#119)", async () => {
    const f = await fixture();
    output(await f.call("set_token", { name: "--line", type: "color", value: "#d0d5dd" }));
    const border = "border-top: 1px solid var(--line)";
    const inserted = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.card,
        html: `<div style="${border}">a</div>`,
      }),
    );
    expect(inserted.diagnostics).toEqual([]);
    const [id = ""] = inserted.nodeIds;
    const find = async (args: object) =>
      output<{ matches: { id: string; via?: string[] }[] }>(
        await f.call("find_nodes", { ...args }),
      ).matches.map((match) => [match.id, match.via]);
    expect(await find({ token: "--line" })).toEqual([[id, undefined]]);
    expect(await find({ value: "#D0D5DD" })).toEqual([[id, ["var(--line)"]]]);
    expect(await find({ property: "border-top", value: "#d0d5dd" })).toEqual([
      [id, ["var(--line)"]],
    ]);
    // What is read is what can be written.
    const read = JSON.stringify(output(await f.call("get_node", { nodeId: id, compact: true })));
    expect(read).toContain("1px solid var(--line)");
    const exported = JSON.stringify((await f.call("export_html", { nodeId: id })).content);
    expect(exported).toContain(border);
  });

  test("a fallback of an unknown token is stored in its place, with a diagnostic (#124)", async () => {
    const f = await fixture();
    const result = output<{ diagnostics: { reason: string; message: string }[] }>(
      await f.call("set_styles", {
        nodeIds: [f.ids.card],
        declarations: [
          { property: "color", value: "var(--nope, #ff0000)" },
          { property: "padding", value: "var(--nope, 4px 8px)" },
        ],
      }),
    );
    expect(result.diagnostics.map(({ reason }) => reason)).toEqual([
      "var-fallback-used",
      "var-fallback-used",
    ]);
    expect(f.session.document.nodes[f.ids.card]?.styles).toMatchObject({
      color: "#ff0000",
      "padding-top": "4px",
      "padding-left": "8px",
    });
  });

  commandFailures("set_svg", "setSvg", [
    ["unknown node", () => ({ nodeId: "zz-z", markup: ICON }), "rejected"],
    ["a Frame node", (ids) => ({ nodeId: ids.card, markup: ICON }), "rejected"],
  ]);

  test("set_svg refuses markup with no svg element", async () => {
    const f = await fixture();
    const [iconId = ""] = output<{ nodeIds: string[] }>(
      await f.call("insert_html", { parent: f.ids.card, html: ICON }),
    ).nodeIds;
    expect(toolError(await f.call("set_svg", { nodeId: iconId, markup: "<p>x</p>" }))).toEqual({
      kind: "command",
      reason: "rejected",
      message: "The markup holds no `<svg>` element.",
    });
  });

  test("the schema refuses a missing `markup`", async () => {
    const f = await fixture();
    await expectRefused(f, "set_svg", { nodeId: f.ids.card });
  });

  test("get_node returns an Svg's markup, and get_tree its type", async () => {
    const f = await fixture();
    const [iconId = ""] = output<{ nodeIds: string[] }>(
      await f.call("insert_html", { parent: f.ids.board, html: ICON }),
    ).nodeIds;
    const { node } = output<{ node: Record<string, unknown> }>(
      await f.call("get_node", { nodeId: iconId }),
    );
    expect(node).toMatchObject({
      id: iconId,
      type: "Svg",
      tag: "svg",
      markup: `<svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M5 12h14"></path></svg>`,
      children: [],
    });
    expect(node.text).toBeUndefined();
    const tree = output<{ node: TreeEntry }>(
      await f.call("get_tree", { nodeId: f.ids.board, depth: 1 }),
    );
    expect(tree.node.children?.at(-1)).toEqual({
      id: iconId,
      name: "Icon",
      named: false,
      type: "Svg",
      tag: "svg",
      childCount: 0,
    });
  });
});

/** The diagnostic of an `index` past the end, read as `used` (#129). */
const clamped = (index: number, used: number) => ({
  reason: "index-clamped",
  index,
  used,
  message: expect.stringContaining("placed at the end"),
});

describe("move_nodes", () => {
  test("moves nodes under another parent at an index", async () => {
    const f = await fixture();
    expect(
      output(await f.call("move_nodes", { nodeIds: [f.ids.row], parent: f.ids.board, index: 0 })),
    ).toEqual({
      moved: [{ id: f.ids.row, parent: f.ids.board, index: 0 }],
      affectedParents: [
        { id: f.ids.board, childCount: 3, children: [f.ids.row, f.ids.card, f.ids.para] },
        { id: f.ids.card, childCount: 1, children: [f.ids.body] },
      ],
    });
    expect(f.session.document.relations[f.ids.row]?.parent).toBe(f.ids.board);
    expect(getChildren(f.session.document, f.ids.board)).toEqual([
      f.ids.row,
      f.ids.card,
      f.ids.para,
    ]);
  });

  test("an index past the end is the end, said in an `index-clamped` diagnostic (#129)", async () => {
    const f = await fixture();
    // The board holds Card and Lead: Row moved there goes third.
    expect(
      output(await f.call("move_nodes", { nodeIds: [f.ids.row], parent: f.ids.board, index: 9 })),
    ).toMatchObject({
      moved: [{ id: f.ids.row, parent: f.ids.board, index: 2 }],
      diagnostics: [clamped(9, 2)],
    });
    expect(getChildren(f.session.document, f.ids.board).at(-1)).toBe(f.ids.row);
    const inserted = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", { parent: f.ids.board, index: 40, html: "<p>x</p>" }),
    );
    expect(inserted.diagnostics).toEqual([clamped(40, 3)]);
    expect(getChildren(f.session.document, f.ids.board).at(-1)).toBe(inserted.nodeIds[0]);
    const copied = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("duplicate_nodes", { nodeIds: [f.ids.label], parent: f.ids.board, index: 5 }),
    );
    expect(copied.diagnostics).toEqual([clamped(5, 4)]);
    expect(output(await f.call("move_page", { pageId: f.ids.pageId, index: 3 }))).toEqual({
      diagnostics: [clamped(3, 0)],
    });
    expect(output(await f.call("move_mode", { name: "default", index: 1 }))).toEqual({
      diagnostics: [clamped(1, 0)],
    });
  });

  commandFailures("move_nodes", "moveNodes", [
    ["unknown node", (ids) => ({ nodeIds: ["zz-z"], parent: ids.board }), "rejected"],
    ["unknown parent", (ids) => ({ nodeIds: [ids.row], parent: "zz-z" }), "rejected"],
    ["into itself", (ids) => ({ nodeIds: [ids.card], parent: ids.row }), "rejected"],
    [
      "a Text node as parent",
      (ids) => ({ nodeIds: [ids.row], parent: ids.body }),
      "rejected",
      "is not a Frame",
    ],
    [
      "fractional index",
      (ids) => ({ nodeIds: [ids.row], parent: ids.board, index: 0.5 }),
      "invalid-input",
    ],
    [
      "a nesting violation",
      (ids) => ({ nodeIds: [ids.row], parent: ids.para }),
      "rejected",
      "cannot be inside a `p`",
    ],
    [
      "the same ID twice",
      (ids) => ({ nodeIds: [ids.row, ids.row], parent: ids.board }),
      "invalid-input",
    ],
    ["empty `nodeIds`", (ids) => ({ nodeIds: [], parent: ids.board }), "invalid-input"],
    [
      "negative index",
      (ids) => ({ nodeIds: [ids.row], parent: ids.board, index: -1 }),
      "invalid-input",
    ],
  ]);

  test("the schema refuses `nodeIds` that is not a list", async () => {
    const f = await fixture();
    await expectRefused(f, "move_nodes", { nodeIds: f.ids.row, parent: f.ids.board });
  });
});

describe("delete_nodes", () => {
  test("deletes nodes with their descendants and returns the roots and a count", async () => {
    const f = await fixture();
    const result = output<{ deleted: string[]; deletedCount: number }>(
      await f.call("delete_nodes", { nodeIds: [f.ids.label, f.ids.row] }),
    );
    expect(result).toEqual({ deleted: [f.ids.row], deletedCount: 2 });
    expect(f.session.document.nodes[f.ids.label]).toBeUndefined();
  });

  commandFailures("delete_nodes", "deleteNodes", [
    ["unknown node", (ids) => ({ nodeIds: [ids.row, "zz-z"] }), "rejected"],
    ["a page ID", (ids) => ({ nodeIds: [ids.pageId] }), "rejected"],
    ["empty `nodeIds`", () => ({ nodeIds: [] }), "invalid-input"],
  ]);

  test("the schema refuses a missing `nodeIds`", async () => {
    const f = await fixture();
    await expectRefused(f, "delete_nodes", {});
  });
});

describe("create_page", () => {
  test("adds a page and returns its ID", async () => {
    const f = await fixture();
    const { pageId } = output<{ pageId: string }>(await f.call("create_page", { name: "Two" }));
    expect(f.session.document.pages[pageId]?.name).toBe("Two");
  });

  commandFailures("create_page", "createPage", [
    ["an empty name", () => ({ name: "" }), "invalid-input"],
    ["a control character in the name", () => ({ name: "a\nb" }), "invalid-input"],
  ]);

  test("the schema refuses a non-string name", async () => {
    const f = await fixture();
    await expectRefused(f, "create_page", { name: 3 });
  });
});

describe("create_artboard", () => {
  test("adds a sized white flex-column artboard at the end of the page", async () => {
    const f = await fixture();
    const { nodeId } = output<{ nodeId: string }>(
      await f.call("create_artboard", {
        pageId: f.ids.pageId,
        name: "Desk",
        width: 1440,
        height: 900,
      }),
    );
    expect(f.session.document.relations[nodeId]?.parent).toBe(f.ids.pageId);
    expect(f.session.document.nodes[nodeId]?.styles).toEqual({
      "background-color": "#ffffff",
      "box-sizing": "border-box",
      display: "flex",
      "flex-direction": "column",
      height: "900px",
      position: "relative",
      width: "1440px",
    });
  });

  const size = { width: 390, height: 844 };
  commandFailures("create_artboard", "createArtboard", [
    ["a node ID as `pageId`", (ids) => ({ pageId: ids.board, name: "B", ...size }), "rejected"],
    ["an unknown page", () => ({ pageId: "zz-z", name: "B", ...size }), "rejected"],
    ["an invalid name", (ids) => ({ pageId: ids.pageId, name: "", ...size }), "invalid-input"],
    [
      "a zero width",
      (ids) => ({ pageId: ids.pageId, name: "B", width: 0, height: 1 }),
      "invalid-input",
    ],
    [
      "a negative height",
      (ids) => ({ pageId: ids.pageId, name: "B", width: 1, height: -5 }),
      "invalid-input",
    ],
  ]);

  test("the schema refuses a non-numeric size", async () => {
    const f = await fixture();
    await expectRefused(f, "create_artboard", {
      pageId: f.ids.pageId,
      name: "B",
      width: "390",
      height: 844,
    });
  });

  test("`style` adds styles in the same call and reports what it refuses (#150)", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const result = output<{ nodeId: string; diagnostics: { property: string; reason: string }[] }>(
      await f.call("create_artboard", {
        pageId: f.ids.pageId,
        name: "Styled",
        width: 390,
        height: 844,
        style:
          "background-color: var(--brand); padding: 24px; width: 100px; " +
          "white-space: pre; float: left",
      }),
    );
    expect(result.diagnostics.map(({ property, reason }) => [property, reason])).toEqual([
      ["width", "unsupported-property"],
      ["float", "unsupported-property"],
      ["white-space", "unsupported-value"],
    ]);
    expect(f.session.document.nodes[result.nodeId]?.styles).toMatchObject({
      "background-color": "var(--brand)",
      "padding-top": "24px",
      width: "390px",
      height: "844px",
    });
    // One write, one undo step.
    f.session.undo();
    expect(canonical(f.session)).toBe(before);
    await expectRefused(f, "create_artboard", {
      pageId: f.ids.pageId,
      name: "B",
      width: 1,
      height: 1,
      style: 3,
    });
  });
});

describe("set_token", () => {
  test("creates a token, then changes its value", async () => {
    const f = await fixture();
    expect(
      output(await f.call("set_token", { name: "--ink", type: "color", value: "#111" })),
    ).toEqual({});
    output(await f.call("set_token", { name: "--ink", type: "color", value: "#222" }));
    expect(f.session.document.tokens.items["--ink"]).toEqual({
      type: "color",
      values: { default: "#222" },
    });
  });

  commandFailures("set_token", "setToken", [
    ["an invalid name", () => ({ name: "ink", type: "color", value: "#111" }), "invalid-input"],
    ["an unknown type", () => ({ name: "--ink", type: "colour", value: "#111" }), "invalid-input"],
    [
      "a value of another type",
      () => ({ name: "--ink", type: "color", value: "8px" }),
      "invalid-input",
    ],
    ["a type change", () => ({ name: "--brand", type: "dimension", value: "8px" }), "rejected"],
    [
      "a value a style using it does not accept",
      () => ({ name: "--space", type: "dimension", value: "50%" }),
      "rejected",
    ],
  ]);

  test("the schema refuses a non-string value", async () => {
    const f = await fixture();
    await expectRefused(f, "set_token", { name: "--ink", type: "color", value: 1 });
    await expectRefused(f, "set_token", { name: "--ink", type: "color", value: "red", mode: 1 });
  });

  test("with `mode`, changes that mode only; without, the first mode, as before modes", async () => {
    const f = await fixture();
    output(await f.call("add_mode", { name: "dark" }));
    output(
      await f.call("set_token", { name: "--brand", type: "color", value: "#000", mode: "dark" }),
    );
    output(await f.call("set_token", { name: "--brand", type: "color", value: "#fff" }));
    output(await f.call("set_token", { name: "--ink", type: "color", value: "var(--brand)" }));
    expect(f.session.document.tokens.items["--brand"]?.values).toEqual({
      default: "#fff",
      dark: "#000",
    });
    expect(f.session.document.tokens.items["--ink"]?.values).toEqual({
      default: "var(--brand)",
      dark: "var(--brand)",
    });
  });
});

describe("token modes: add_mode, rename_mode, delete_mode, move_mode", () => {
  test("add, rename, move and delete a mode; one undo brings back a deleted mode's values", async () => {
    const f = await fixture();
    output(await f.call("add_mode", { name: "dark" }));
    output(
      await f.call("set_token", { name: "--brand", type: "color", value: "#000", mode: "dark" }),
    );
    output(await f.call("rename_mode", { name: "dark", newName: "night" }));
    output(await f.call("move_mode", { name: "night", index: 0 }));
    expect(f.session.document.tokens.modes).toEqual(["night", "default"]);
    const before = canonical(f.session);
    output(await f.call("delete_mode", { name: "default" }));
    expect(f.session.document.tokens.items["--brand"]?.values).toEqual({ night: "#000" });
    expect(f.session.undo().ok).toBe(true);
    expect(canonical(f.session)).toBe(before);
  });

  commandFailures("add_mode", "addMode", [
    ["a mode that exists", () => ({ name: "default" }), "rejected", "already exists"],
    ["a name with a space at an end", () => ({ name: "dark " }), "invalid-input", "mode name"],
  ]);
  commandFailures("rename_mode", "renameMode", [
    ["an unknown mode", () => ({ name: "dark", newName: "night" }), "rejected", "no mode"],
    ["an empty name", () => ({ name: "default", newName: "" }), "invalid-input", "newName"],
  ]);
  commandFailures("delete_mode", "deleteMode", [
    ["the first mode", () => ({ name: "default" }), "rejected", "first mode"],
    ["an unknown mode", () => ({ name: "dark" }), "rejected", "no mode"],
  ]);
  commandFailures("move_mode", "moveMode", [
    ["a negative index", () => ({ name: "default", index: -1 }), "invalid-input", "index"],
  ]);

  test("the schemas refuse a missing name or a non-numeric index", async () => {
    const f = await fixture();
    await expectRefused(f, "add_mode", {});
    await expectRefused(f, "rename_mode", { name: "default" });
    await expectRefused(f, "delete_mode", { name: 1 });
    await expectRefused(f, "move_mode", { name: "default", index: "0" });
  });
});

describe("get_tokens", () => {
  test("returns the modes, and every token with its type and values, by name", async () => {
    const f = await fixture();
    expect(output(await f.call("get_tokens"))).toEqual({
      modes: ["default"],
      tokens: [
        { name: "--brand", type: "color", value: "#f7931a", values: { default: "#f7931a" } },
        { name: "--space", type: "dimension", value: "8px", values: { default: "8px" } },
      ],
    });
  });

  test("gives each mode's value, and for an alias its target and resolved value", async () => {
    const f = await fixture();
    output(await f.call("add_mode", { name: "dark" }));
    output(await f.call("set_token", { name: "--accent", type: "color", value: "var(--brand)" }));
    output(
      await f.call("set_token", { name: "--accent", type: "color", value: "#000", mode: "dark" }),
    );
    const { modes, tokens } = output<{ modes: string[]; tokens: unknown[] }>(
      await f.call("get_tokens"),
    );
    expect(modes).toEqual(["default", "dark"]);
    expect(tokens[0]).toEqual({
      name: "--accent",
      type: "color",
      value: "var(--brand)",
      values: { default: "var(--brand)", dark: "#000" },
      aliases: { default: "--brand" },
      resolved: { default: "#f7931a", dark: "#000" },
    });
  });

  test("the schema refuses an unknown argument", async () => {
    const f = await fixture();
    await expectRefused(f, "get_tokens", { mode: "dark" });
  });
});

/** Three pages, with artboards; the artboards of page B are then reordered. */
async function threePages() {
  const { session, host } = memoryFixture();
  const connection = await connectTo(host);
  const call = connection.call;
  const page = async (name: string) =>
    output<{ pageId: string }>(await call("create_page", { name })).pageId;
  const artboard = async (pageId: string, name: string) =>
    output<{ nodeId: string }>(
      await call("create_artboard", { pageId, name, width: 390, height: 844 }),
    ).nodeId;
  const a = await page("A");
  const b = await page("B");
  const c = await page("C");
  const a1 = await artboard(a, "A1");
  const b1 = await artboard(b, "B1");
  const b2 = await artboard(b, "B2");
  const b3 = await artboard(b, "B3");
  output(await call("move_nodes", { nodeIds: [b3], parent: b, index: 0 }));
  return { session, call, a, b, c, a1, b1, b2, b3 };
}

/** A `get_tree` entry for an empty artboard of `threePages`, `x` px from the left. */
const emptyArtboard = (id: string, name: string, x = 0): TreeEntry => ({
  id,
  name,
  type: "Frame",
  tag: "div",
  childCount: 0,
  x,
  y: 0,
  width: 390,
  height: 844,
});

describe("get_tree", () => {
  test("without `nodeId`: every page in order, each with its artboards in order", async () => {
    const t = await threePages();
    const { pages } = output<{ pages: TreeEntry[] }>(await t.call("get_tree"));
    expect(pages).toEqual([
      { id: t.a, name: "A", type: "Page", childCount: 1, children: [emptyArtboard(t.a1, "A1")] },
      {
        id: t.b,
        name: "B",
        type: "Page",
        childCount: 3,
        children: [
          emptyArtboard(t.b3, "B3", 940),
          emptyArtboard(t.b1, "B1"),
          emptyArtboard(t.b2, "B2", 470),
        ],
      },
      { id: t.c, name: "C", type: "Page", childCount: 0, children: [] },
    ]);
  });

  test("`depth` cuts where asked, and `childCount` still tells what is below", async () => {
    const f = await fixture();
    const top = output<{ pages: TreeEntry[] }>(await f.call("get_tree", { depth: 0 }));
    expect(top.pages).toEqual([{ id: f.ids.pageId, name: "Wallet", type: "Page", childCount: 1 }]);

    const { node } = output<{ node: TreeEntry }>(
      await f.call("get_tree", { nodeId: f.ids.board, depth: 2 }),
    );
    expect(node).toEqual({
      id: f.ids.board,
      name: "Board",
      type: "Frame",
      tag: "div",
      childCount: 2,
      x: 0,
      y: 0,
      width: 390,
      height: 844,
      children: [
        {
          id: f.ids.card,
          name: "Card",
          type: "Frame",
          tag: "div",
          childCount: 2,
          children: [
            { id: f.ids.body, name: "Body", type: "Text", tag: "p", childCount: 0, text: "Hello" },
            { id: f.ids.row, name: "Row", type: "Frame", tag: "div", childCount: 1 },
          ],
        },
        {
          id: f.ids.para,
          name: "Lead",
          type: "Frame",
          tag: "p",
          childCount: 1,
          children: [
            {
              id: f.ids.leadText,
              name: "LeadText",
              type: "Text",
              tag: "span",
              childCount: 0,
              text: "x",
            },
          ],
        },
      ],
    });

    const page = output<{ node: TreeEntry }>(await f.call("get_tree", { nodeId: f.ids.pageId }));
    expect(page.node.children?.map((child) => child.id)).toEqual([f.ids.board]);
    expect(page.node.children?.[0]?.children).toBeUndefined();
  });

  test("cuts long text at a fixed length, and marks it", async () => {
    const f = await fixture();
    const long = "🎨".repeat(TREE_TEXT_LIMIT + 20);
    output(await f.call("set_text", { nodeId: f.ids.body, text: long }));
    output(await f.call("set_text", { nodeId: f.ids.label, text: "x".repeat(TREE_TEXT_LIMIT) }));
    const body = output<{ node: TreeEntry }>(await f.call("get_tree", { nodeId: f.ids.body }));
    expect(body.node.text).toBe("🎨".repeat(TREE_TEXT_LIMIT));
    expect(body.node.textCut).toBe(true);
    const label = output<{ node: TreeEntry }>(await f.call("get_tree", { nodeId: f.ids.label }));
    expect(label.node.text).toBe("x".repeat(TREE_TEXT_LIMIT));
    expect(label.node.textCut).toBeUndefined();
  });

  test("an unknown `nodeId` is an error", async () => {
    const f = await fixture();
    expect(toolError(await f.call("get_tree", { nodeId: "zz-z" }))).toEqual({
      kind: "read",
      reason: "unknown-node",
      message: `\`zz-z\` is not a page or a node. ${recoveryHint(["zz-z"], [])}`,
    });
  });

  test("lists at most `MAX_TREE_DEPTH` levels, so a very deep tree still serializes", async () => {
    const { session, host } = memoryFixture();
    const human = { author: { kind: "human" } as const, time: 0 };
    const page = session.execute("createPage", { name: "Deep" }, human);
    if (!page.ok) throw new Error(page.message);
    // 20,000 nested frames: deeper than JSON serialization can go without a depth bound.
    const inserted = session.execute(
      "insertHtml",
      { parent: page.output.pageId, html: "<div>".repeat(20_000) },
      human,
    );
    if (!inserted.ok) throw new Error(inserted.message);
    const { call } = await connectTo(host);
    const { node } = output<{ node: TreeEntry }>(
      await call("get_tree", { nodeId: inserted.output.nodeIds[0], depth: MAX_TREE_DEPTH }),
    );
    let deepest = node;
    for (let level = 0; level < MAX_TREE_DEPTH; level++) {
      deepest = deepest.children?.[0] as TreeEntry;
    }
    expect(deepest).toMatchObject({ childCount: 1 });
    expect(deepest.children).toBeUndefined();
    expectSchemaRefusal(
      await call("get_tree", { nodeId: inserted.output.nodeIds[0], depth: MAX_TREE_DEPTH + 1 }),
    );
  });

  test("the schema refuses a negative or fractional `depth`", async () => {
    const f = await fixture();
    await expectRefused(f, "get_tree", { depth: -1 });
    await expectRefused(f, "get_tree", { depth: 1.5 });
  });
});

describe("get_node", () => {
  test("returns a node's full styles, parent, index and child IDs", async () => {
    const f = await fixture();
    const { node } = output<{ node: unknown }>(await f.call("get_node", { nodeId: f.ids.card }));
    expect(node).toEqual({
      id: f.ids.card,
      type: "Frame",
      name: "Card",
      tag: "div",
      styles: { "border-top-width": "var(--space)", "border-top-style": "solid" },
      hidden: false,
      locked: false,
      parent: f.ids.board,
      index: 0,
      children: [f.ids.body, f.ids.row],
    });
    const text = output<{ node: unknown }>(await f.call("get_node", { nodeId: f.ids.row }));
    expect(text.node).toMatchObject({ index: 1, children: [f.ids.label] });
    const label = output<{ node: unknown }>(await f.call("get_node", { nodeId: f.ids.label }));
    expect(label.node).toMatchObject({ type: "Text", tag: "span", text: "A", children: [] });
  });

  test("returns an Image's type and source, and get_tree its type", async () => {
    const f = await fixture();
    const [imageId = ""] = output<{ nodeIds: string[] }>(
      await f.call("insert_html", {
        parent: f.ids.board,
        html: `<img data-od-name="Logo" src="${ASSET}" style="object-fit: cover">`,
      }),
    ).nodeIds;
    const { node } = output<{ node: unknown }>(await f.call("get_node", { nodeId: imageId }));
    expect(node).toEqual({
      id: imageId,
      type: "Image",
      name: "Logo",
      tag: "img",
      styles: { "object-fit": "cover" },
      src: ASSET,
      hidden: false,
      locked: false,
      parent: f.ids.board,
      index: 2,
      children: [],
    });
    const tree = output<{ node: TreeEntry }>(
      await f.call("get_tree", { nodeId: f.ids.board, depth: 1 }),
    );
    expect(tree.node.children?.at(-1)).toEqual({
      id: imageId,
      name: "Logo",
      type: "Image",
      tag: "img",
      childCount: 0,
    });
  });

  test("returns the page form for a page ID", async () => {
    const f = await fixture();
    const { node } = output<{ node: unknown }>(await f.call("get_node", { nodeId: f.ids.pageId }));
    expect(node).toEqual({
      id: f.ids.pageId,
      type: "Page",
      name: "Wallet",
      index: 0,
      children: [f.ids.board],
    });
  });

  test("an unknown ID is an error", async () => {
    const f = await fixture();
    expect(toolError(await f.call("get_node", { nodeId: "zz-z" }))).toMatchObject({
      kind: "read",
      reason: "unknown-node",
    });
  });

  test("the schema refuses a missing `nodeId`", async () => {
    const f = await fixture();
    await expectRefused(f, "get_node", {});
  });
});

/** Arguments every tool's schema accepts. The host fails before anything reads them. */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  insert_html: { parent: "p", html: "<p>x</p>" },
  set_styles: { nodeIds: ["n"], declarations: [{ property: "color", value: "red" }] },
  set_text: { nodeId: "n", text: "x" },
  set_text_styles: { nodeId: "n", start: 0, end: 1, declarations: [] },
  set_svg: { nodeId: "n", markup: "<svg></svg>" },
  move_nodes: { nodeIds: ["n"], parent: "p" },
  delete_nodes: { nodeIds: ["n"] },
  create_page: { name: "P" },
  create_artboard: { pageId: "p", name: "B", width: 1, height: 1 },
  get_tree: {},
  get_node: { nodeId: "n" },
  screenshot: { nodeId: "n" },
  export_html: { nodeId: "n" },
  export_file: { nodeIds: ["n"], path: "/a.png", format: "png" },
  get_jsx: { nodeId: "n" },
  get_tailwind: { nodeId: "n" },
  get_tokens: {},
  set_token: { name: "--a", type: "color", value: "red" },
  set_tokens: { tokens: [{ name: "--a", type: "color", value: "red" }] },
  add_image: { source: PNG_DATA_URL },
  list_fonts: {},
  add_google_font: { family: "Inter" },
  delete_token: { name: "--a" },
  add_mode: { name: "dark" },
  rename_mode: { name: "dark", newName: "night" },
  delete_mode: { name: "dark" },
  move_mode: { name: "dark", index: 0 },
  render_modes: { artboardId: "n" },
  duplicate_nodes: { nodeIds: ["n"] },
  create_variants: { artboardId: "n", count: 1 },
  set_node_props: { nodeIds: ["n"], hidden: true },
  rename_page: { pageId: "p", name: "P" },
  delete_page: { pageId: "p" },
  move_page: { pageId: "p", index: 0 },
  find_nodes: { name: "x" },
  get_guide: {},
  get_computed_styles: { nodeIds: ["n"] },
  lint: { nodeId: "n" },
  render_breakpoints: { artboardId: "n" },
  get_accessibility_tree: { nodeId: "n" },
  get_document_info: {},
  get_notes: {},
  set_notes: { text: "Calm." },
  open_file: { path: "/a.opendesign" },
  create_file: { path: "/a.opendesign" },
  list_files: {},
  get_selection: {},
  start_working_on_nodes: { nodeIds: ["n"] },
  finish_working_on_nodes: {},
  undo_my_changes: {},
  undo_comment_changes: { commentId: "c" },
  checkpoint: { name: "x" },
  list_checkpoints: {},
  begin_transaction: {},
  get_transaction_diff: { transactionId: "t" },
  commit_transaction: { transactionId: "t" },
  rollback_transaction: {},
  wait_for_changes: { timeoutMs: 0 },
  get_comments: {},
  claim_comment: { commentId: "c" },
  release_comment: { commentId: "c" },
  reply_to_comment: { commentId: "c", text: "x" },
  resolve_comment: { commentId: "c" },
};

describe("host failures", () => {
  test("a write the user's gesture kept waiting is `busy`: nothing changed, call again", async () => {
    const { call } = await connectTo(failingHost("busy"));
    const error = toolError(await call("create_page", { name: "Home" }));
    expect(error).toMatchObject({ kind: "host", reason: "busy" });
    expect(error.message).toContain("nothing was changed");
  });

  test("every tool has arguments for the host failure tests", () => {
    expect(Object.keys(VALID_ARGS).toSorted()).toEqual(TOOLS.map((tool) => tool.name).toSorted());
  });

  test.each(["no-document-open", "renderer-unavailable"] as const)(
    "every tool that needs a document returns `%s` from a host in that state; the others work",
    async (reason) => {
      const { store } = createMemoryAssetStore();
      const { renderer, requests, measures, trees } = fakeRenderer();
      const { app } = fakeApp();
      const { files, written } = fakeFiles();
      const fonts = createMemoryFontService([], [{ family: "Inter", faces: [] }]);
      const host = failingHost(reason);
      const { call } = await connectTo(host, {
        assets: store,
        renderer,
        app,
        fonts,
        transactions: createTransactions(),
        files,
      });
      const needing = TOOLS.filter((tool) => tool.needs.includes("document"));
      const others = TOOLS.filter((tool) => !tool.needs.includes("document"));
      expect(others.map((tool) => tool.name)).toEqual([
        "add_image",
        "list_fonts",
        "add_google_font",
        "get_guide",
        "get_document_info",
        "open_file",
        "create_file",
        "list_files",
        "rollback_transaction",
      ]);
      const working = others.filter((tool) => tool.name !== "rollback_transaction");
      const successes = await Promise.all(
        working.map(async (tool) => output(await call(tool.name, VALID_ARGS[tool.name]))),
      );
      expect(successes).toHaveLength(working.length);
      // Reached without the document: there is just no transaction to drop.
      expect(toolError(await call("rollback_transaction", {}))).toMatchObject({
        kind: "transaction",
        reason: "no-transaction",
      });
      const results = await Promise.all(
        needing.map(async ({ name: tool }) => ({
          tool,
          error: toolError(await call(tool, VALID_ARGS[tool])),
        })),
      );
      for (const { tool, error } of results) {
        // These two are bound to the document of a transaction, and none is open.
        const bound = tool === "get_transaction_diff" || tool === "commit_transaction";
        expect({ tool, kind: error.kind, reason: error.reason }).toEqual({
          tool,
          ...(bound
            ? { kind: "transaction", reason: "unknown-transaction" }
            : { kind: "host", reason }),
        });
        expect(error.message.length).toBeGreaterThan(0);
      }
      // Nothing was rendered for a document that could not be read.
      expect(requests).toEqual([]);
      expect(measures).toEqual([]);
      expect(trees).toEqual([]);
      expect(written.size).toBe(0);
    },
  );
});

describe("annotations", () => {
  test("every tool declares read-only, destructive, idempotent and open-world hints", async () => {
    const { store } = createMemoryAssetStore();
    const { host } = memoryFixture();
    const { client } = await connectTo(host, {
      assets: store,
      renderer: fakeRenderer().renderer,
      app: fakeApp().app,
      fonts: createMemoryFontService([]),
      transactions: createTransactions(),
      files: fakeFiles().files,
    });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).toSorted()).toEqual(
      TOOLS.map((tool) => tool.name).toSorted(),
    );
    for (const tool of tools) {
      const definition = TOOLS.find(({ name }) => name === tool.name);
      expect({ tool: tool.name, annotations: tool.annotations }).toEqual({
        tool: tool.name,
        annotations: definition?.annotations,
      });
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        expect(typeof (tool.annotations as Record<string, unknown>)[hint]).toBe("boolean");
      }
    }
    const names = (keep: (a: Record<string, boolean>) => boolean) =>
      tools
        .filter((tool) => keep(tool.annotations as Record<string, boolean>))
        .map((tool) => tool.name)
        .toSorted();
    expect(names((a) => a.readOnlyHint === true)).toEqual([
      "export_html",
      "find_nodes",
      "get_accessibility_tree",
      "get_comments",
      "get_computed_styles",
      "get_document_info",
      "get_guide",
      "get_jsx",
      "get_node",
      "get_notes",
      "get_selection",
      "get_tailwind",
      "get_tokens",
      "get_transaction_diff",
      "get_tree",
      "lint",
      "list_checkpoints",
      "list_files",
      "list_fonts",
      "render_breakpoints",
      "render_modes",
      "screenshot",
      "wait_for_changes",
    ]);
    // What deletes or overwrites; `insert_html` replaces a node with `replace`.
    expect(names((a) => a.destructiveHint === true)).toEqual([
      "commit_transaction",
      "delete_mode",
      "delete_nodes",
      "delete_page",
      "delete_token",
      "export_file",
      "insert_html",
      "rename_mode",
      "rename_page",
      "rollback_transaction",
      "set_node_props",
      "set_notes",
      "set_styles",
      "set_svg",
      "set_text",
      "set_text_styles",
      "set_token",
      "set_tokens",
      "undo_comment_changes",
      "undo_my_changes",
    ]);
    expect(names((a) => a.idempotentHint === false)).toEqual([
      "begin_transaction",
      "checkpoint",
      "create_artboard",
      "create_file",
      "create_page",
      "create_variants",
      "duplicate_nodes",
      "insert_html",
      "reply_to_comment",
      "set_styles",
      "set_text",
    ]);
    expect(names((a) => a.openWorldHint === true)).toEqual([
      "add_google_font",
      "add_image",
      "create_artboard",
      "insert_html",
      "open_file",
      "set_styles",
      "set_svg",
      "set_text",
      "set_text_styles",
      "set_token",
      "set_tokens",
      "undo_comment_changes",
      "undo_my_changes",
    ]);
    for (const tool of tools) {
      const a = tool.annotations as Record<string, boolean>;
      if (a.readOnlyHint) expect([tool.name, a.destructiveHint]).toEqual([tool.name, false]);
    }
  });
});

describe("insert_html: replace mode and the clone tag", () => {
  test("replaces a node in its place, as one undo step, and counts what was deleted", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const result = output<{
      nodeIds: string[];
      diagnostics: unknown[];
      deleted: string[];
      deletedCount: number;
    }>(await f.call("insert_html", { replace: f.ids.row, html: `<h3 data-od-name="Sub">Hi</h3>` }));
    expect(result.diagnostics).toEqual([]);
    expect(result.deleted).toEqual([f.ids.row]);
    expect(result.deletedCount).toBe(2);
    const [sub = ""] = result.nodeIds;
    const card = f.session.document;
    expect(card.nodes[f.ids.row]).toBeUndefined();
    expect(card.relations[sub]?.parent).toBe(f.ids.card);
    const tree = output<{ node: TreeEntry }>(await f.call("get_tree", { nodeId: f.ids.card }));
    expect(tree.node.children?.map((child) => child.id)).toEqual([f.ids.body, sub]);
    expect(f.session.undo().ok).toBe(true);
    expect(canonical(f.session)).toBe(before);
  });

  test("copies a subtree with `<od-clone node>`: new IDs, the same exported HTML", async () => {
    const f = await fixture();
    const result = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.board,
        html: `<od-clone node="${f.ids.card}"/><od-clone node="zz-z"></od-clone>`,
      }),
    );
    expect(result.nodeIds).toHaveLength(1);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ reason: "unknown-clone", tag: "od-clone", value: "zz-z" }),
    ]);
    const exported = async (nodeId: string) =>
      output<{ html: string }>(await f.call("export_html", { nodeId })).html;
    expect(await exported(result.nodeIds[0] as string)).toBe(await exported(f.ids.card));
  });

  test("a clone takes overrides: `style`, `data-od-name`, and a replacement text (#149)", async () => {
    const f = await fixture();
    const keys = ["7", "8", "9"]
      .map((key) => `<od-clone node="${f.ids.row}" data-od-name="Key ${key}">${key}</od-clone>`)
      .join("");
    const result = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", {
        parent: f.ids.board,
        html:
          `<div data-od-name="Keypad" style="display: flex">${keys}</div>` +
          `<od-clone node="${f.ids.row}" style="padding: 4px">7</od-clone>` +
          `<od-clone node="${f.ids.card}">7</od-clone>`,
      }),
    );
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ reason: "clone-text-ambiguous", tag: "od-clone" }),
    ]);
    const [keypad = "", padded = ""] = result.nodeIds;
    const exported = async (nodeId: string) =>
      output<{ html: string }>(await f.call("export_html", { nodeId })).html;
    expect(await exported(keypad)).toBe(
      `<div data-od-type="Frame" data-od-name="Keypad" style="display: flex">` +
        ["7", "8", "9"]
          .map(
            (key) =>
              `<div data-od-type="Frame" data-od-name="Key ${key}">` +
              `<span data-od-type="Text" data-od-name="Label">${key}</span></div>`,
          )
          .join("") +
        "</div>",
    );
    expect(await exported(padded)).toContain("padding: 4px");
    expect(await exported(padded)).toContain(">7</span>");
    expect(f.session.document.nodes[f.ids.label]).toMatchObject({ text: "A" });
  });

  test("replace works with the image library: images resolved first, then the node replaced", async () => {
    const { store } = createMemoryAssetStore();
    const f = await fixture({ assets: store });
    const removed = [f.ids.para, f.ids.leadText];
    const result = output<{ nodeIds: string[]; deleted: string[]; deletedCount: number }>(
      await f.call("insert_html", {
        replace: f.ids.para,
        html: `<img src="${PNG_DATA_URL}" style="width: 4px; height: 4px">`,
      }),
    );
    expect(result.deleted).toEqual([f.ids.para]);
    expect(result.deletedCount).toBe(removed.length);
    for (const id of removed) expect(f.session.document.nodes[id]).toBeUndefined();
    expect(f.session.document.nodes[result.nodeIds[0] as string]).toMatchObject({
      type: "Image",
      src: PNG_REF,
    });
  });

  test("a replacement whose only image cannot be added is refused with the image's reason", async () => {
    const { store } = createMemoryAssetStore();
    const f = await fixture({ assets: store });
    const before = canonical(f.session);
    const source = "https://example.com/missing.png";
    const error = toolError(
      await f.call("insert_html", { replace: f.ids.row, html: `<img src="${source}">` }),
    );
    expect(error).toMatchObject({ kind: "command", reason: "rejected" });
    expect(error.message).toContain("nothing was replaced");
    // The image's own failure, not only the import's generic refusal of its source.
    expect(error.message).toContain("unreachable");
    expect(error.message).toContain(source);
    expect(canonical(f.session)).toBe(before);
  });

  test("a refusal quotes a few image failures, not all of them", async () => {
    const { store } = createMemoryAssetStore();
    const f = await fixture({ assets: store });
    const html = Array.from({ length: 60 }, (_, i) => `<img src="https://example.com/${i}.png">`);
    const error = toolError(
      await f.call("insert_html", { replace: f.ids.row, html: html.join("") }),
    );
    expect(error.message).toContain("https://example.com/0.png");
    expect(error.message).not.toContain("https://example.com/59.png");
    expect(error.message).toContain("and 55 more");
  });

  commandFailures("insert_html", "insertHtml", [
    ["an unknown node to replace", () => ({ replace: "zz-z", html: "<p>x</p>" }), "rejected"],
    [
      "a replacement that yields nothing: the node stays",
      (ids) => ({ replace: ids.row, html: "<script>x</script>" }),
      "rejected",
      "nothing was replaced",
    ],
    [
      "a replacement that breaks the nesting rule",
      (ids) => ({ replace: ids.leadText, html: "<div>x</div>" }),
      "rejected",
      "cannot be inside",
    ],
  ]);

  test("the schema refuses both `parent` and `replace`, or neither", async () => {
    const f = await fixture();
    await expectRefused(f, "insert_html", { parent: f.ids.board, replace: f.ids.row, html: "x" });
    await expectRefused(f, "insert_html", { html: "<p>x</p>" });
  });
});

describe("duplicate_nodes", () => {
  test("copies a node right after its original, with everything inside it", async () => {
    const f = await fixture();
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("duplicate_nodes", { nodeIds: [f.ids.card] }),
    );
    const [copy = ""] = nodeIds;
    const tree = output<{ node: TreeEntry }>(await f.call("get_tree", { nodeId: f.ids.board }));
    expect(tree.node.children?.map((child) => child.id)).toEqual([f.ids.card, copy, f.ids.para]);
    const exported = async (nodeId: string) =>
      output<{ html: string }>(await f.call("export_html", { nodeId })).html;
    expect(await exported(copy)).toBe(await exported(f.ids.card));
  });

  test("with `parent` and `index`, puts the copies side by side there", async () => {
    const f = await fixture();
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("duplicate_nodes", {
        nodeIds: [f.ids.row, f.ids.body],
        parent: f.ids.board,
        index: 0,
      }),
    );
    expect(f.session.document.relations[nodeIds[0] as string]?.parent).toBe(f.ids.board);
    const tree = output<{ node: TreeEntry }>(await f.call("get_tree", { nodeId: f.ids.board }));
    expect(tree.node.children?.slice(0, 2).map((child) => child.id)).toEqual(nodeIds);
  });

  commandFailures("duplicate_nodes", "duplicateNodes", [
    ["an unknown node", (ids) => ({ nodeIds: [ids.card, "zz-z"] }), "rejected"],
    ["empty `nodeIds`", () => ({ nodeIds: [] }), "invalid-input"],
    ["`index` without `parent`", (ids) => ({ nodeIds: [ids.row], index: 0 }), "invalid-input"],
    [
      "a copy that breaks the nesting rule",
      (ids) => ({ nodeIds: [ids.card], parent: ids.para }),
      "rejected",
      "cannot be inside",
    ],
  ]);

  test("the schema refuses a `nodeIds` that is not a list", async () => {
    const f = await fixture();
    await expectRefused(f, "duplicate_nodes", { nodeIds: "x" });
  });
});

describe("create_variants", () => {
  test("copies an artboard side by side, named after it, in one undoable step", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("create_variants", { artboardId: f.ids.board, count: 3 }),
    );
    expect(nodeIds).toHaveLength(3);
    expect(nodeIds.map((id) => f.session.document.nodes[id]?.name)).toEqual([
      "Board · Variant 1",
      "Board · Variant 2",
      "Board · Variant 3",
    ]);
    const tree = output<{ pages: TreeEntry[] }>(await f.call("get_tree"));
    expect(tree.pages[0]?.children?.map((board) => board.id)).toEqual([f.ids.board, ...nodeIds]);
    const exported = async (nodeId: string) =>
      output<{ html: string }>(await f.call("export_html", { nodeId })).html;
    const original = await exported(f.ids.board);
    expect(await Promise.all(nodeIds.map(exported))).toEqual(
      nodeIds.map((_, i) =>
        original.replace('data-od-name="Board"', `data-od-name="Board · Variant ${i + 1}"`),
      ),
    );
    // The agent's one history entry.
    f.session.undo();
    expect(canonical(f.session)).toBe(before);
  });

  test("takes `names`", async () => {
    const f = await fixture();
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("create_variants", { artboardId: f.ids.board, count: 2, names: ["A", "B"] }),
    );
    expect(nodeIds.map((id) => f.session.document.nodes[id]?.name)).toEqual(["A", "B"]);
  });

  commandFailures("create_variants", "createVariants", [
    ["an unknown node", () => ({ artboardId: "zz-z", count: 1 }), "rejected"],
    [
      "a node inside an artboard",
      (ids) => ({ artboardId: ids.card, count: 1 }),
      "rejected",
      "not an artboard",
    ],
    [
      "fewer names than variants",
      (ids) => ({ artboardId: ids.board, count: 2, names: ["A"] }),
      "invalid-input",
    ],
    ["an empty name", (ids) => ({ artboardId: ids.board, count: 1, names: [""] }), "invalid-input"],
  ]);

  test.each([
    ["no `count`", {}],
    ["`count` 0", { count: 0 }],
    ["`count` past the most", { count: MAX_VARIANTS + 1 }],
    ["a fractional `count`", { count: 1.5 }],
    ["`names` not a list", { count: 1, names: "A" }],
    ["an unknown argument", { count: 1, parent: "p" }],
  ])("the schema refuses %s", async (_, extra) => {
    const f = await fixture();
    await expectRefused(f, "create_variants", { artboardId: f.ids.board, ...extra });
  });
});

describe("set_node_props", () => {
  test("renames, hides and locks several nodes at once; what is not given stays", async () => {
    const f = await fixture();
    output(await f.call("set_node_props", { nodeIds: [f.ids.row, f.ids.body], hidden: true }));
    output(await f.call("set_node_props", { nodeIds: [f.ids.row], name: "Line", locked: true }));
    expect(f.session.document.nodes[f.ids.row]).toMatchObject({
      name: "Line",
      hidden: true,
      locked: true,
    });
    expect(f.session.document.nodes[f.ids.body]).toMatchObject({
      name: "Body",
      hidden: true,
      locked: false,
    });
  });

  commandFailures("set_node_props", "setNodeProps", [
    ["an unknown node", (ids) => ({ nodeIds: [ids.row, "zz-z"], hidden: true }), "rejected"],
    ["no property", (ids) => ({ nodeIds: [ids.row] }), "invalid-input", "at least one"],
    ["an invalid name", (ids) => ({ nodeIds: [ids.row], name: "" }), "invalid-input"],
    ["empty `nodeIds`", () => ({ nodeIds: [], hidden: true }), "invalid-input"],
  ]);

  test("the schema refuses a `hidden` that is not a boolean", async () => {
    const f = await fixture();
    await expectRefused(f, "set_node_props", { nodeIds: [f.ids.row], hidden: "yes" });
  });
});

describe("rename_page, delete_page, move_page", () => {
  test("renames a page", async () => {
    const f = await fixture();
    expect(output(await f.call("rename_page", { pageId: f.ids.pageId, name: "Send" }))).toEqual({});
    expect(f.session.document.pages[f.ids.pageId]?.name).toBe("Send");
  });

  test("moves a page among the others", async () => {
    const f = await fixture();
    const { pageId: second } = output<{ pageId: string }>(
      await f.call("create_page", { name: "Two" }),
    );
    output(await f.call("move_page", { pageId: second, index: 0 }));
    const { pages } = output<{ pages: TreeEntry[] }>(await f.call("get_tree"));
    expect(pages.map((page) => page.id)).toEqual([second, f.ids.pageId]);
  });

  test("deletes a page with everything on it; one undo brings it all back", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const nodes = Object.keys(f.session.document.nodes);
    const result = output(await f.call("delete_page", { pageId: f.ids.pageId }));
    expect(result).toEqual({ deletedCount: nodes.length });
    expect(output(await f.call("get_tree"))).toEqual({ pages: [] });
    expect(f.session.undo().ok).toBe(true);
    expect(canonical(f.session)).toBe(before);
  });

  commandFailures("rename_page", "renamePage", [
    ["an unknown page", () => ({ pageId: "zz-z", name: "X" }), "rejected"],
    ["a node ID", (ids) => ({ pageId: ids.board, name: "X" }), "rejected", "not a page"],
    ["an empty name", (ids) => ({ pageId: ids.pageId, name: "" }), "invalid-input"],
  ]);
  commandFailures("delete_page", "deletePage", [
    ["an unknown page", () => ({ pageId: "zz-z" }), "rejected"],
    ["a node ID", (ids) => ({ pageId: ids.board }), "rejected", "not a page"],
  ]);
  commandFailures("move_page", "movePage", [
    ["an unknown page", () => ({ pageId: "zz-z", index: 0 }), "rejected"],
    ["a negative index", (ids) => ({ pageId: ids.pageId, index: -1 }), "invalid-input"],
    ["a fractional index", (ids) => ({ pageId: ids.pageId, index: 0.5 }), "invalid-input"],
  ]);

  test("the schemas refuse a missing page or a non-numeric index", async () => {
    const f = await fixture();
    await expectRefused(f, "rename_page", { name: "X" });
    await expectRefused(f, "delete_page", {});
    await expectRefused(f, "move_page", { pageId: f.ids.pageId, index: "0" });
  });
});

describe("delete_token", () => {
  test("deletes a token no style uses", async () => {
    const f = await fixture();
    expect(output(await f.call("delete_token", { name: "--brand" }))).toEqual({});
    expect(f.session.document.tokens.items["--brand"]).toBeUndefined();
  });

  commandFailures("delete_token", "deleteToken", [
    ["a token a style uses", () => ({ name: "--space" }), "rejected", "still used"],
    ["an unknown token", () => ({ name: "--nope" }), "rejected"],
    ["an invalid name", () => ({ name: "brand" }), "invalid-input"],
  ]);

  test("the schema refuses a missing name", async () => {
    const f = await fixture();
    await expectRefused(f, "delete_token", {});
  });
});

describe("find_nodes", () => {
  type Found = { matches: FoundNode[]; total: number; cut?: true };
  const find = async (f: Fixture, args: Record<string, unknown>) =>
    output<Found>(await f.call("find_nodes", args));
  const ids = (found: Found) => found.matches.map((match) => match.id);

  test("finds by name, case ignored, with the get_tree entry and the path from the page", async () => {
    const f = await fixture();
    const found = await find(f, { name: "lab" });
    expect(found).toEqual({
      matches: [
        {
          id: f.ids.label,
          name: "Label",
          type: "Text",
          tag: "span",
          childCount: 0,
          text: "A",
          path: [
            { id: f.ids.pageId, name: "Wallet" },
            { id: f.ids.board, name: "Board" },
            { id: f.ids.card, name: "Card" },
            { id: f.ids.row, name: "Row" },
          ],
          location: "Wallet › Board › Card › Row",
        },
      ],
      total: 1,
    });
  });

  test("finds by text, type, tag, style property (a shorthand too), value and token", async () => {
    const f = await fixture();
    expect(ids(await find(f, { text: "HELLO" }))).toEqual([f.ids.body]);
    expect(ids(await find(f, { type: "Text" }))).toEqual([f.ids.body, f.ids.label, f.ids.leadText]);
    expect(ids(await find(f, { tag: "p" }))).toEqual([f.ids.body, f.ids.para]);
    expect(ids(await find(f, { property: "border-top-style" }))).toEqual([f.ids.card]);
    expect(ids(await find(f, { property: "border" }))).toEqual([f.ids.card]);
    expect(ids(await find(f, { property: "padding" }))).toEqual([]);
    expect(ids(await find(f, { value: "SOLID" }))).toEqual([f.ids.card]);
    expect(ids(await find(f, { property: "width", value: "390" }))).toEqual([f.ids.board]);
    expect(ids(await find(f, { token: "--space" }))).toEqual([f.ids.card]);
    expect(ids(await find(f, { token: "--brand" }))).toEqual([]);
    expect(ids(await find(f, { token: "--space", property: "color" }))).toEqual([]);
    // Every criterion must hold.
    expect(ids(await find(f, { type: "Text", tag: "span" }))).toEqual([
      f.ids.label,
      f.ids.leadText,
    ]);
  });

  test("a color is found however it is written, through a token too (#197)", async () => {
    const f = await fixture();
    const set = async (nodeId: string, style: string) =>
      expect(output(await f.call("set_styles", { nodeIds: [nodeId], style }))).toMatchObject({
        diagnostics: [],
      });
    const token = { name: "--ink", type: "color", value: "#6B655D" };
    output(await f.call("set_token", token));
    output(await f.call("add_mode", { name: "dark" }));
    output(await f.call("set_token", { ...token, value: "#eeeeee", mode: "dark" }));
    await set(f.ids.card, "box-shadow: 0 1px 2px rgb(107 101 93)");
    await set(f.ids.body, "color: #6b655d");
    await set(f.ids.row, "color: #6b655d80");
    await set(f.ids.label, "color: var(--ink)");
    await set(f.ids.para, "border-top-color: hsl(34.3, 7%, 39.2%); font-family: Tan");

    const all = [f.ids.card, f.ids.body, f.ids.label, f.ids.para];
    for (const value of [
      "#6b655d",
      "#6B655D",
      "rgb(107, 101, 93)",
      "rgb(107 101 93 / 100%)",
      "hsl(34.3, 7%, 39.2%)",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      expect([value, ids(await find(f, { value }))]).toEqual([value, all]);
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      const colored = await find(f, { property: "color", value });
      expect([value, ids(colored)]).toEqual([value, [f.ids.body, f.ids.label]]);
      // The token that holds it, only on a match through one.
      expect(colored.matches.map(({ via }) => via)).toEqual([undefined, ["var(--ink)"]]);
      expect(colored.matches[0]).not.toHaveProperty("via");
      expect(colored.matches[0]?.location).toBe("Wallet › Board › Card");
    }
    // Only the same alpha.
    expect(ids(await find(f, { value: "rgb(107 101 93 / 50%)" }))).toEqual([f.ids.row]);
    expect(ids(await find(f, { value: "#6b655d81" }))).toEqual([]);
    // A shorthand stands for its longhands.
    expect(ids(await find(f, { property: "border", value: "#6b655d" }))).toEqual([f.ids.para]);
    // Equal colors a conversion brings to either side of half a step (25.5 of 255).
    await set(f.ids.row, "background-color: hsl(6 100% 50%); outline-color: rgb(255 0 0 / 10%)");
    await set(f.ids.card, "background-color: rgb(255 25.5 0)");
    for (const value of ["hsl(6 100% 50%)", "rgb(100% 10% 0%)", "rgb(255 25.5 0)"]) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      expect([value, ids(await find(f, { value }))]).toEqual([value, [f.ids.card, f.ids.row]]);
    }
    const faded = "color-mix(in srgb, red, transparent 90%)";
    expect(ids(await find(f, { value: faded }))).toEqual([f.ids.row]);
    expect(ids(await find(f, { value: "rgb(255 25 0)" }))).toEqual([]);

    // Tokens are read in the first mode, or in `mode`.
    expect(ids(await find(f, { value: "#EEE" }))).toEqual([]);
    const dark = await find(f, { value: "#EEE", mode: "dark" });
    expect(dark.matches).toMatchObject([{ id: f.ids.label, via: ["var(--ink)"] }]);
    expect(ids(await find(f, { property: "color", value: "#6b655d", mode: "dark" }))).toEqual([
      f.ids.body,
    ]);
    expect(toolError(await f.call("find_nodes", { value: "#EEE", mode: "dim" }))).toMatchObject({
      kind: "read",
      reason: "unknown-mode",
    });

    // What is no whole color, or looked for where no color goes, is still a part of the text.
    expect(ids(await find(f, { property: "color", value: "#6b655" }))).toEqual([
      f.ids.body,
      f.ids.row,
    ]);
    expect(ids(await find(f, { property: "color", value: "var(--ink)" }))).toEqual([f.ids.label]);
    expect(ids(await find(f, { property: "font-family", value: "tan" }))).toEqual([f.ids.para]);
  });

  test("a color of a styled part of a text is its node's (#197)", async () => {
    const f = await fixture();
    const style = "color: var(--brand)";
    output(await f.call("set_text_styles", { nodeId: f.ids.body, start: 0, end: 1, style }));
    const found = await find(f, { value: "rgb(247, 147, 26)" });
    expect(found.matches).toMatchObject([{ id: f.ids.body, via: ["var(--brand)"] }]);
  });

  test("`token` is found inside a value (#160)", async () => {
    const f = await fixture();
    const style = "width: calc(var(--space) * 2); box-shadow: 0 1px 2px var(--brand)";
    const written = await f.call("set_styles", { nodeIds: [f.ids.row], style });
    expect(output(written)).toMatchObject({ diagnostics: [] });
    expect(ids(await find(f, { token: "--space" }))).toEqual([f.ids.card, f.ids.row]);
    expect(ids(await find(f, { token: "--brand" }))).toEqual([f.ids.row]);
    expect(ids(await find(f, { token: "--brand", property: "box-shadow" }))).toEqual([f.ids.row]);
    expect(ids(await find(f, { token: "--brand", property: "width" }))).toEqual([]);
    expect(toolError(await f.call("delete_token", { name: "--brand" })).message).toContain(
      "box-shadow",
    );
  });

  test("a style of a part of a text counts as its node's (#160 review)", async () => {
    const f = await fixture();
    const declarations = [{ property: "letter-spacing", value: "calc(var(--space) / 4)" }];
    output(await f.call("set_text_styles", { nodeId: f.ids.body, start: 0, end: 1, declarations }));
    expect(ids(await find(f, { token: "--space" }))).toEqual([f.ids.card, f.ids.body]);
    expect(ids(await find(f, { token: "--space", property: "letter-spacing" }))).toEqual([
      f.ids.body,
    ]);
    expect(ids(await find(f, { property: "letter-spacing", value: "/4" }))).toEqual([f.ids.body]);
  });

  test("`value` and `token` hold independently: each may be met by a different style", async () => {
    const f = await fixture();
    // Card: `border-top-width: var(--space)` and `border-top-style: solid`.
    expect(ids(await find(f, { value: "solid", token: "--space" }))).toEqual([f.ids.card]);
    expect(ids(await find(f, { property: "border", value: "solid", token: "--space" }))).toEqual([
      f.ids.card,
    ]);
    // Each still holds within `property`, and none matches when one fails.
    expect(ids(await find(f, { property: "border-top-style", token: "--space" }))).toEqual([]);
    expect(ids(await find(f, { value: "dotted", token: "--space" }))).toEqual([]);
  });

  test("searches below a node or a page only, and lists every node with no criterion", async () => {
    const f = await fixture();
    expect(ids(await find(f, { under: f.ids.card }))).toEqual([f.ids.body, f.ids.row, f.ids.label]);
    expect((await find(f, { under: f.ids.card, name: "Card" })).matches).toEqual([]);
    const all = await find(f, {});
    expect(all.total).toBe(Object.keys(f.session.document.nodes).length);
    expect(ids(await find(f, { under: f.ids.pageId }))).toEqual(ids(all));
    const [label] = (await find(f, { under: f.ids.row })).matches;
    expect(label?.path.map((entry) => entry.id)).toEqual([
      f.ids.pageId,
      f.ids.board,
      f.ids.card,
      f.ids.row,
    ]);
  });

  test("says when `limit` cut the list, and how many matched", async () => {
    const f = await fixture();
    const found = await find(f, { limit: 2 });
    expect(found.matches).toHaveLength(2);
    expect(found.cut).toBe(true);
    expect(found.total).toBe(Object.keys(f.session.document.nodes).length);
    expect(await find(f, { type: "Image", limit: 1 })).toEqual({ matches: [], total: 0 });
  });

  test("an unknown `under` is an error", async () => {
    const f = await fixture();
    expect(toolError(await f.call("find_nodes", { under: "zz-z" }))).toMatchObject({
      kind: "read",
      reason: "unknown-node",
    });
  });

  test("the schema refuses a limit out of range and an unknown type", async () => {
    const f = await fixture();
    await expectRefused(f, "find_nodes", { limit: 0 });
    await expectRefused(f, "find_nodes", { limit: MAX_FIND_LIMIT + 1 });
    await expectRefused(f, "find_nodes", { type: "Page" });
  });
});

describe("compact styles (#197)", () => {
  const STYLE = "border: 0; border-radius: 10px; gap: 8px; padding: 0 18px; color: var(--brand)";

  test("get_node with `compact` gives what export_html writes; longhands without it", async () => {
    const f = await fixture();
    output(await f.call("set_styles", { nodeIds: [f.ids.row], style: STYLE }));
    const node = async (args: object) =>
      output<{ node: { styles: Record<string, string> } }>(
        await f.call("get_node", { nodeId: f.ids.row, ...args }),
      ).node;
    const stored = f.session.document.nodes[f.ids.row]?.styles as Record<string, string>;
    expect((await node({})).styles).toEqual(stored);
    expect((await node({ compact: false })).styles).toEqual(stored);
    const short = await node({ compact: true });
    expect(short).toEqual({
      ...(await node({})),
      styles: {
        border: "0",
        "border-radius": "10px",
        color: "var(--brand)",
        gap: "8px",
        padding: "0 18px",
      },
    });
    // The same declarations: written again, they store the same longhands.
    const style = Object.entries(short.styles)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([property, value]) => `${property}: ${value}`)
      .join("; ");
    output(await f.call("set_styles", { nodeIds: [f.ids.label], style }));
    expect(f.session.document.nodes[f.ids.label]?.styles).toEqual(stored);
    const { html } = output<{ html: string }>(await f.call("export_html", { nodeId: f.ids.row }));
    expect(html).toContain(`style="${style}"`);
  });

  test("insert_html of an export stores the same styles", async () => {
    const f = await fixture();
    output(await f.call("set_styles", { nodeIds: [f.ids.card], style: STYLE }));
    const { html } = output<{ html: string }>(await f.call("export_html", { nodeId: f.ids.card }));
    const inserted = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await f.call("insert_html", { parent: f.ids.board, html }),
    );
    expect(inserted.diagnostics).toEqual([]);
    const { nodes } = f.session.document;
    expect(nodes[inserted.nodeIds[0] as string]?.styles).toEqual(
      nodes[f.ids.card]?.styles as never,
    );
  });

  test("in a transaction, get_node takes `compact` too, and the schema refuses another value", async () => {
    const f = await fixture({ transactions: createTransactions() });
    const { transactionId } = output<{ transactionId: string }>(
      await f.call("begin_transaction", {}),
    );
    const style = "padding: 8px";
    output(await f.call("set_styles", { nodeIds: [f.ids.row], style, transactionId }));
    const args = { nodeId: f.ids.row, compact: true, transactionId };
    expect(output(await f.call("get_node", args))).toMatchObject({
      node: { styles: { padding: "8px" } },
    });
    await expectRefused(f, "get_node", { nodeId: f.ids.row, compact: "yes" });
  });
});

describe("get_node with several IDs", () => {
  test("returns `nodes`, one entry per ID, in order, pages included", async () => {
    const f = await fixture();
    const { nodes } = output<{ nodes: { id: string; type: string }[] }>(
      await f.call("get_node", { nodeIds: [f.ids.label, f.ids.pageId, f.ids.card] }),
    );
    expect(nodes.map((node) => [node.id, node.type])).toEqual([
      [f.ids.label, "Text"],
      [f.ids.pageId, "Page"],
      [f.ids.card, "Frame"],
    ]);
    const single = output<{ node: unknown }>(await f.call("get_node", { nodeId: f.ids.card }));
    expect(nodes[2]).toEqual(single.node as never);
  });

  test("an unknown ID among them is an error that names it", async () => {
    const f = await fixture();
    const error = toolError(await f.call("get_node", { nodeIds: [f.ids.card, "zz-z"] }));
    expect(error).toMatchObject({ kind: "read", reason: "unknown-node" });
    expect(error.message).toContain("zz-z");
  });

  test("the schema refuses both `nodeId` and `nodeIds`, neither, or an empty list", async () => {
    const f = await fixture();
    await expectRefused(f, "get_node", { nodeId: f.ids.card, nodeIds: [f.ids.row] });
    await expectRefused(f, "get_node", { nodeIds: [] });
  });
});

test("what changed since a read is one call away, as the guide says (#197)", async () => {
  const { host } = memoryFixture();
  const { call } = await connectTo(host);
  const human = { kind: "human" } as const;
  const step = buildGuide("workflow")
    .split("\n")
    .find((line) => line.startsWith("1. **Read before you write.**"));
  for (const words of ["`location`", "`via`", "`compact`", "`affectedParents`"]) {
    expect(step).toContain(words);
  }
  const written = /wait_for_changes `(\{[^`]+\})`/.exec(step ?? "")?.[1] as string;
  const args = JSON.parse(written) as Record<string, unknown>;
  expect(args).toEqual({ timeoutMs: 0, authors: "all" });
  type Waited = { cursor: string; changes: unknown[] };
  const { cursor, changes } = output<Waited>(await call("wait_for_changes", args));
  expect(changes).toEqual([]);
  const input = { name: "--brand", type: "color", value: "#000000" };
  await host.execute("setToken", input, human);
  const later = output<Waited>(await call("wait_for_changes", { ...args, since: cursor }));
  expect(later.changes).toMatchObject([{ tokens: [{ name: "--brand" }] }]);
});

/** The backquoted names of the guide's lines under `heading`, up to the next blank line. */
function listed(guide: string, heading: string): string[] {
  const start = guide.indexOf(`${heading}\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const section = guide.slice(start + heading.length + 1).split("\n\n")[0] ?? "";
  return [...section.matchAll(/`([^`]+)`/g)].map((match) => match[1] as string);
}

describe("get_guide", () => {
  test("the CSS lists are core's own: a property in one and not the other fails", async () => {
    const { call } = await connectTo(failingHost("no-document-open"));
    const { guide } = output<{ guide: string }>(await call("get_guide"));
    // The properties section is the intro line (no code) then the list.
    expect(listed(guide, GUIDE_SECTIONS.properties)).toEqual([...MVP_PROPERTIES]);
    const shorthands = listed(guide, GUIDE_SECTIONS.shorthands);
    for (const shorthand of SHORTHANDS) expect(shorthands).toContain(shorthand);
    const firsts = guide
      .slice(guide.indexOf(GUIDE_SECTIONS.shorthands))
      .split("\n\n")[0]
      ?.split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => /^- `([^`]+)`/.exec(line)?.[1]);
    const otherNames = Object.keys(OTHER_NAMES);
    expect(firsts).toEqual(SHORTHANDS.filter((name) => !otherNames.includes(name)));
    const keywords = guide
      .slice(guide.indexOf(GUIDE_SECTIONS.keywords))
      .split("\n\n")[0]
      ?.split("\n")
      .filter((line) => line.startsWith("- `") && line.endsWith("only."))
      .map((line) => [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]));
    expect(keywords).toEqual(
      Object.entries(ALLOWED_KEYWORDS).map(([property, allowed]) =>
        [property].concat([...allowed]),
      ),
    );
    const excluded = guide
      .slice(guide.indexOf(GUIDE_SECTIONS.excluded))
      .split("\n\n")[0]
      ?.split("\n")
      .filter((line) => line.startsWith("- `"))
      // The names before the reason: properties that share one share a line.
      .flatMap((line) =>
        [...(/^- ((?:`[^`]+`(?:, )?)+)/.exec(line)?.[1]?.matchAll(/`([^`]+)`/g) ?? [])].map(
          (match) => match[1],
        ),
      );
    const functions = Object.keys(EXPLAINED_FUNCTIONS).map((name) => `${name}()`);
    expect(excluded?.toSorted()).toEqual(
      [
        ...Object.keys(EXCLUDED_PROPERTIES),
        ...Object.keys(EXPLAINED_KEYWORDS),
        ...functions,
      ].toSorted(),
    );
    for (const [name, reason] of [
      ...Object.entries(EXCLUDED_PROPERTIES),
      ...Object.entries(EXPLAINED_FUNCTIONS).map(([each, why]) => [`${each}()`, why] as const),
    ]) {
      const line = guide
        .slice(guide.indexOf(GUIDE_SECTIONS.excluded))
        .split("\n")
        .find((text) => text.startsWith("- ") && text.includes(`\`${name}\``));
      expect(line).toEndWith(reason);
    }
    expect(guide).toContain(`Units: ${[...ALLOWED_UNITS].map((unit) => `\`${unit}\``).join(", ")}`);
    // Each keyword with its own reason, under a heading that says only those values are refused.
    const onlyValues = guide.indexOf("Rejected for these values only:");
    expect(onlyValues).toBeGreaterThan(
      guide.indexOf("Rejected with this reason, whatever the value:"),
    );
    for (const [property, reasons] of Object.entries(EXPLAINED_KEYWORDS)) {
      for (const [keyword, reason] of Object.entries(reasons)) {
        const line = guide
          .split("\n")
          .find(
            (text) => text.startsWith(`- \`${property}\`: not `) && text.includes(`\`${keyword}\``),
          );
        expect(line).toEndWith(reason);
        expect(guide.indexOf(line as string)).toBeGreaterThan(onlyValues);
      }
    }
  });

  test("says how to work: read first, small pieces, diagnostics, tokens, names, clones", async () => {
    const { call } = await connectTo(memoryFixture().host);
    const { guide } = output<{ guide: string }>(await call("get_guide"));
    for (const text of ["get_tree", "insert_html", "diagnostics", "var(--name)", "data-od-name"]) {
      expect(guide).toContain(text);
    }
    expect(guide).toContain('<od-clone node="ID"></od-clone>');
    expect(guide).toContain('<od-clone node="ID" data-od-name="Key 7">7</od-clone>');
    // Under "Reuse what exists": several texts, by the names the item gives them (#198).
    const reuse = guide.split("\n").find((line) => line.includes("**Reuse what exists.**"));
    expect(reuse).toContain(
      '<od-clone node="ID"><od-text name="Value">99%</od-text><od-text name="Label">uptime</od-text></od-clone>',
    );
    expect(SERVER_INSTRUCTIONS).toContain("get_guide");
  });

  test("says how to explore directions: create, change, compare, delete", async () => {
    const { call } = await connectTo(memoryFixture().host);
    const { guide } = output<{ guide: string }>(await call("get_guide"));
    const start = guide.indexOf(`${GUIDE_SECTIONS.variants}\n`);
    expect(start).toBeGreaterThanOrEqual(0);
    const section = guide.slice(start, guide.indexOf("\n## ", start + 1));
    for (const text of ["create_variants", "screenshot", "`nodeIds`", "delete_nodes"]) {
      expect(section).toContain(text);
    }
    expect(section).toContain(`1 to ${MAX_VARIANTS}`);
    for (const text of ["create_variants", "screenshot", "delete_nodes"]) {
      expect(
        SERVER_INSTRUCTIONS.split("\n").find((line) => line.includes("create_variants")),
      ).toContain(text);
    }
  });
});

describe("get_selection", () => {
  test("returns the selected nodes as get_tree entries without children, in selection order", async () => {
    const f = await fixture();
    expect(output(await f.call("get_selection"))).toEqual({ nodes: [] });
    f.canvas.selection = [f.ids.body, f.ids.card, f.ids.board];
    expect(output(await f.call("get_selection"))).toEqual({
      nodes: [
        { id: f.ids.body, name: "Body", type: "Text", tag: "p", childCount: 0, text: "Hello" },
        { id: f.ids.card, name: "Card", type: "Frame", tag: "div", childCount: 2 },
        {
          id: f.ids.board,
          name: "Board",
          type: "Frame",
          tag: "div",
          childCount: 2,
          x: 0,
          y: 0,
          width: 390,
          height: 844,
        },
      ],
    });
  });

  test("leaves out a selected node that is no longer in the document", async () => {
    const f = await fixture();
    f.canvas.selection = ["zz-z", f.ids.row];
    const { nodes } = output<{ nodes: TreeEntry[] }>(await f.call("get_selection"));
    expect(nodes.map((node) => node.id)).toEqual([f.ids.row]);
  });

  test("the schema refuses an argument", async () => {
    const f = await fixture();
    await expectRefused(f, "get_selection", { nodeIds: [] });
  });

  test("a file opened while the selection is read is not read for it: document-changed", async () => {
    const f = await fixture();
    f.canvas.selection = [f.ids.card];
    let token = "first";
    const host: DocumentHost = {
      ...f.host,
      current: async () => ({ ok: true, document: token }),
      selection: async () => {
        const selection = await f.host.selection();
        // The user opens a copy of the file, with the same IDs, right after.
        token = "second";
        return selection;
      },
      read: (options) =>
        options?.document !== undefined && options.document !== token
          ? Promise.resolve(hostFailure("document-changed"))
          : f.host.read(),
    };
    const { call } = await connectTo(host);
    const error = toolError(await call("get_selection"));
    expect(error).toMatchObject({ kind: "host", reason: "document-changed" });
  });
});

describe("start_working_on_nodes, finish_working_on_nodes", () => {
  test("marks the nodes under the client's name, replaces them, then removes them", async () => {
    const f = await fixture({ name: "claude" });
    const before = canonical(f.session);
    expect(output(await f.call("start_working_on_nodes", { nodeIds: [f.ids.card] }))).toEqual({});
    expect([...f.canvas.working]).toEqual([["claude", [f.ids.card]]]);
    output(await f.call("start_working_on_nodes", { nodeIds: [f.ids.row, f.ids.board] }));
    expect([...f.canvas.working]).toEqual([["claude", [f.ids.row, f.ids.board]]]);
    expect(output(await f.call("finish_working_on_nodes"))).toEqual({});
    expect([...f.canvas.working]).toEqual([]);
    // Renderer state only: the document and its history did not change.
    expect(canonical(f.session)).toBe(before);
  });

  test("two clients with the same name share their marks", async () => {
    const f = await fixture({ name: "claude" });
    const other = await connectTo(f.host, { name: "claude" });
    output(await f.call("start_working_on_nodes", { nodeIds: [f.ids.card] }));
    output(await other.call("finish_working_on_nodes"));
    expect([...f.canvas.working]).toEqual([]);
  });

  test("an unknown node, or a page, is a read error and changes no mark", async () => {
    const f = await fixture({ name: "claude" });
    output(await f.call("start_working_on_nodes", { nodeIds: [f.ids.card] }));
    const cases = [[f.ids.row, "zz-z"], [f.ids.pageId]];
    const errors = await Promise.all(
      cases.map(async (nodeIds) => toolError(await f.call("start_working_on_nodes", { nodeIds }))),
    );
    cases.forEach((nodeIds, i) => {
      expect(errors[i]).toMatchObject({ kind: "read", reason: "unknown-node" });
      expect(errors[i]?.message).toContain(nodeIds.at(-1) as string);
    });
    expect([...f.canvas.working]).toEqual([["claude", [f.ids.card]]]);
  });

  test("the schema refuses an empty or missing `nodeIds`, and arguments to finish", async () => {
    const f = await fixture();
    await expectRefused(f, "start_working_on_nodes", { nodeIds: [] });
    await expectRefused(f, "start_working_on_nodes", {});
    await expectRefused(f, "finish_working_on_nodes", { nodeIds: [f.ids.card] });
  });

  test("the description gives the marks' lifetime", async () => {
    const { client } = await connectTo(memoryFixture().host);
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === "start_working_on_nodes")?.description;
    expect(description).toContain(`${WORKING_MARK_TTL_MS / 60_000} minutes`);
    expect(client.getInstructions()).toContain("start_working_on_nodes");
    expect(client.getInstructions()).toContain("get_selection");
  });
});

describe("undo_my_changes", () => {
  test("undoes the caller's changes only, as one undo step, and says what it did", async () => {
    const f = await fixture({ name: "claude" });
    const start = canonical(f.session);
    const other = await connectTo(f.host, { name: "other" });
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.call("insert_html", { parent: f.ids.board, html: "<p>New</p>" }),
    );
    output(await other.call("set_text", { nodeId: f.ids.body, text: "Theirs" }));
    output(
      await f.call("set_styles", {
        nodeIds: [f.ids.label],
        declarations: [{ property: "color", value: "red" }],
      }),
    );
    output(await f.call("delete_nodes", { nodeIds: [f.ids.leadText] }));
    const after = canonical(f.session);

    expect(output(await f.call("undo_my_changes"))).toEqual({
      entries: 3,
      changes: [
        { kind: "node", id: f.ids.leadText, change: "restored" },
        { kind: "node", id: f.ids.label, change: "changed" },
        { kind: "node", id: nodeIds[0], change: "removed" },
      ],
      changeCount: 3,
      olderDropped: false,
    });
    const doc = f.session.document;
    expect(doc.nodes[f.ids.body]).toMatchObject({ text: "Theirs" });
    expect(doc.nodes[f.ids.label]?.styles.color).toBeUndefined();
    expect(Object.hasOwn(doc.nodes, f.ids.leadText)).toBe(true);
    // Undoing the undo gives everything back; undoing the other's write too gives the start.
    expect(f.session.undo().ok).toBe(true);
    expect(canonical(f.session)).toBe(after);
    expect(f.session.redo().ok).toBe(true);
    expect(output(await other.call("undo_my_changes"))).toMatchObject({ entries: 1 });
    expect(canonical(f.session)).toBe(start);
  });

  test("with nothing left to undo, changes nothing", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    expect(output(await f.call("undo_my_changes"))).toEqual({
      entries: 0,
      changes: [],
      changeCount: 0,
      olderDropped: false,
    });
    expect(canonical(f.session)).toBe(before);
    expect(f.session.canRedo).toBe(false);
  });

  test("a conflict with someone else's later change undoes nothing and names who", async () => {
    const f = await fixture({ name: "claude" });
    const other = await connectTo(f.host, { name: "other" });
    output(await f.call("set_text", { nodeId: f.ids.body, text: "Mine" }));
    output(await other.call("set_text", { nodeId: f.ids.body, text: "Theirs" }));
    const before = canonical(f.session);
    const error = toolError(await f.call("undo_my_changes"));
    expect(error).toMatchObject({
      kind: "undo",
      reason: "conflict",
      conflicts: [{ kind: "node", id: f.ids.body, by: [{ kind: "agent", id: "other" }] }],
    });
    expect(error.message).toContain(f.ids.body);
    expect(canonical(f.session)).toBe(before);
  });

  test("`preview` says what it would undo and whose work it is, and changes nothing", async () => {
    const f = await fixture({ name: "claude" });
    const twin = await connectTo(f.host, { name: "claude" });
    output(await twin.call("set_text", { nodeId: f.ids.body, text: "The twin's" }));
    const { checkpointId } = output(await f.call("checkpoint", { name: "before" }));
    output(await f.call("set_text", { nodeId: f.ids.label, text: "Mine" }));
    const before = canonical(f.session);
    const seen = output<{ whose: string }>(await f.call("undo_my_changes", { preview: true }));
    expect(seen).toMatchObject({ preview: true, entries: 2, changeCount: 2, olderDropped: false });
    // A name is all that tells one client from another here: the twin's work is in it, and said.
    expect(seen.whose).toContain("every client that calls itself `claude`");
    expect(seen.whose).toContain("undo_comment_changes");
    const since = output<{ whose: string }>(
      await f.call("undo_my_changes", { preview: true, to: checkpointId }),
    );
    expect(since).toMatchObject({ entries: 1, changes: [{ id: f.ids.label }] });
    // The checkpoint narrows since when, not whose.
    expect(since.whose).toContain("every client that calls itself `claude`");
    expect(since.whose).toContain("since that checkpoint");
    expect(canonical(f.session)).toBe(before);
    expect(f.session.canRedo).toBe(false);
    const undone = output(await f.call("undo_my_changes"));
    expect<object>({ ...undone, preview: true, whose: seen.whose }).toEqual(seen);
  });

  test("`preview` tells a conflict as the undo would, and who gave no name", async () => {
    const f = await fixture({ name: "claude" });
    const other = await connectTo(f.host, { name: "other" });
    output(await f.call("set_text", { nodeId: f.ids.body, text: "Mine" }));
    output(await other.call("set_text", { nodeId: f.ids.body, text: "Theirs" }));
    const seen = toolError(await f.call("undo_my_changes", { preview: true }));
    expect(seen).toMatchObject({ kind: "undo", reason: "conflict" });
    expect(toolError(await f.call("undo_my_changes"))).toEqual(seen);
    const nameless = await connectTo(f.host, { era: "legacy" });
    const { whose } = output<{ whose: string }>(
      await nameless.call("undo_my_changes", { preview: true }),
    );
    expect(whose).toContain(`every client that gave no name (\`${FALLBACK_AGENT_ID}\`)`);
  });

  test("the schema refuses arguments", async () => {
    const f = await fixture();
    await expectRefused(f, "undo_my_changes", { nodeIds: [f.ids.card] });
  });

  test("the server's instructions point to it, and the description says who counts as you", async () => {
    const { client } = await connectTo(memoryFixture().host);
    expect(client.getInstructions()).toContain("undo_my_changes");
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === "undo_my_changes")?.description;
    // Every client that sends no name per request is the same author, whatever it was set up as.
    expect(description).toContain(FALLBACK_AGENT_ID);
  });
});
