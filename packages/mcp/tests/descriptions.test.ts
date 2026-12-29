import {
  HISTORY_LIMIT,
  MAX_BATCH_ENTRIES,
  MAX_MOVED_CHILDREN,
  MAX_NAMED_NODES,
  SVG_ELEMENTS,
} from "@opendesign/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  buildGuide,
  createMemoryAssetStore,
  createMemoryFontService,
  createTransactions,
  FONT_WAIT_MS,
  GUIDE_TOPIC_NAMES,
  type GuideTopic,
  LINT_RULES,
  TOOLS,
  TRANSACTION_IDLE_MS,
} from "../src/index.ts";
import {
  connect,
  type Connection,
  fakeApp,
  fakeRenderer,
  memoryFixture,
  output,
} from "./helpers.ts";

/**
 * What every agent reads of the tools at every session (#204): the descriptions and the parameters'
 * texts, all together. Past it, shorten a text or move a detail to a topic of the guide; raise it
 * only in a PR that says what the new text is worth to an agent that does not use the tool.
 */
const BUDGET = 25_300;

/** A description may be longer than this with its reason here. */
const LONG = 1_000;
const LONG_REASONS: Readonly<Record<string, string>> = {};

type ListedTool = { name: string; description?: string | undefined; inputSchema: unknown };

/** Every `description` inside a JSON schema. A property named `description` is a schema, not one. */
function parameterTexts(schema: unknown): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    key === "description" && typeof value === "string" ? [value] : parameterTexts(value),
  );
}

const textsOf = (tool: ListedTool) => [tool.description ?? "", ...parameterTexts(tool.inputSchema)];

const sizeOf = (tools: readonly ListedTool[]) =>
  tools.flatMap(textsOf).reduce((total, text) => total + text.length, 0);

/** The topics a tool's texts send to, in the form `see` writes. */
const pointersOf = (tool: ListedTool) =>
  textsOf(tool).flatMap((text) =>
    [...text.matchAll(/get_guide `([^`]*)`/g)].map((match) => match[1] as string),
  );

/**
 * The topics `tool` sends to in its own texts. `file` and `transactionId`, added to every document
 * tool, point to `workflow` for their own rule: they would stand in for any other pointer there.
 */
function ownPointersOf(tool: ListedTool): string[] {
  const { properties = {} } = tool.inputSchema as { properties?: Record<string, unknown> };
  const { file: _file, transactionId: _transactionId, ...own } = properties;
  return pointersOf({ ...tool, inputSchema: { properties: own } });
}

let connection: Connection;
let tools: ListedTool[];
beforeAll(async () => {
  connection = await connect(memoryFixture().host, {
    assets: createMemoryAssetStore().store,
    renderer: fakeRenderer().renderer,
    app: fakeApp().app,
    fonts: createMemoryFontService([]),
    transactions: createTransactions(),
  });
  ({ tools } = await connection.client.listTools());
});
afterAll(() => connection.close());

const toolNamed = (name: string) => {
  const tool = tools.find((each) => each.name === name);
  if (tool === undefined) throw new Error(`No tool ${name}`);
  return tool;
};

describe("the tools' texts", () => {
  test("stay within one budget, descriptions and parameters together", () => {
    expect(tools).toHaveLength(TOOLS.length);
    expect(sizeOf(tools)).toBeLessThanOrEqual(BUDGET);
  });

  test("a description or a parameter's text that grows past the budget is seen", () => {
    const longer = "x".repeat(BUDGET - sizeOf(tools) + 1);
    const [first, ...rest] = tools as [ListedTool, ...ListedTool[]];
    const described = { ...first, description: `${first.description}${longer}` };
    expect(sizeOf([described, ...rest])).toBe(BUDGET + 1);
    const nested = {
      ...first,
      inputSchema: {
        properties: {
          description: { items: { anyOf: [first.inputSchema, { description: longer }] } },
        },
      },
    };
    expect(sizeOf([nested, ...rest])).toBe(BUDGET + 1);
  });

  test(`a description over ${LONG} characters has its reason`, () => {
    const long = tools.filter(({ description = "" }) => description.length > LONG);
    expect(long.map(({ name }) => name)).toEqual(Object.keys(LONG_REASONS));
  });
});

describe("the tools' pointers to the guide", () => {
  test("each names a topic that exists", () => {
    const pointers = tools.flatMap((tool) => pointersOf(tool).map((topic) => [tool.name, topic]));
    expect(pointers.length).toBeGreaterThan(50);
    expect(pointers.filter(([, topic]) => !GUIDE_TOPIC_NAMES.includes(topic as never))).toEqual([]);
    // Written another way, a pointer would escape the line above.
    const loose = tools
      .flatMap(textsOf)
      .flatMap((text) => text.match(/topic `|`\w+` topic/g) ?? []);
    expect(loose).toEqual([]);
  });

  test("`file` and `transactionId` send to their rule wherever they are taken", () => {
    const own = new Set(["get_transaction_diff", "commit_transaction", "rollback_transaction"]);
    for (const tool of tools) {
      const { properties = {} } = tool.inputSchema as {
        properties?: Record<string, { description?: string }>;
      };
      for (const name of ["file", "transactionId"]) {
        if (properties[name] === undefined || (name === "transactionId" && own.has(tool.name))) {
          continue;
        }
        expect({ tool: tool.name, text: properties[name].description }).toEqual({
          tool: tool.name,
          text: expect.stringContaining("get_guide `workflow`"),
        });
      }
    }
  });

  /** What left a description, and the words that now hold it in the topic the tool points to. */
  const MOVED: readonly [tools: string[], topic: GuideTopic, held: string[]][] = [
    [
      ["insert_html"],
      "import",
      [
        '<od-clone node="ID"></od-clone>',
        "clone-text-ambiguous",
        '<od-text name="Value">99%</od-text>',
        "clone-text-unknown",
        "clone-text-ambiguous-name",
        "unknown-clone",
        "namedCut",
        `at most ${MAX_NAMED_NODES}`,
        "after its tag",
        "image-not-added",
        "call-limit",
        "50 images and 200 MB",
        "unknown-asset",
      ],
    ],
    [
      ["insert_html", "set_svg"],
      "import",
      [
        [...SVG_ELEMENTS].join(", "),
        "foreignObject",
        "url(#id)",
        "quoted or not",
        "presentation attributes",
      ],
    ],
    [["insert_html", "set_styles"], "css", ["calc(var(--s) * 2)", "image-not-added"]],
    [
      ["insert_html", "set_styles", "set_text", "set_text_styles", "create_artboard", "set_token"],
      "workflow",
      ["font-downloading", "missing-font", "first that is not generic"],
    ],
    [["add_google_font"], "workflow", ["all its weights but 1 and 1000"]],
    [["open_file"], "workflow", ["Opening a file downloads"]],
    [
      ["screenshot", "lint", "get_computed_styles", "render_breakpoints", "render_modes"],
      "workflow",
      ["font-downloading", `up to ${FONT_WAIT_MS / 1000} s`],
    ],
    [
      ["screenshot", "render_breakpoints", "render_modes"],
      "workflow",
      ["2000 pixels on its long side", "divided by it is a CSS pixel", "clipped to the node"],
    ],
    [
      ["create_artboard"],
      "workflow",
      ["`background-color: #ffffff`", "`box-sizing: border-box`", "`position: relative`"],
    ],
    [["set_text"], "workflow", ["`white-space: pre-wrap`", "`sup`"]],
    [
      ["set_styles", "set_text", "set_node_props"],
      "workflow",
      [`At most ${MAX_BATCH_ENTRIES} entries`, "`updates[3]`", "`update` in its diagnostic"],
    ],
    [
      ["duplicate_nodes", "create_variants"],
      "workflow",
      ["`{ sourceId, id, named }`", `At most ${MAX_NAMED_NODES} in all`, "`namedCut` past"],
    ],
    [
      ["insert_html", "move_nodes", "duplicate_nodes", "move_page", "move_mode"],
      "workflow",
      ["index-clamped"],
    ],
    [
      ["move_nodes"],
      "workflow",
      ["`affectedParents`", `at most ${MAX_MOVED_CHILDREN} \`children\``, "`childrenCut`"],
    ],
    [
      ["begin_transaction"],
      "workflow",
      [
        "bound to the document",
        `${TRANSACTION_IDLE_MS / 60_000} minutes`,
        "undo_my_changes is refused",
        "a read without it sees the document",
      ],
    ],
    [
      ["undo_comment_changes", "get_comments"],
      "workflow",
      [
        "as `forComment` to every",
        "commit_transaction alone",
        "only your own",
        "while the file stays open",
        "after the commit",
      ],
    ],
    [
      ["get_jsx", "get_tailwind"],
      "code",
      [
        "`:root` rule",
        "`{ file, src }`",
        "**`hidden`**",
        "**`inherited`**",
        "**`unsupported`**",
        "**`renamed`**",
      ],
    ],
    [["checkpoint"], "workflow", ["stays undone", `${HISTORY_LIMIT} entries`, "list_checkpoints"]],
    [
      ["lint"],
      "lint",
      [
        ...LINT_RULES.map((rule) => `- \`${rule}\`: `),
        "4.5:1, or 3:1",
        "24 px, or 18.67 px and bold",
        "5% at each end",
        "0.5 of the font size",
        "more than 0.5 px and at most 2 px",
        "44 × 44 px",
        "data.undecided",
        "not-rendered",
      ],
    ],
    [["get_computed_styles"], "lint", ["border box", "`overflow-wrap`", "unknown-node"]],
    [["get_computed_styles"], "workflow", ["**Overlays**", "`offsetBox`", "`containingBlock`"]],
    [["render_breakpoints"], "lint", ["`min-width` and `max-width` set aside", "4096 px"]],
    [["get_accessibility_tree"], "lint", ["already named by", '`role` "none"']],
  ];
  test.each(MOVED)("%j: what moved is in `%s`", (names, topic, held) => {
    const text = buildGuide(topic);
    for (const words of held) expect(text).toContain(words);
    for (const name of names) {
      expect({ name, topics: ownPointersOf(toolNamed(name)) }).toEqual({
        name,
        topics: expect.arrayContaining([topic]),
      });
    }
  });

  test("the `style` example works in both tools that show it", async () => {
    const { call } = connection;
    const { pageId } = output<{ pageId: string }>(await call("create_page", { name: "P" }));
    output(await call("set_token", { name: "--ink", type: "color", value: "#111111" }));
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await call("insert_html", { parent: pageId, html: "<div><p>Hello</p></div>" }),
    );
    const { matches } = output<{ matches: { id: string }[] }>(
      await call("find_nodes", { text: "Hello", under: nodeIds[0] as string }),
    );
    const nodeId = matches[0]?.id as string;
    for (const [name, target] of [
      ["set_styles", { nodeIds: [nodeId] }],
      ["set_text_styles", { nodeId, start: 0, end: 2 }],
    ] as const) {
      const { properties } = toolNamed(name).inputSchema as {
        properties: { style: { description: string } };
      };
      const style = properties.style.description.match(/`([^`]+)`/)?.[1];
      const { diagnostics } = output<{ diagnostics: unknown[] }>(
        // oxlint-disable-next-line no-await-in-loop -- one command after the other
        await call(name, { ...target, style }),
      );
      expect({ name, diagnostics }).toEqual({ name, diagnostics: [] });
    }
  });

  test("a property a tool leaves alone is sent to the tool that changes it", () => {
    expect(toolNamed("set_svg").description).toContain("name with set_node_props");
    // `google` comes whole: only the other two lists have pages.
    for (const name of ["limit", "offset"]) {
      const { properties } = toolNamed("list_fonts").inputSchema as {
        properties: Record<string, { description: string }>;
      };
      expect(properties[name]?.description).toContain("`installed` and `cached`");
    }
  });

  test("rollback_transaction says what it returns", () => {
    expect(toolNamed("rollback_transaction").description).toContain("Returns `transactionId`");
  });

  test("lint's description names every rule, for its `rules`", () => {
    for (const rule of LINT_RULES) expect(toolNamed("lint").description).toContain(`\`${rule}\``);
  });
});
