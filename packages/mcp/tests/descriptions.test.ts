import { MAX_NAMED_NODES } from "@opendesign/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  buildGuide,
  GUIDE_TOPIC_NAMES,
  type GuideTopic,
  LINT_RULES,
  TOOLS,
  TRANSACTION_IDLE_MS,
} from "../src/index.ts";
import {
  connect,
  type Connection,
  everyService,
  type ListedTool,
  memoryFixture,
  output,
  pointersOf,
  sizeOf,
  TEXT_BUDGET as BUDGET,
  textsOf,
} from "./helpers.ts";

/** A description may be longer than this with its reason here. */
const LONG = 1_000;
const LONG_REASONS: Readonly<Record<string, string>> = {};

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
  connection = await connect(memoryFixture().host, everyService());
  ({ tools } = await connection.client.listTools());
});
afterAll(() => connection.close());

const toolNamed = (name: string) => {
  const tool = tools.find((each) => each.name === name);
  if (tool === undefined) throw new Error(`No tool ${name}`);
  return tool;
};

const parameter = (tool: string, name: string) =>
  (toolNamed(tool).inputSchema as { properties: Record<string, { description: string }> })
    .properties[name]?.description;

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

test("what opens a file says that it stays behind, and which `file` the next calls name (#94)", () => {
  for (const name of ["open_file", "create_file"]) {
    const { description } = tools.find((tool) => tool.name === name) as ListedTool;
    expect(description).toContain("background tab");
    expect(description).toMatch(/`path`.* as `file` to every call about it/);
  }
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

  test("what replaced a pointer says the rule itself (#120)", () => {
    for (const tool of ["insert_html", "move_nodes", "duplicate_nodes", "move_page", "move_mode"]) {
      expect(parameter(tool, "index")).toContain("Past the end counts as the end.");
    }
    for (const tool of ["set_styles", "set_text", "set_node_props"]) {
      expect(parameter(tool, "updates")).toContain("one undo step");
    }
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
        '<od-text name="Value">99%</od-text>',
        "a name that is only shown does not count",
        "bold and other styled parts included",
        "namedCut",
        `at most ${MAX_NAMED_NODES}`,
        "image-not-added",
      ],
    ],
    [
      ["insert_html", "set_svg"],
      "import",
      ["url(#id)", "presentation attributes", "`currentColor`"],
    ],
    [["insert_html", "set_styles"], "css", ["calc(var(--s) * 2)", "`https` or `data:` URL"]],
    [
      ["create_artboard"],
      "workflow",
      ["white flex column", "`box-sizing: border-box`", "`position: relative`"],
    ],
    [["set_text"], "workflow", ["one node with its inline formatting", "keeps the ranges"]],
    [["duplicate_nodes", "create_variants"], "workflow", ["`copies`", "`{ sourceId, id }`"]],
    [
      ["begin_transaction"],
      "workflow",
      [
        `${TRANSACTION_IDLE_MS / 60_000} minutes`,
        "undo_my_changes and checkpoint are refused",
        "a read without it sees the document",
      ],
    ],
    [["get_document_info"], "workflow", ["`drafts`", "`session`"]],
    [
      ["undo_comment_changes", "get_comments"],
      "workflow",
      [
        "as `forComment` in every write",
        "commit_transaction alone",
        "undoes your part",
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
    [["lint"], "lint", ["`data.undecided`", "`data.on`", "`filtered`", "`notChecked`"]],
    [["get_computed_styles"], "lint", ["border box", "`overflow-wrap`", "`containingBlock`"]],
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
