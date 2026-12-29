// What the Agents panel tells of the agents' work, request by request (#22): made by agents over
// the real MCP server and by a person, in a document of the service. What a call is told to have
// checked is in `packages/mcp/tests/call-checks.test.ts`, the page in `agent-review.test.ts`.

import {
  type AgentRequest,
  createDocument,
  createSession,
  type DocumentWork,
  MAX_WORK_REQUESTS,
  openDocument,
  readAgentWork,
} from "@opendesign/core";
import {
  createMemoryAssetStore,
  type ExportFiles,
  type MeasureResult,
  type Renderer,
  type RunningMcpServer,
  startMcpServer,
} from "@opendesign/mcp";
import { type Agent, connectAgent } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type AgentActivity, createAgentActivity } from "../src/agent-activity.ts";
import type { WriteResult } from "../src/atomic-write.ts";
import type { ServedDocument } from "../src/document.ts";
import { createDocumentService, type DocumentService } from "../src/document-service.ts";

/** Two artboards, a text in each, and two comments of a person on the first. */
const DESIGN = (() => {
  const session = createSession({ document: createDocument(), sessionSuffix: "file" });
  const run = (name: string, input: unknown) => {
    const done = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!done.ok) throw new Error(done.message);
    return done.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "Page 1" });
  const board = (name: string) => {
    const { nodeId } = run("createArtboard", { pageId, name, width: 90, height: 90 });
    const text = { parent: nodeId, type: "Text", tag: "p", text: name };
    return [nodeId as string, run("createNode", text).nodeId as string] as const;
  };
  const [first, title] = board("First");
  const [second, other] = board("Second");
  const comment = (text: string) => run("addComment", { nodeId: first, text }).commentId as string;
  const [bigger, bolder] = [comment("Bigger."), comment("Bolder.")];
  return {
    text: session.serialize(),
    pageId: pageId as string,
    first,
    title,
    second,
    other,
    bigger,
    bolder,
  };
})();
const { pageId, first, title, second, other, bigger, bolder } = DESIGN;

/** A board as the render window measures it, and nothing to say of its text. */
const RENDERED: MeasureResult = {
  ok: true,
  elements: [
    {
      box: { x: 0, y: 0, width: 90, height: 90 },
      scrollWidth: 90,
      scrollHeight: 90,
      clientWidth: 90,
      clientHeight: 90,
      clientLeft: 0,
      clientTop: 0,
      offsetLeft: 0,
      offsetTop: 0,
      offsetWidth: 90,
      offsetHeight: 90,
      styles: {},
    },
    null,
  ],
};

let saving: () => Promise<WriteResult>;
let measuring: () => Promise<MeasureResult>;
let service: DocumentService;
let server: RunningMcpServer;
let activity: AgentActivity;
let agents: Agent[];
let told: number;

const renderer: Renderer = {
  capture: async ({ format, scale }) => ({
    ok: true,
    bytes: new Uint8Array([1]),
    type: `image/${format ?? "png"}`,
    width: 90,
    height: 90,
    scale,
  }),
  measure: () => measuring(),
  accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
  print: async () => ({ ok: true, bytes: new Uint8Array([1]), pages: [{ width: 90, height: 90 }] }),
};
/** A disk where only `/there.png` is taken. */
const files: ExportFiles = {
  place: async (path) =>
    path === "/there.png"
      ? { ok: false, reason: "already-exists", message: "There is a file there." }
      : { ok: true, path },
  write: async () => ({ ok: true }),
};

beforeEach(async () => {
  saving = async () => ({ ok: true });
  measuring = async () => RENDERED;
  agents = [];
  told = 0;
  // As the app's server: an answer first, its save after.
  service = createDocumentService({ savesFirst: false, autosaves: true, onWork: () => told++ });
  activity = createAgentActivity({
    documentOf(on) {
      const document =
        typeof on === "string" ? service.at(on) : service.find((on as ServedDocument).documentId);
      return document && { id: document.documentId, path: document.path, served: document };
    },
    onChange: () => undefined,
    onWork: () => told++,
  });
  const { store } = createMemoryAssetStore();
  const started = await startMcpServer({
    services: {
      documents: { ...service.documents, resolvePath: async (path) => path },
      transactions: service.transactions,
      assets: store,
      renderer,
      files,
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
    save: () => saving(),
  });
  if (document === null) throw new Error("It has changes that are not saved.");
  service.open(document);
  return document;
}

/** What is told of the only document, which is always what a page accepts. */
function work(): DocumentWork {
  const all = activity.work(service.documents.list());
  expect(readAgentWork(structuredClone(all))).toEqual(all);
  expect(all.length).toBeLessThan(2);
  return all[0] ?? { ...NOTHING, document: "", generation: 0, revision: 0 };
}
const NOTHING = { requests: [], checks: [], failures: [], reads: [] };
/** Each request in short: whose, where, for what, and how many changes stand. */
const brief = (requests: readonly AgentRequest[] = work().requests) =>
  requests.map(({ agent: by, board, key, changes, undone }) => {
    const where = board === first ? "first" : board === second ? "second" : board;
    return `${by} ${where} ${key.kind} ${changes - undone}/${changes}`;
  });
const toolsOf = ({ calls }: AgentRequest) =>
  calls.map((id) => activity.calls().find((call) => call.id === id)?.tool);
const color = (nodeId: string, value: string, more: object = {}) => ({
  nodeIds: [nodeId],
  style: `color: ${value}`,
  ...more,
});
const humanColor = (document: ServedDocument, nodeId: string, value: string) =>
  document.human.execute("setStyles", {
    nodeIds: [nodeId],
    declarations: [{ property: "color", value }],
  });

const saves = () => work().requests.map(({ saved }) => saved);
const states = () => work().checks.map(({ result }) => result.state);
/** A render window that could not answer. */
const late = async (): Promise<MeasureResult> => ({
  ok: false,
  reason: "timeout",
  message: "Too slow.",
});

describe("requests", () => {
  test("changes for one comment are one request, however far apart and whatever came between", async () => {
    await opened();
    const [claude, codex] = [await agent("claude"), await agent("codex")];
    await claude("set_styles", color(title, "red", { forComment: bigger }));
    await claude("set_styles", color(title, "blue", { forComment: bolder }));
    await codex("set_styles", color(title, "green", { forComment: bigger }));
    await claude("insert_html", { parent: first, html: "<p>New</p>", forComment: bigger });
    expect(brief()).toEqual([
      "claude first comment 2/2",
      "codex first comment 1/1",
      "claude first comment 1/1",
    ]);
    const [latest] = work().requests;
    expect(latest?.key).toEqual({ kind: "comment", id: bigger });
    expect(latest?.nodeIds).toHaveLength(2);
    expect(toolsOf(latest!)).toEqual(["set_styles", "insert_html"]);
  });

  test("a transaction is one request, with the calls staged in it; a call for none is its own", async () => {
    await opened();
    const claude = await agent("claude");
    const { transactionId } = await claude("begin_transaction");
    await claude("set_text", { nodeId: title, text: "Staged", transactionId });
    await claude("set_styles", color(title, "red", { transactionId }));
    expect(brief()).toEqual([]);
    await claude("commit_transaction", { transactionId });
    // Close in time, and nothing says they belong together.
    await claude("set_text", { nodeId: title, text: "One" });
    await claude("set_text", { nodeId: title, text: "Two" });
    expect(brief()).toEqual([
      "claude first change 1/1",
      "claude first change 1/1",
      "claude first transaction 1/1",
    ]);
    const block = work().requests[2]!;
    expect(block.key).toEqual({ kind: "transaction", id: transactionId as string });
    expect(toolsOf(block)).toEqual(["set_text", "set_styles", "commit_transaction"]);
  });

  test("a block committed for a comment is that comment's, with what was staged in it", async () => {
    await opened();
    const claude = await agent("claude");
    const { transactionId: dropped } = await claude("begin_transaction");
    await claude("set_text", { nodeId: "gone", text: "No", transactionId: dropped });
    await claude("rollback_transaction", { transactionId: dropped });
    const { transactionId } = await claude("begin_transaction");
    await claude("set_text", { nodeId: title, text: "Staged", transactionId });
    await claude("delete_nodes", { nodeIds: ["gone"], transactionId });
    // Nothing is made of it yet: what failed is told by itself.
    expect(work().failures).toHaveLength(2);
    await claude("commit_transaction", { transactionId, forComment: bigger });
    const [block, ...more] = work().requests;
    expect(more).toEqual([]);
    expect(block?.key).toEqual({ kind: "comment", id: bigger });
    // The call that failed too, and none of another block.
    expect(toolsOf(block!)).toEqual(["set_text", "delete_nodes", "commit_transaction"]);
    expect(work().failures).toHaveLength(1);
  });

  test("are told by board: both ends of a move, where a node was deleted, none for pages, tokens and notes", async () => {
    await opened();
    const claude = await agent("claude");
    await claude("move_nodes", { nodeIds: [title], parent: second });
    expect(brief()).toEqual(["claude second change 1/1", "claude first change 1/1"]);
    // On the board it left, there is only the board to show.
    expect(work().requests.map(({ nodeIds }) => nodeIds)).toEqual([[title], []]);
    await claude("delete_nodes", { nodeIds: [other], forComment: bigger });
    expect(brief()[0]).toBe("claude second comment 1/1");
    await claude("rename_page", { pageId, name: "Home" });
    await claude("set_token", { name: "--ink", type: "color", value: "#000000" });
    await claude("set_notes", { text: "Calm." });
    expect(brief().slice(0, 3)).toEqual(Array(3).fill("claude null change 1/1"));
    expect(work().requests[0]).toMatchObject({ nodeIds: [], changes: 1, undone: 0 });
    // A board that went is still told of, by the ID it had.
    await claude("delete_nodes", { nodeIds: [first] });
    expect(brief()[0]).toBe("claude first change 1/1");
  });

  test("the notes undone show as undone, on no board", async () => {
    await opened();
    const claude = await agent("claude");
    await claude("set_notes", { text: "Calm." });
    await claude("undo_my_changes");
    expect(work().requests).toMatchObject([{ board: null, changes: 1, undone: 1, nodeIds: [] }]);
  });

  test("talk in a thread is no work, nor is what a person does", async () => {
    const document = await opened();
    const claude = await agent("claude");
    await claude("reply_to_comment", { commentId: bigger, text: "On it." });
    await claude("resolve_comment", { commentId: bigger });
    await humanColor(document, title, "red");
    expect(activity.work([document])).toEqual([]);
  });

  test(`the last ${MAX_WORK_REQUESTS} are kept`, async () => {
    const document = await opened();
    for (let i = 0; i <= MAX_WORK_REQUESTS; i++) {
      const input = { pageId, name: `${i}` };
      // oxlint-disable-next-line no-await-in-loop -- in this order
      await document.host.execute("renamePage", input, { kind: "agent", id: "claude" });
    }
    expect(document.work.requests()).toHaveLength(MAX_WORK_REQUESTS);
    expect(document.work.requests().at(-1)?.revisions).toEqual([2]);
  });
});

describe("an edit and its save", () => {
  test("a save that waits is not told as made, nor one that failed", async () => {
    await opened();
    const claude = await agent("claude");
    const held = Promise.withResolvers<WriteResult>();
    saving = () => held.promise;
    await claude("set_text", { nodeId: title, text: "Mine" });
    // Answered already: the edit is made, and nothing says it is in the file.
    expect(saves()).toEqual(["pending"]);
    let before = told;
    held.resolve({ ok: false, message: "The disk is full." });
    await until(() => saves()[0] === "failed");
    expect(told).toBeGreaterThan(before);
    saving = async () => ({ ok: true });
    before = told;
    await claude("set_text", { nodeId: other, text: "More" });
    await until(() => saves().every((saved) => saved === "saved"));
    expect(told).toBeGreaterThan(before);
  });
});

describe("the save of a change undone and done again", () => {
  test("is of what is there now: done again, it is not saved until that is written", async () => {
    const document = await opened();
    const claude = await agent("claude");
    await claude("set_text", { nodeId: title, text: "Mine" });
    await until(() => saves()[0] === "saved");
    await document.human.undo();
    await until(() => saves()[0] === "saved");
    const held = Promise.withResolvers<WriteResult>();
    saving = () => held.promise;
    await document.human.redo();
    expect(brief()).toEqual(["claude first change 1/1"]);
    expect(saves()).toEqual(["pending"]);
    held.resolve({ ok: false, message: "The disk is full." });
    await until(() => saves()[0] !== "pending");
    expect(saves()).toEqual(["failed"]);
  });
});

describe("checks", () => {
  const lint = { nodeId: first, rules: ["overflow"] };

  test("hold for what they looked at, until something there changes", async () => {
    const document = await opened();
    const [claude, codex] = [await agent("claude"), await agent("codex")];
    await claude("set_text", { nodeId: title, text: "Mine" });
    await claude("lint", lint);
    await claude("screenshot", { nodeId: title });
    const { checks, revision } = work();
    expect(checks.map(({ tool, board, nodeIds }) => [tool, board, nodeIds])).toEqual([
      ["screenshot", first, [title]],
      ["lint", first, [first]],
    ]);
    expect(checks[1]).toMatchObject({ agent: "claude", revision, modes: [], widths: [] });
    expect(checks[1]?.result).toMatchObject({ state: "done", findings: 0, notChecked: [] });
    expect(checks[1]).toHaveProperty("result.skipped", expect.arrayContaining(["contrast"]));
    // Elsewhere, or in a thread: what it shows is the same.
    await codex("set_text", { nodeId: other, text: "Theirs" });
    await codex("reply_to_comment", { commentId: bigger, text: "Seen." });
    await codex("set_notes", { text: "Calm." });
    expect(work().checks).toHaveLength(2);
    await humanColor(document, title, "red");
    expect(work().checks).toEqual([]);
    // What was found once is not found again by going back.
    await document.human.undo();
    expect(work().checks).toEqual([]);
  });

  test("a token, whoever sets it, ends those of every board; an undo ends its board's", async () => {
    await opened();
    const [claude, codex] = [await agent("claude"), await agent("codex")];
    await claude("lint", lint);
    await claude("lint", { ...lint, nodeId: second });
    expect(work().checks).toHaveLength(2);
    await codex("set_token", { name: "--ink", type: "color", value: "#000000" });
    expect(work().checks).toEqual([]);
    await claude("set_text", { nodeId: title, text: "Mine" });
    await claude("lint", lint);
    await claude("lint", { ...lint, nodeId: second });
    await claude("undo_my_changes");
    expect(work().checks.map(({ board }) => board)).toEqual([second]);
  });

  test("asked the same again, the last answer counts; one that could not look takes none away", async () => {
    await opened();
    const claude = await agent("claude");
    measuring = late;
    await claude("lint", lint);
    await claude("lint", lint);
    expect(work().checks.map(({ result }) => result)).toEqual([
      { state: "unavailable", reason: "timeout" },
    ]);
    // The call before it failed too, and shows as any other.
    expect(work().failures).toEqual([{ call: 1, agent: "claude", board: first }]);
    measuring = async () => RENDERED;
    await claude("lint", lint);
    await claude("lint", lint);
    expect(states()).toEqual(["done"]);
    // Other rules are another question.
    await claude("lint", { ...lint, rules: ["missing-image"] });
    expect(states()).toEqual(["done", "done"]);
    measuring = late;
    await claude("lint", lint);
    expect(states()).toEqual(["unavailable", "done", "done"]);
  });

  test("one overtaken by a change while it rendered is of what it read", async () => {
    const document = await opened();
    const claude = await agent("claude");
    const rendering = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<MeasureResult>();
    measuring = () => (rendering.resolve(), answer.promise);
    const slow = claude("lint", lint);
    await rendering.promise;
    await humanColor(document, title, "red");
    answer.resolve(RENDERED);
    await slow;
    expect(work().checks).toEqual([]);
  });

  test("one overtaken takes no newer one's place", async () => {
    const document = await opened();
    const claude = await agent("claude");
    const rendering = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<MeasureResult>();
    measuring = () => (rendering.resolve(), answer.promise);
    const slow = claude("lint", lint);
    await rendering.promise;
    await humanColor(document, title, "red");
    measuring = async () => RENDERED;
    await claude("lint", lint);
    const { checks } = work();
    expect(checks).toHaveLength(1);
    answer.resolve(RENDERED);
    await slow;
    expect(work().checks).toEqual(checks);
  });

  test("one of a transaction's copy counts once that very copy is applied", async () => {
    await opened();
    const claude = await agent("claude");
    const { transactionId } = await claude("begin_transaction");
    await claude("set_text", { nodeId: title, text: "Staged", transactionId });
    await claude("lint", { ...lint, transactionId });
    await claude("set_text", { nodeId: title, text: "Staged again", transactionId });
    await claude("screenshot", { nodeId: first, transactionId });
    expect(work().checks).toEqual([]);
    await claude("commit_transaction", { transactionId });
    const { checks, revision } = work();
    // The lint was of a copy written to since.
    expect(checks.map(({ tool, revision: of }) => [tool, of])).toEqual([["screenshot", revision]]);
    // One rolled back checked nothing that is there.
    const next = await claude("begin_transaction");
    await claude("set_text", { nodeId: other, text: "Never", transactionId: next.transactionId });
    await claude("lint", { ...lint, nodeId: second, transactionId: next.transactionId });
    await claude("rollback_transaction", { transactionId: next.transactionId });
    expect(work().checks).toHaveLength(1);
  });
});

describe("failed calls", () => {
  test("are told on the board they named, or with their request", async () => {
    await opened();
    const claude = await agent("claude");
    await claude("set_styles", color(title, "red", { forComment: bigger }));
    await claude("set_styles", { nodeIds: [title, "gone"], style: "top: 0", forComment: bigger });
    await claude("set_text", { nodeId: first, text: "An artboard has none." });
    await claude("get_node", { nodeIds: ["gone"] });
    const { requests, failures } = work();
    expect(toolsOf(requests[0]!)).toEqual(["set_styles", "set_styles"]);
    const failed = failures.map(({ call, board }) => [
      activity.calls().find(({ id }) => id === call)?.tool,
      board,
    ]);
    expect(failed).toEqual([
      ["get_node", null],
      ["set_text", first],
    ]);
  });
});

describe("calls for one comment on two boards", () => {
  test("are each told on the board they changed or named, and on both when they named none", async () => {
    await opened();
    const claude = await agent("claude");
    await claude("set_styles", color(title, "red", { forComment: bigger }));
    await claude("set_text", { nodeId: other, text: "Theirs", forComment: bigger });
    await claude("set_styles", { nodeIds: [title, "gone"], style: "top: 0", forComment: bigger });
    await claude("reply_to_comment", { commentId: bigger, text: "Done." });
    const callsOf = (board: string) =>
      toolsOf(work().requests.find((request) => request.board === board)!);
    expect(callsOf(first)).toEqual(["set_styles", "set_styles", "reply_to_comment"]);
    expect(callsOf(second)).toEqual(["set_text", "reply_to_comment"]);
    expect(work().failures).toEqual([]);
  });

  test("staged in a block too, each on its own", async () => {
    await opened();
    const claude = await agent("claude");
    const { transactionId } = await claude("begin_transaction");
    await claude("set_styles", color(title, "red", { transactionId }));
    await claude("set_text", { nodeId: other, text: "Theirs", transactionId });
    await claude("commit_transaction", { transactionId, forComment: bigger });
    expect(work().requests.map(toolsOf).toSorted()).toEqual([
      ["set_styles", "commit_transaction"],
      ["set_text", "commit_transaction"],
    ]);
  });

  test("one that failed on a board with no change of the request is told there", async () => {
    await opened();
    const claude = await agent("claude");
    await claude("set_styles", color(title, "red", { forComment: bigger }));
    await claude("set_text", { nodeId: second, text: "No", forComment: bigger });
    expect(toolsOf(work().requests[0]!)).toEqual(["set_styles"]);
    expect(work().failures).toEqual([{ call: 2, agent: "claude", board: second }]);
  });
});

test("a file exported is no work and no check, and ends none; one that could not be is told on its board", async () => {
  await opened();
  const claude = await agent("claude");
  await claude("set_text", { nodeId: title, text: "Mine" });
  await claude("lint", { nodeId: first, rules: ["overflow"] });
  await until(() => saves()[0] === "saved");
  const before = work();
  await claude("export_file", { nodeIds: [first], path: "/new.png", format: "png" });
  await claude("export_file", { nodeIds: [first, second], path: "/new.pdf", format: "pdf" });
  expect(activity.calls().map(({ tool, failure }) => [tool, failure])).toEqual([
    ["export_file", null],
    ["export_file", null],
    ["lint", null],
    ["set_text", null],
  ]);
  expect(work()).toEqual(before);
  await claude("export_file", { nodeIds: [first], path: "/there.png", format: "png" });
  expect(work()).toEqual({ ...before, failures: [{ call: 5, agent: "claude", board: first }] });
});

describe("undoing one request", () => {
  test("a comment's, and the person's later work elsewhere stays; it is told undone, then done again", async () => {
    const document = await opened();
    const claude = await agent("claude");
    await claude("set_styles", color(title, "red", { forComment: bigger }));
    await claude("set_text", { nodeId: other, text: "Mine", forComment: bolder });
    await humanColor(document, first, "blue");
    await claude("undo_comment_changes", { commentId: bigger });
    expect(brief()).toEqual(["claude second comment 1/1", "claude first comment 0/1"]);
    const colorOf = async (id: string) => {
      const read = await document.host.read();
      return read.ok ? read.document.nodes[id]?.styles.color : null;
    };
    expect(await colorOf(title)).toBeUndefined();
    expect(await colorOf(first)).toBe("blue");
    // The person takes that undo back.
    await document.human.undo();
    expect(brief()).toEqual(["claude second comment 1/1", "claude first comment 1/1"]);
    // And their own Undo reaches it too.
    await document.human.undo();
    await document.human.undo();
    expect(brief()).toEqual(["claude second comment 0/1", "claude first comment 1/1"]);
    // Something else is done: what is undone is so for good.
    await humanColor(document, first, "green");
    expect(brief()).toEqual(["claude second comment 0/1", "claude first comment 1/1"]);
  });

  test("one a person changed since is refused whole, and nothing of it is told undone", async () => {
    const document = await opened();
    const claude = await agent("claude");
    await claude("set_styles", color(title, "red", { forComment: bigger }));
    await humanColor(document, title, "blue");
    const refused = await claude("undo_comment_changes", { commentId: bigger });
    expect(refused).toMatchObject({ error: { kind: "undo", reason: "conflict" } });
    expect(brief()).toEqual(["claude first comment 1/1"]);
  });
});

const read = () => work().reads.map(({ agent: by, tool }) => `${by} ${tool}`);

describe("what an agent read (#32)", () => {
  test("is each agent's last read that succeeded, the newest first", async () => {
    await opened();
    const [claude, codex] = [await agent("claude"), await agent("codex")];
    await claude("get_tree");
    await claude("get_node", { nodeIds: [title] });
    await codex("get_tree");
    expect(read()).toEqual(["codex get_tree", "claude get_node"]);
    const [last, before] = work().reads;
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
    expect(activity.work([one, two]).flatMap(({ reads }) => reads)).toEqual([]);
    await claude("get_tree", { file: "/two" });
    expect(activity.work([one, two])).toMatchObject([
      { document: two.documentId, reads: [{ agent: "claude" }] },
    ]);
  });
});

describe("another opening", () => {
  test("a document closed, or read again, takes its work with it", async () => {
    const before = await opened();
    const claude = await agent("claude");
    await claude("set_text", { nodeId: title, text: "Mine" });
    await claude("lint", { nodeId: second, rules: ["overflow"] });
    await claude("get_node", { nodeIds: ["gone"] });
    const { document, generation } = work();
    expect([document, generation]).toEqual([before.documentId, before.generation]);
    await until(() => work().requests[0]?.saved === "saved");
    const again = await opened();
    expect(again.documentId).toBe(before.documentId);
    expect(again.generation).not.toBe(before.generation);
    expect(activity.work(service.documents.list())).toEqual([]);
    await claude("set_text", { nodeId: title, text: "Mine" });
    expect(work()).toMatchObject({ generation: again.generation, checks: [], failures: [] });
  });

  test("of a copy of a design, whose IDs are the same, the work is told apart", async () => {
    const [one, two] = [await opened("/one"), await opened("/two")];
    const claude = await agent("claude");
    await claude("set_text", { nodeId: title, text: "Mine", file: "/two" });
    expect(activity.work([one])).toEqual([]);
    expect(activity.work([one, two]).map(({ document }) => document)).toEqual([two.documentId]);
  });
});

/** Waits until `done`; the test's own time limit is the only one. */
async function until(done: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one look after the other
  while (!done()) await Bun.sleep(1);
}
