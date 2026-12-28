import { createDocument, createSession, MERGE_WINDOW_MS } from "@opendesign/core";
import { afterEach, expect, test } from "bun:test";
import {
  createMemoryHost,
  type DocumentHost,
  FALLBACK_AGENT_ID,
  type RunningMcpServer,
  singleDocument,
  startMcpServer,
} from "../src/index.ts";
import type { Client } from "@modelcontextprotocol/client";
import {
  connectClient,
  manualClock,
  memoryFixture,
  output,
  recordingHost,
  type ToolResult,
} from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function serve(host: DocumentHost): Promise<RunningMcpServer> {
  const started = await startMcpServer({ services: { documents: singleDocument(host) }, port: 0 });
  if (!started.ok) throw new Error(started.message);
  cleanup.push(() => started.close());
  return started;
}

async function client(url: string, name: string, era?: "modern" | "legacy"): Promise<Client> {
  const connected = await connectClient(url, name, era);
  cleanup.push(() => connected.close());
  return connected;
}

const call = async (c: Client, name: string, args: Record<string, unknown>) =>
  (await c.callTool({ name, arguments: args })) as ToolResult;

test("every write is passed the agent author of the client that sent it", async () => {
  const { host: inner } = memoryFixture();
  const { host, authors } = recordingHost(inner);
  const { url } = await serve(host);
  const alice = await client(url, "alice");
  const bob = await client(url, "bob");

  const { pageId } = output<{ pageId: string }>(await call(alice, "create_page", { name: "P" }));
  const { nodeId } = output<{ nodeId: string }>(
    await call(bob, "create_artboard", { pageId, name: "B", width: 10, height: 10 }),
  );
  output(await call(alice, "insert_html", { parent: nodeId, html: "<p>Hi</p>" }));
  output(await call(bob, "set_token", { name: "--c", type: "color", value: "red" }));
  output(await call(alice, "get_tree", {}));

  expect(authors).toEqual([
    { name: "createPage", author: { kind: "agent", id: "alice" } },
    { name: "createArtboard", author: { kind: "agent", id: "bob" } },
    { name: "insertHtml", author: { kind: "agent", id: "alice" } },
    { name: "setToken", author: { kind: "agent", id: "bob" } },
  ]);
});

test("a client that declares no name for the request writes as the fallback agent", async () => {
  const { host: inner } = memoryFixture();
  const { host, authors } = recordingHost(inner);
  const { url } = await serve(host);
  // A 2025-era client is served statelessly: its tool calls carry no client name.
  const legacy = await client(url, "legacy-agent", "legacy");
  output(await call(legacy, "create_page", { name: "P" }));
  expect(authors).toEqual([
    { name: "createPage", author: { kind: "agent", id: FALLBACK_AGENT_ID } },
  ]);
});

test("writes by two differently named clients are undone separately", async () => {
  const session = createSession({ document: createDocument(), sessionSuffix: "a" });
  const clock = manualClock();
  const { url } = await serve(createMemoryHost(session, clock.now));
  const alice = await client(url, "alice");
  const bob = await client(url, "bob");

  // All within the merge window: the same author's writes share an entry, the two authors do not.
  const { pageId } = output<{ pageId: string }>(await call(alice, "create_page", { name: "A" }));
  clock.advance(MERGE_WINDOW_MS / 4);
  output(await call(alice, "create_artboard", { pageId, name: "A1", width: 1, height: 1 }));
  clock.advance(MERGE_WINDOW_MS / 4);
  const bobs = output<{ pageId: string }>(await call(bob, "create_page", { name: "B" })).pageId;
  clock.advance(MERGE_WINDOW_MS / 4);
  output(await call(alice, "create_page", { name: "A2" }));

  const pageNames = () => Object.values(session.document.pages).map((page) => page.name);
  expect(pageNames().toSorted()).toEqual(["A", "A2", "B"]);

  // Alice's last write is its own entry: Bob's page sits between it and her first two.
  expect(session.undo().ok).toBe(true);
  expect(pageNames().toSorted()).toEqual(["A", "B"]);
  expect(session.undo().ok).toBe(true);
  expect(pageNames()).toEqual(["A"]);
  expect(session.document.pages[bobs]).toBeUndefined();
  // Alice's first two writes, close together, are undone together.
  expect(Object.keys(session.document.nodes)).toHaveLength(1);
  expect(session.undo().ok).toBe(true);
  expect(pageNames()).toEqual([]);
  expect(Object.keys(session.document.nodes)).toHaveLength(0);
  expect(session.canUndo).toBe(false);
});

test("over HTTP, undo_my_changes takes back one client's writes and keeps the other's", async () => {
  const session = createSession({ document: createDocument(), sessionSuffix: "a" });
  const clock = manualClock();
  const { url } = await serve(createMemoryHost(session, clock.now));
  const alice = await client(url, "alice");
  const bob = await client(url, "bob");

  const { pageId } = output<{ pageId: string }>(await call(bob, "create_page", { name: "B" }));
  clock.advance(1000);
  const { nodeId } = output<{ nodeId: string }>(
    await call(alice, "create_artboard", { pageId, name: "A1", width: 1, height: 1 }),
  );
  clock.advance(1000);
  output(await call(bob, "set_token", { name: "--c", type: "color", value: "red" }));
  clock.advance(1000);
  output(await call(alice, "create_page", { name: "A" }));
  clock.advance(1000);

  const undone = output<{ entries: number; changes: unknown[] }>(
    await call(alice, "undo_my_changes", {}),
  );
  expect(undone.entries).toBe(2);
  expect(Object.values(session.document.pages).map((page) => page.name)).toEqual(["B"]);
  expect(session.document.nodes[nodeId]).toBeUndefined();
  expect(Object.keys(session.document.tokens.items)).toEqual(["--c"]);
  // Bob has his own entries, untouched by Alice's undo.
  expect(output(await call(bob, "undo_my_changes", {}))).toMatchObject({ entries: 2 });
  expect(session.document.pages).toEqual({});
});

test("two clients with the same name are one author: one's undo takes back the other's writes", async () => {
  // The author is the declared name (#64): nothing in MCP tells two such clients apart.
  const session = createSession({ document: createDocument(), sessionSuffix: "a" });
  const clock = manualClock();
  const { url } = await serve(createMemoryHost(session, clock.now));
  const first = await client(url, "claude");
  const second = await client(url, "claude");
  output(await call(first, "create_page", { name: "One" }));
  clock.advance(1000);
  output(await call(second, "create_page", { name: "Two" }));
  clock.advance(1000);
  expect(output(await call(first, "undo_my_changes", {}))).toMatchObject({ entries: 2 });
  expect(session.document.pages).toEqual({});
});
