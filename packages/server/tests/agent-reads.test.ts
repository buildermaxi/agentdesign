// What tells that an agent has read a design (#32): reads made by agents over the real MCP server, in
// documents of the service.

import {
  agentReadsAnswer,
  createDocument,
  createSession,
  openDocument,
  readAgentReads,
} from "@opendesign/core";
import { createMemoryAssetStore, type RunningMcpServer, startMcpServer } from "@opendesign/mcp";
import { type Agent, connectAgent } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type AgentActivity, createAgentActivity } from "../src/agent-activity.ts";
import type { ServedDocument } from "../src/document.ts";
import { createDocumentService, type DocumentService } from "../src/document-service.ts";

/** An artboard with a text in it, and two comments of a person on it. */
const DESIGN = (() => {
  const session = createSession({ document: createDocument(), sessionSuffix: "file" });
  const run = (name: string, input: unknown) => {
    const done = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!done.ok) throw new Error(done.message);
    return done.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "Page 1" });
  const { nodeId } = run("createArtboard", { pageId, name: "First", width: 90, height: 90 });
  const first = nodeId as string;
  const node = { parent: first, type: "Text", tag: "p", text: "First" };
  const title = run("createNode", node).nodeId as string;
  for (const text of ["Bigger.", "Bolder."]) run("addComment", { nodeId: first, text });
  return { text: session.serialize(), first, title };
})();
const { first, title } = DESIGN;

let service: DocumentService;
let server: RunningMcpServer;
let activity: AgentActivity;
let agents: Agent[];
let told: number;

beforeEach(async () => {
  agents = [];
  told = 0;
  service = createDocumentService({ savesFirst: false, autosaves: true });
  activity = createAgentActivity({
    documentOf(on) {
      const document =
        typeof on === "string" ? service.at(on) : service.find((on as ServedDocument).documentId);
      return document && { id: document.documentId, path: document.path, served: document };
    },
    onChange: () => undefined,
    onRead: () => told++,
  });
  const { store } = createMemoryAssetStore();
  const started = await startMcpServer({
    services: {
      documents: { ...service.documents, resolvePath: async (path) => path },
      transactions: service.transactions,
      assets: store,
    },
    port: 0,
    onCall: activity.observe,
  });
  if (!started.ok) throw new Error(started.message);
  server = started;
});
afterEach(async () => {
  await Promise.all(agents.map((each) => each.close()));
  await service.end();
  await server.close();
});

async function agent(name: string) {
  const connected = await connectAgent(server.url, name);
  agents.push(connected);
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await connected.call(tool, args);
    return (result.structuredContent ?? {}) as Record<string, unknown>;
  };
}

async function opened(path = "/a"): Promise<ServedDocument> {
  const parsed = openDocument(DESIGN.text);
  if (!parsed.ok) throw new Error(parsed.message);
  const document = await service.load({
    path,
    document: parsed.document,
    text: DESIGN.text,
    read: async () => ({ ok: true, text: DESIGN.text }),
    save: async () => ({ ok: true }),
  });
  if (document === null) throw new Error("It has changes that are not saved.");
  service.open(document);
  return document;
}

/** Who last read the only document, and how; what is told is always what a page accepts. */
function read(): string[] {
  const all = activity.reads(service.documents.list());
  expect(readAgentReads(structuredClone(agentReadsAnswer(all)))).toEqual(all);
  expect(all.length).toBeLessThan(2);
  return (all[0]?.reads ?? []).map(({ agent: by, tool }) => `${by} ${tool}`);
}

describe("what an agent read (#32)", () => {
  test("is each agent's last read that succeeded, the newest first", async () => {
    await opened();
    const [claude, codex] = [await agent("claude"), await agent("codex")];
    await claude("get_tree");
    await claude("get_node", { nodeIds: [title] });
    await codex("get_tree");
    expect(read()).toEqual(["codex get_tree", "claude get_node"]);
    const [last, before] = activity.reads(service.documents.list())[0]!.reads;
    expect(last!.call).toBeGreaterThan(before!.call);
    expect(activity.calls().find(({ id }) => id === last!.call)?.tool).toBe("get_tree");
  });

  test("is no discovery, no refused call, no write, no wait and no selection of nothing", async () => {
    await opened();
    const claude = await agent("claude");
    await claude("get_guide");
    await claude("get_tree", { nodeId: "gone" });
    await claude("get_tree", { file: "/nowhere" });
    await expect(claude("draw_a_horse")).rejects.toThrow("not found");
    await claude("set_text", { nodeId: title, text: "Mine" });
    await claude("list_checkpoints");
    await claude("wait_for_changes", { timeoutMs: 1 });
    // Nobody views it: there is no selection to read.
    expect(await claude("get_selection", { file: "/a" })).toMatchObject({
      nodes: [],
      viewed: false,
    });
    expect(read()).toEqual([]);
  });

  test("is no search, comments, tokens or notes that are none", async () => {
    await opened();
    const [claude, codex] = [await agent("claude"), await agent("codex")];
    const { comments } = (await codex("get_comments")) as { comments: { id: string }[] };
    for (const { id: commentId } of comments) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, as an agent would
      await codex("resolve_comment", { commentId });
    }
    const answer = await claude("get_comments", { unresolvedOnly: true });
    expect(answer).toMatchObject({ comments: [] });
    expect(await claude("find_nodes", { name: "nowhere" })).toMatchObject({ matches: [] });
    expect(await claude("get_tokens")).toMatchObject({ tokens: [] });
    expect(await claude("get_notes")).toMatchObject({ notes: "" });
    expect(read()).toEqual(["codex get_comments"]);
    // A mode of one's own is something of the design, with no token yet.
    await claude("add_mode", { name: "dark" });
    await claude("get_tokens");
    expect(read()).toEqual(["claude get_tokens", "codex get_comments"]);
    await claude("find_nodes", { type: "Text" });
    expect(read()).toEqual(["claude find_nodes", "codex get_comments"]);
  });

  test("is none of what only its transaction has", async () => {
    await opened();
    const claude = await agent("claude");
    const { transactionId } = await claude("begin_transaction");
    await claude("export_html", { nodeId: first, transactionId });
    await claude("get_transaction_diff", { transactionId });
    expect(read()).toEqual([]);
    await claude("export_html", { nodeId: first });
    expect(read()).toEqual(["claude export_html"]);
  });

  test("is of the design read alone, with two open, and none of a call that names neither", async () => {
    const [one, two] = [await opened("/one"), await opened("/two")];
    const claude = await agent("claude");
    expect(await claude("get_tokens")).toMatchObject({ error: { reason: "file-required" } });
    expect(activity.reads([one, two]).flatMap(({ reads }) => reads)).toEqual([]);
    await claude("get_tree", { file: "/two" });
    expect(activity.reads([one, two])).toMatchObject([
      { document: two.documentId, reads: [{ agent: "claude" }] },
    ]);
  });
});

describe("another opening", () => {
  test("a document closed, or read again, takes its reads with it", async () => {
    const before = await opened();
    const claude = await agent("claude");
    await claude("get_tree");
    expect(activity.reads(service.documents.list())).toMatchObject([
      { document: before.documentId, generation: before.generation },
    ]);
    const again = await opened();
    expect(again.documentId).toBe(before.documentId);
    expect(again.generation).not.toBe(before.generation);
    expect(read()).toEqual([]);
    await claude("get_tree");
    expect(activity.reads(service.documents.list())).toMatchObject([
      { generation: again.generation, reads: [{ agent: "claude" }] },
    ]);
  });

  test("a read is told as it is made, and no other call", async () => {
    await opened();
    const claude = await agent("claude");
    await claude("set_text", { nodeId: title, text: "Mine" });
    expect(told).toBe(0);
    await claude("get_tree");
    expect(told).toBe(1);
  });
});
