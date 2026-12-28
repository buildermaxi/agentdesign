import { afterEach, describe, expect, test } from "bun:test";
import { MAX_BATCH_ENTRIES, type NodeCopy } from "@opendesign/core";
import {
  createMemoryAssetStore,
  createMemoryFontService,
  createTransactions,
  MAX_IMAGES_PER_CALL,
} from "../src/index.ts";
import {
  canonical,
  connect,
  connectClient,
  type Connection,
  encodePng,
  expectSchemaRefusal,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const PNG = encodePng({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) });
const PNG_DATA_URL = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

type Diagnostic = { reason: string; update?: number; property?: string; nodeIds?: string[] };
type Written = { diagnostics: Diagnostic[] };
type Waited = { cursor: string; changes: { summary: unknown }[] };

/** Three texts of an artboard, reached with every service a batch may need. */
async function fixture(responses: Record<string, Uint8Array> = {}) {
  const f = memoryFixture();
  const assets = createMemoryAssetStore(responses);
  const connection = await connect(f.host, {
    assets: assets.store,
    fonts: createMemoryFontService([
      { family: "Arial", faces: [{ weight: 400, style: "normal" }] },
    ]),
    transactions: createTransactions(),
  });
  open.push(connection);
  const { call } = connection;
  const { pageId } = output<{ pageId: string }>(await call("create_page", { name: "P" }));
  const { nodeIds } = output<{ nodeIds: string[] }>(
    await call("insert_html", {
      parent: pageId,
      html: `<div data-od-name="Card"><p data-od-name="A">a</p><p>b</p><p>c</p></div>`,
    }),
  );
  const [card = ""] = nodeIds;
  const { node } = output<{ node: { children: { id: string }[] } }>(
    await call("get_tree", { nodeId: card }),
  );
  const [a = "", b = "", c = ""] = node.children.map(({ id }) => id);
  const nodeOf = (id: string) => f.session.document.nodes[id];
  return { ...f, ...connection, requests: assets.requests, pageId, card, a, b, c, nodeOf };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** One call of each batch form. */
const BATCHES: [tool: string, args: (f: Fixture) => Record<string, unknown>][] = [
  [
    "set_styles",
    (f) => ({
      updates: [
        { nodeIds: [f.a, f.b], style: "font-size: 14px" },
        { nodeIds: [f.c], declarations: [{ property: "color", value: "#111111" }] },
      ],
    }),
  ],
  [
    "set_text",
    (f) => ({
      updates: [
        { nodeId: f.a, text: "one" },
        { nodeId: f.b, html: "<b>two</b>" },
      ],
    }),
  ],
  [
    "set_node_props",
    (f) => ({
      updates: [
        { nodeId: f.a, name: "One" },
        { nodeId: f.b, name: "Two", locked: true },
      ],
    }),
  ],
  [
    "set_tokens",
    () => ({
      tokens: [
        { name: "--ink", type: "color", value: "var(--black)" },
        { name: "--black", type: "color", value: "#000000" },
      ],
    }),
  ],
];

describe("the batch forms (#175)", () => {
  test.each(BATCHES)("%s: one undo step, one change to wait for", async (tool, args) => {
    const f = await fixture();
    const watcher = await connectClient(f.server.url, "watcher");
    const wait = async (since?: string) =>
      output<Waited>(
        (await watcher.callTool({
          name: "wait_for_changes",
          arguments: { timeoutMs: 0, authors: "all", ...(since === undefined ? {} : { since }) },
        })) as Awaited<ReturnType<typeof f.call>>,
      );
    try {
      const { cursor } = await wait();
      const before = canonical(f.session);
      output(await f.call(tool, args(f)));
      expect(canonical(f.session)).not.toBe(before);
      expect((await wait(cursor)).changes).toHaveLength(1);
      f.session.undo();
      expect(canonical(f.session)).toBe(before);
    } finally {
      await watcher.close();
    }
  });

  test.each(BATCHES)(
    "%s: in a transaction, seen by the next read of the block",
    async (tool, args) => {
      const f = await fixture();
      const before = canonical(f.session);
      const { transactionId } = output<{ transactionId: string }>(
        await f.call("begin_transaction"),
      );
      output(await f.call(tool, { ...args(f), transactionId }));
      expect(canonical(f.session)).toBe(before);
      output(await f.call("commit_transaction", { transactionId }));
      expect(canonical(f.session)).not.toBe(before);
      f.session.undo();
      expect(canonical(f.session)).toBe(before);
    },
  );

  test("a batch changes each node as asked", async () => {
    const f = await fixture();
    // oxlint-disable-next-line no-await-in-loop -- one command after the other
    for (const [tool, args] of BATCHES) output(await f.call(tool, args(f)));
    expect(f.nodeOf(f.a)).toMatchObject({
      name: "One",
      text: "one",
      styles: { "font-size": "14px" },
    });
    expect(f.nodeOf(f.b)).toMatchObject({ name: "Two", locked: true, text: "two" });
    expect(f.nodeOf(f.c)?.styles).toEqual({ color: "#111111" });
    expect(f.session.document.tokens.items["--ink"]?.values).toEqual({ default: "var(--black)" });
  });

  test("an entry that cannot be refuses the whole call and is named", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    for (const [tool, args, message] of [
      [
        "set_styles",
        {
          updates: [
            { nodeIds: [f.a], style: "gap: 1px" },
            { nodeIds: ["nope"], style: "gap: 1px" },
          ],
        },
        "`nope` (`updates[1]`) is not a node.",
      ],
      [
        "set_text",
        {
          updates: [
            { nodeId: f.a, text: "x" },
            { nodeId: f.card, text: "x" },
          ],
        },
        "`updates[1]`:",
      ],
      [
        "set_tokens",
        {
          tokens: [
            { name: "--a", type: "color", value: "red" },
            { name: "--b", type: "color", value: "8px" },
          ],
        },
        "`tokens[1]`: `8px`",
      ],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one command after the other
      const error = toolError(await f.call(tool, args));
      expect(error.kind).toBe("command");
      expect(error.message).toContain(message);
    }
    expect(canonical(f.session)).toBe(before);
  });

  test("the schema takes one form, with at most its entries", async () => {
    const f = await fixture();
    const style = { nodeIds: [f.a], style: "gap: 1px" };
    const text = { nodeId: f.a, text: "x" };
    const name = { nodeId: f.a, name: "x" };
    const refused: [string, Record<string, unknown>][] = [
      ["set_styles", {}],
      ["set_styles", { ...style, updates: [style] }],
      ["set_styles", { style: "gap: 1px", updates: [style] }],
      ["set_styles", { updates: [] }],
      ["set_styles", { updates: [{ nodeIds: [f.a] }] }],
      ["set_styles", { updates: [{ ...style, declarations: [] }] }],
      ["set_styles", { updates: Array.from({ length: MAX_BATCH_ENTRIES + 1 }, () => style) }],
      ["set_text", {}],
      ["set_text", { text: "x" }],
      ["set_text", { ...text, updates: [text] }],
      ["set_text", { updates: [{ ...text, html: "x" }] }],
      ["set_node_props", { name: "x" }],
      ["set_node_props", { hidden: true, updates: [name] }],
      ["set_node_props", { updates: [{ nodeIds: [f.a], name: "x" }] }],
      ["set_tokens", { tokens: [] }],
      ["set_tokens", { name: "--a", type: "color", value: "red" }],
    ];
    for (const [tool, args] of refused) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      expectSchemaRefusal(await f.call(tool, args));
    }
  });
});

/** An update with an image to download. */
const styled = (nodeId: string) => ({
  nodeIds: [nodeId],
  style: "background-image: url(https://example.com/a.png)",
});

describe("set_styles: updates", () => {
  test("each diagnostic has its update's index, the rest applies", async () => {
    const f = await fixture();
    const { diagnostics } = output<Written>(
      await f.call("set_styles", {
        updates: [
          { nodeIds: [f.a], style: "color: #111111" },
          { nodeIds: [f.b], style: "float: left; color: #222222" },
        ],
      }),
    );
    expect(diagnostics).toMatchObject([
      { update: 1, property: "float", reason: "unsupported-property" },
    ]);
    expect(f.nodeOf(f.b)?.styles).toEqual({ color: "#222222" });
  });

  test("images: each update's are added once, and one that fails is said in each", async () => {
    const f = await fixture();
    const missing = "https://example.com/missing.png";
    const { diagnostics } = output<Written>(
      await f.call("set_styles", {
        updates: [
          { nodeIds: [f.a], style: `background-image: url(${PNG_DATA_URL})` },
          { nodeIds: [f.b], style: `background-image: url(${missing}); gap: 1px` },
          { nodeIds: [f.c], declarations: [{ property: "background", value: `url(${missing})` }] },
          { nodeIds: [f.c], style: `background-image: url(asset://${"0".repeat(64)})` },
        ],
      }),
    );
    expect(diagnostics.map(({ reason, update, property }) => [reason, update, property])).toEqual([
      ["image-not-added", 1, "background-image"],
      ["image-not-added", 2, "background"],
      ["unknown-asset", 3, "background-image"],
    ]);
    expect(f.requests).toEqual([missing]);
    expect(f.nodeOf(f.a)?.styles["background-image"]).toMatch(/^url\(asset:\/\//);
    expect(f.nodeOf(f.b)?.styles).toEqual({ "row-gap": "1px", "column-gap": "1px" });
  });

  test("images: the limit is the call's, not each update's", async () => {
    const f = await fixture();
    const { diagnostics } = output<{ diagnostics: (Diagnostic & { cause?: string })[] }>(
      await f.call("set_styles", {
        updates: Array.from({ length: MAX_IMAGES_PER_CALL + 1 }, (_, i) => ({
          nodeIds: [f.a],
          style: `background-image: url(https://example.com/${i}.png)`,
        })),
      }),
    );
    expect(f.requests).toHaveLength(MAX_IMAGES_PER_CALL);
    expect(diagnostics.at(-1)).toMatchObject({ update: MAX_IMAGES_PER_CALL, cause: "call-limit" });
  });

  test("images: a call that names an unknown node downloads none", async () => {
    const f = await fixture();
    const batch = toolError(await f.call("set_styles", { updates: [styled(f.a), styled("nope")] }));
    expect(batch.message).toContain("`nope` (`updates[1]`) is not a node.");
    expect(toolError(await f.call("set_styles", styled("nope"))).message).toStartWith(
      "`nope` is not a node. ",
    );
    expect(f.requests).toEqual([]);
  });

  test("fonts: only the nodes of the updates that set a family are checked", async () => {
    const f = await fixture();
    output(await f.call("set_styles", { nodeIds: [f.c], style: "font-family: Nope" }));
    const { diagnostics } = output<Written>(
      await f.call("set_styles", {
        updates: [
          { nodeIds: [f.a], style: "font-family: Nope" },
          { nodeIds: [f.c], style: "color: #111111" },
          // Refused, where the same one was kept above.
          { nodeIds: [f.c], style: "font-family: Nope !important" },
        ],
      }),
    );
    expect(diagnostics.map(({ reason }) => reason)).toEqual([
      "important-not-supported",
      "missing-font",
    ]);
    expect(diagnostics[1]?.nodeIds).toEqual([f.a]);
  });
});

test("set_text: updates, only the html that names a font has its node checked", async () => {
  const f = await fixture();
  output(await f.call("set_styles", { nodeIds: [f.c], style: "font-family: Nope" }));
  const { diagnostics } = output<Written>(
    await f.call("set_text", {
      updates: [
        { nodeId: f.a, html: `<span style="font-family: Nope">x</span>` },
        { nodeId: f.c, text: "y" },
      ],
    }),
  );
  expect(diagnostics).toMatchObject([{ reason: "missing-font", nodeIds: [f.a] }]);
});

test("set_tokens: every family of the list is checked, in every mode", async () => {
  const f = await fixture();
  output(await f.call("add_mode", { name: "brand" }));
  const { diagnostics } = output<{ diagnostics: { family: string }[] }>(
    await f.call("set_tokens", {
      tokens: [
        { name: "--body", type: "fontFamily", value: "Nope" },
        { name: "--title", type: "fontFamily", value: "Arial" },
        { name: "--title", type: "fontFamily", value: "Nada", mode: "brand" },
        { name: "--ink", type: "color", value: "#111111" },
      ],
    }),
  );
  expect(diagnostics.map(({ family }) => family)).toEqual(["Nope", "Nada"]);
});

describe("copies: edit inside a copy without reading the tree", () => {
  test("of duplicate_nodes, create_variants and an od-clone", async () => {
    const f = await fixture();
    const results = [
      await f.call("duplicate_nodes", { nodeIds: [f.card] }),
      await f.call("create_variants", { artboardId: f.card, count: 1 }),
      await f.call("insert_html", { parent: f.pageId, html: `<od-clone node="${f.card}"/>` }),
    ];
    for (const [i, result] of results.entries()) {
      const { nodeIds, copies } = output<{ nodeIds: string[]; copies: NodeCopy[] }>(result);
      expect(copies).toMatchObject([
        { sourceId: f.card, id: nodeIds[0] as string, named: [{ sourceId: f.a }] },
      ]);
      const id = copies[0]?.named[0]?.id as string;
      // oxlint-disable-next-line no-await-in-loop -- one command after the other
      output(await f.call("set_text", { updates: [{ nodeId: id, text: `copy ${i}` }] }));
      expect(f.nodeOf(id)).toMatchObject({ name: "A", text: `copy ${i}` });
    }
    expect(f.nodeOf(f.a)).toMatchObject({ text: "a" });
  });
});
