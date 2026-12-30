import {
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { TreeEntry } from "@opendesign/core";
import { MILESTONE_1_CARD } from "@opendesign/core/testing";

/** What a tool call answers, as the SDK's client gives it. */
export type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};

export type Agent = {
  name: string;
  client: Client;
  call(tool: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
};

/**
 * The SDK's client, connected over HTTP to the MCP server at `url` as agent `name`. `headers`: what
 * every request carries besides, as a client configured with a token does.
 */
export function connectAgent(
  url: string,
  name: string,
  headers: Record<string, string> = {},
): Promise<Agent> {
  return connectAgentOver(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
    name,
  );
}

/** The same client over stdio, to the program `command` starts, which is given `env` and no more. */
export function connectAgentByStdio(
  [command, ...args]: readonly [string, ...string[]],
  name: string,
  env: Record<string, string>,
): Promise<Agent> {
  return connectAgentOver(new StdioClientTransport({ command, args, env, stderr: "ignore" }), name);
}

/** The same client over another transport: a relay in a process of its own. */
export async function connectAgentOver(transport: Transport, name: string): Promise<Agent> {
  const client = new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  return {
    name,
    client,
    async call(tool, args = {}) {
      return (await client.callTool({ name: tool, arguments: args })) as ToolResult;
    },
    close: () => client.close(),
  };
}

/** Calls a tool that must succeed, and gives its structured output. */
export type Call = (
  tool: string,
  args?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** What `buildWalletCard` made. */
export type WalletCard = {
  pageId: string;
  /** The artboard the card is in. */
  board: string;
  card: string;
  title: string;
  amount: string;
  value: string;
  send: string;
  /** Deleted by the last step. */
  cancel: string;
};

/**
 * The first work of an agent in an empty document, one tool call at a time: a page, an artboard,
 * two tokens, the milestone 1 card, then a change of each kind to it. Every host is driven through
 * it: `e2e.test.ts` over a memory host, the smoke test in the app, and the host trace in both.
 * Throws when a reply is not what that work needs.
 */
export async function buildWalletCard(call: Call): Promise<WalletCard> {
  const { pageId } = (await call("create_page", { name: "Wallet" })) as { pageId: string };
  const { nodeId: board } = (await call("create_artboard", {
    pageId,
    name: "Send · mobile",
    width: 390,
    height: 844,
  })) as { nodeId: string };
  await call("set_tokens", {
    tokens: [
      { name: "--ink", type: "color", value: "#111827" },
      { name: "--brand", type: "color", value: "#F7931A" },
    ],
  });
  expectSame("get_tokens", await call("get_tokens"), {
    modes: ["default"],
    tokens: [
      { name: "--brand", type: "color", value: "#f7931a", values: { default: "#f7931a" } },
      { name: "--ink", type: "color", value: "#111827", values: { default: "#111827" } },
    ],
  });
  const inserted = (await call("insert_html", { parent: board, html: MILESTONE_1_CARD })) as {
    nodeIds: string[];
    diagnostics: unknown[];
  };
  expectSame("insert_html's diagnostics", inserted.diagnostics, []);
  expectSame("the top-level nodes inserted", inserted.nodeIds.length, 1);
  const [card = ""] = inserted.nodeIds;

  const { node: tree } = (await call("get_tree", { nodeId: card, depth: 3 })) as {
    node: TreeEntry;
  };
  const [title, amount, value, send, cancel] = ["Title", "Amount", "Value", "Send", "Cancel"].map(
    (name) => nodeNamed(tree, name),
  ) as [string, string, string, string, string];

  const styled = await call("set_styles", {
    nodeIds: [send],
    declarations: [
      { property: "padding", value: "12px 24px" },
      { property: "border-radius", value: null },
    ],
  });
  expectSame("set_styles's diagnostics", styled.diagnostics, []);
  await call("set_text", { nodeId: title, text: "Send BTC" });
  await call("move_nodes", { nodeIds: [value], parent: amount, index: 0 });
  const { deleted, deletedCount } = await call("delete_nodes", { nodeIds: [cancel] });
  expectSame("delete_nodes", { deleted, deletedCount }, { deleted: [cancel], deletedCount: 1 });
  const { node } = (await call("get_node", { nodeId: send })) as {
    node: { text?: string; styles?: Record<string, string> };
  };
  expectSame("the Send button's text", node.text, "Send");
  expectSame("the Send button's padding", node.styles?.["padding-left"], "24px");
  expectSame("the Send button's radius", node.styles?.["border-top-left-radius"], undefined);
  return { pageId, board, card, title, amount, value, send, cancel };
}

/** The ID of the first node named `name` in a `get_tree` entry, itself included. */
export function nodeNamed(tree: TreeEntry, name: string): string {
  const stack = [tree];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    if (entry.name === name) return entry.id;
    stack.push(...(entry.children ?? []).toReversed());
  }
  throw new Error(`No node named ${name}.`);
}

/** Throws unless `actual` and `expected` are the same JSON, their keys in the same order. */
export function expectSame(what: string, actual: unknown, expected: unknown): void {
  const [found, wanted] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (found !== wanted) throw new Error(`${what}: expected ${wanted}, got ${found}.`);
}

/**
 * `agent`, whose calls that say no project or no design are for `project` and for the design it last
 * opened, made or listed: what a test of one project needs not say each time. What a call that says none
 * gets from the server is tested with an agent of no project.
 */
export function workingIn(agent: Agent, project: string): Agent {
  let last: string | undefined;
  return {
    ...agent,
    async call(tool, args = {}) {
      const inProject = ["create_file", "add_image", "list_files"].includes(tool);
      const said = inProject
        ? { project }
        : tool === "get_guide" || tool === "open_file"
          ? {}
          : last;
      const named = typeof said === "string" ? { file: said } : said;
      const result = await agent.call(tool, { ...named, ...args });
      const { path, files } = (result.structuredContent ?? {}) as {
        path?: string;
        files?: { path: string }[];
      };
      if (tool === "create_file" || tool === "open_file") last = path ?? last;
      if (tool === "list_files") last ??= files?.[0]?.path;
      return result;
    },
  };
}
