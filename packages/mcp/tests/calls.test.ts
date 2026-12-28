import { afterEach, expect, test } from "bun:test";
import {
  type AppService,
  type CallOutcome,
  createTransactions,
  FALLBACK_AGENT_ID,
  type OpenDocuments,
  singleDocument,
  startMcpServer,
} from "../src/index.ts";
import { connectClient, fakeApp, memoryFixture, openDocuments } from "./helpers.ts";

type Seen = {
  tool: string;
  agent: string;
  reached: (string | null)[];
  outcome: CallOutcome | null;
};

const file = (path: string) => ({ path, document: path, lastSave: null });
/** The message of a call that failed. */
const messageOf = (call: Seen | undefined) =>
  call?.outcome?.ok === false ? call.outcome.message : undefined;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

/** A server on `documents` that notes what it tells of each call, and clients of it. */
async function observed(documents: OpenDocuments, app?: AppService) {
  const seen: Seen[] = [];
  const started = await startMcpServer({
    services: { documents, transactions: createTransactions(), app },
    port: 0,
    onCall({ tool, agent }) {
      const call: Seen = { tool, agent, reached: [], outcome: null };
      seen.push(call);
      return {
        reached: (on) => call.reached.push(typeof on === "string" ? on : on.path),
        ended(outcome) {
          expect(call.outcome).toBeNull();
          call.outcome = outcome;
        },
      };
    },
  });
  if (!started.ok) throw new Error(started.message);
  cleanup.push(() => started.close());
  const client = async (name: string, era?: "modern" | "legacy") => {
    const connected = await connectClient(started.url, name, era);
    cleanup.unshift(() => connected.close());
    return (tool: string, args: Record<string, unknown> = {}) =>
      connected.callTool({ name: tool, arguments: args });
  };
  return { seen, client };
}

test("each call is told with the caller's name, its document, and how it ended", async () => {
  const { host } = memoryFixture();
  const { seen, client } = await observed(singleDocument(host));
  const [claude, codex] = await Promise.all([client("claude"), client("codex")]);
  expect(seen).toEqual([]);
  await claude("create_page", { name: "Home" });
  await codex("get_node", { nodeIds: ["nope"] });
  expect(seen.map(({ tool, agent, reached }) => [tool, agent, reached.length])).toEqual([
    ["create_page", "claude", 1],
    ["get_node", "codex", 1],
  ]);
  expect(seen[0]?.outcome).toEqual({ ok: true });
  expect(seen[1]?.outcome).toMatchObject({ ok: false, reason: "unknown-node" });
  expect(messageOf(seen[1])).toContain("nope");
});

test("a call refused before any tool runs is told too: bad arguments, no such tool", async () => {
  const { host } = memoryFixture();
  const { seen, client } = await observed(singleDocument(host));
  const call = await client("claude");
  await call("get_node", { nodeIds: 3 });
  await expect(call("draw_a_horse")).rejects.toThrow();
  expect(seen).toHaveLength(2);
  expect(seen[0]).toMatchObject({ tool: "get_node", agent: "claude", reached: [] });
  expect(seen[0]?.outcome).toMatchObject({ ok: false, reason: null });
  expect(messageOf(seen[0])).toContain("Input validation error");
  expect(seen[1]).toMatchObject({ tool: "draw_a_horse", reached: [] });
  expect(messageOf(seen[1])).toContain("not found");
});

test("a client that declares no name per request is the fallback, as for its writes", async () => {
  const { host } = memoryFixture();
  const { seen, client } = await observed(singleDocument(host));
  await (
    await client("old", "legacy")
  )("get_tree");
  expect(seen.map(({ agent }) => agent)).toEqual([FALLBACK_AGENT_ID]);
});

test("with several documents, the call's own is told; one routed nowhere tells none", async () => {
  const [a, b] = [memoryFixture(), memoryFixture()];
  const { documents } = openDocuments([
    { host: a.host, file: file("/work/a.opendesign") },
    { host: b.host, file: file("/work/b.opendesign") },
  ]);
  const { seen, client } = await observed(documents);
  const call = await client("claude");
  await call("get_tree", { file: "/work/b.opendesign" });
  await call("get_tree");
  const begun = await call("begin_transaction", { file: "/work/a.opendesign" });
  const { transactionId } = begun.structuredContent as { transactionId: string };
  await call("create_page", { name: "Staged", transactionId });
  // Refused while the transaction is open, but about that document all the same.
  await call("create_page", { name: "Live", file: "/work/a.opendesign" });
  expect(seen.map(({ reached }) => reached)).toEqual([
    ["/work/b.opendesign"],
    [],
    ["/work/a.opendesign"],
    ["/work/a.opendesign"],
    ["/work/a.opendesign"],
  ]);
  expect(seen[1]?.outcome).toMatchObject({ ok: false, reason: "file-required" });
  expect(seen[4]?.outcome).toMatchObject({ ok: false, reason: "transaction-open" });
});

test("a file opened or created is the call's document, once it is open", async () => {
  const path = "/work/a.opendesign";
  const { documents } = openDocuments([{ host: memoryFixture().host, file: file(path) }]);
  const { app } = fakeApp((_call, asked) =>
    asked.includes("gone")
      ? { ok: false, reason: "read-failed", message: "no such file" }
      : { ok: true, path },
  );
  const { seen, client } = await observed(documents, app);
  const call = await client("claude");
  await call("open_file", { path });
  await call("create_file", { path });
  await call("create_file", { name: "a" });
  await call("open_file", { path: "/work/gone.opendesign" });
  expect(seen.map(({ reached }) => reached)).toEqual([[path], [path], [path], []]);
});

test("telling of a file opened or created reads no open document's path", async () => {
  // In the app, reading a path tells agents of it: a call that names it then reaches the document
  // even once renamed, one the human opened and no agent was told of included.
  const { documents, all } = openDocuments([
    { host: memoryFixture().host, file: file("/work/human.opendesign") },
    { host: memoryFixture().host, file: file("/work/a.opendesign") },
  ]);
  let read = 0;
  for (const document of all) {
    const { path } = document;
    Object.defineProperty(document, "path", { get: () => (read++, path) });
  }
  const { seen, client } = await observed(documents, fakeApp().app);
  const call = await client("claude");
  await call("open_file", { path: "/work/a.opendesign" });
  await call("create_file", { path: "/work/a.opendesign" });
  expect(seen.map(({ outcome }) => outcome)).toEqual([{ ok: true }, { ok: true }]);
  expect(read).toBe(0);
});

test("a call that ends or reads a transaction reaches the document it was begun on", async () => {
  const path = "/work/a.opendesign";
  const { documents } = openDocuments([
    { host: memoryFixture().host, file: file(path) },
    { host: memoryFixture().host, file: file("/work/b.opendesign") },
  ]);
  const { seen, client } = await observed(documents);
  const call = await client("claude");
  const begin = async () => {
    const begun = await call("begin_transaction", { file: path });
    return (begun.structuredContent as { transactionId: string }).transactionId;
  };
  /** The documents the call is told to reach. */
  const reachedBy = async (tool: string, args: Record<string, unknown> = {}) => {
    await call(tool, args);
    return seen.at(-1)?.reached;
  };
  const committed = await begin();
  await call("create_page", { name: "Staged", transactionId: committed });
  expect(await reachedBy("get_transaction_diff", { transactionId: committed })).toEqual([path]);
  expect(await reachedBy("commit_transaction", { transactionId: committed })).toEqual([path]);
  // Asked again, its reply lost: the transaction is gone, and its path may be another file's now.
  expect(await reachedBy("commit_transaction", { transactionId: committed })).toEqual([]);
  expect(seen.at(-1)?.outcome).toEqual({ ok: true });

  // Refused, about that document all the same.
  const stale = await begin();
  await call("create_page", { name: "Staged", transactionId: stale });
  await (
    await client("codex")
  )("create_page", { name: "Live", file: path });
  expect(await reachedBy("commit_transaction", { transactionId: stale })).toEqual([path]);
  expect(seen.at(-1)?.outcome).toMatchObject({ ok: false, reason: "changed-since-begin" });
  expect(await reachedBy("rollback_transaction", { transactionId: stale })).toEqual([path]);

  await begin();
  expect(await reachedBy("rollback_transaction")).toEqual([path]);
  expect(seen.at(-1)?.outcome).toEqual({ ok: true });
  expect(await reachedBy("rollback_transaction")).toEqual([]);
});

test("a call is told when it begins, not only once answered", async () => {
  const { host } = memoryFixture();
  const { seen, client } = await observed(singleDocument(host));
  const call = await client("claude");
  const waiting = call("wait_for_changes", { timeoutMs: 1500 });
  while (seen[0]?.reached.length !== 1) {
    // oxlint-disable-next-line no-await-in-loop -- waits for the server to get the call.
    await Bun.sleep(5);
  }
  expect(seen[0]?.outcome).toBeNull();
  await waiting;
  expect(seen[0]?.outcome).toEqual({ ok: true });
});
