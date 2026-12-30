import { expect, test } from "bun:test";
import {
  MAX_AGENT_CALLS,
  MAX_AGENT_MESSAGE_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENTS,
  readAgentsReport,
} from "@opendesign/core";
import type { OpenDocument } from "@opendesign/mcp";
import { createAgentActivity } from "../src/agent-activity.ts";

const BEGAN = Date.parse("2026-12-15T10:00:00.000Z");
/** A call that named nothing, and checked nothing. */
const NOTHING = { commentId: null, transactionId: null, ids: [], check: null, reads: false };
const at = (ms: number) => new Date(BEGAN + ms).toISOString();

function activity() {
  const clock = { now: BEGAN };
  const tabs = new Map<OpenDocument, { id: string; path: string }>();
  let changes = 0;
  const log = createAgentActivity({
    documentOf: (on) =>
      typeof on === "string" ? [...tabs.values()].find(({ path }) => path === on) : tabs.get(on),
    onChange: () => changes++,
    now: () => clock.now,
  });
  const open = (id: string, path: string): OpenDocument => {
    const document = { path } as OpenDocument;
    tabs.set(document, { id, path });
    return document;
  };
  /** A whole call by `agent`, `ms` long. */
  const call = (agent: string, tool = "get_tree", document?: OpenDocument, ms = 10) => {
    const watcher = log.observe({ tool, agent });
    if (document !== undefined) watcher.reached(document);
    clock.now += ms;
    watcher.ended({ ok: true }, NOTHING);
  };
  return { clock, tabs, log, open, call, changes: () => changes };
}

test("agents by name, the one that called last first, with the document they were last in", () => {
  const a = activity();
  const wallet = a.open("1", "/d/Wallet.opendesign");
  a.call("claude", "create_page", wallet);
  a.call("codex", "get_guide");
  a.call("claude", "list_files");
  expect(a.log.agents([])).toEqual([
    {
      name: "claude",
      lastCall: at(20),
      document: { name: "Wallet", path: "/d/Wallet.opendesign" },
      working: [],
    },
    { name: "codex", lastCall: at(10), document: null, working: [] },
  ]);
});

test("a call shows while it runs, then its duration or why it failed, newest first", () => {
  const a = activity();
  const first = a.log.observe({ tool: "lint", agent: "claude" });
  expect(a.log.calls()).toMatchObject([{ id: 1, tool: "lint", duration: null, failure: null }]);
  a.clock.now += 5;
  const second = a.log.observe({ tool: "get_tree", agent: "codex" });
  a.clock.now += 5;
  first.ended({ ok: false, reason: "unknown-node", message: "No such node." }, NOTHING);
  // A clock set back is no negative time.
  a.clock.now = BEGAN;
  second.ended({ ok: true }, NOTHING);
  expect(a.log.calls()).toEqual([
    { id: 2, tool: "get_tree", agent: "codex", time: at(5), duration: 0, failure: null },
    {
      id: 1,
      tool: "lint",
      agent: "claude",
      time: at(0),
      duration: 10,
      failure: { reason: "unknown-node", message: "No such node." },
    },
  ]);
  expect(a.changes()).toBe(4);
});

test("working marks come from the open tabs, by the agent's name", () => {
  const a = activity();
  a.call("claude");
  a.call("codex");
  const marks = [
    { path: "/d/A.opendesign", agents: ["claude"] },
    { path: "/d/B.opendesign", agents: ["claude", "someone else"] },
  ];
  expect(
    a.log.agents(marks).map(({ name, working }) => [name, working.map((w) => w.name)]),
  ).toEqual([
    ["codex", []],
    ["claude", ["A", "B"]],
  ]);
});

test("a document renamed while open is at its new path; one closed keeps its last", () => {
  const a = activity();
  const wallet = a.open("1", "/d/Wallet.opendesign");
  a.call("claude", "get_tree", wallet);
  a.log.moved("2", "/d/Other.opendesign");
  a.log.moved("1", "/d/Purse.opendesign");
  a.tabs.delete(wallet);
  expect(a.log.agents([])[0]?.document).toEqual({ name: "Purse", path: "/d/Purse.opendesign" });
});

test("a call that reaches its document late does not undo what its agent did since", () => {
  const a = activity();
  const slow = a.log.observe({ tool: "get_tree", agent: "claude" });
  a.clock.now += 5;
  a.call("claude", "get_guide");
  slow.reached(a.open("1", "/d/A.opendesign"));
  expect(a.log.agents([])).toMatchObject([{ lastCall: at(5), document: { name: "A" } }]);
});

test("it stays small, whatever clients send, and what it gives is always a valid report", () => {
  const a = activity();
  const long = "x".repeat(100_000);
  for (let i = 0; i <= MAX_AGENTS; i++) a.call(`agent ${i}`);
  const watcher = a.log.observe({ tool: long, agent: long });
  watcher.ended({ ok: false, reason: long, message: long }, NOTHING);
  const marks = [{ path: "/d/A.opendesign", agents: [long] }];
  const agents = a.log.agents(marks);
  const calls = a.log.calls();
  expect(agents).toHaveLength(MAX_AGENTS);
  expect(agents[0]?.name).toHaveLength(MAX_AGENT_NAME_LENGTH);
  // Its marks are still found under the name cut.
  expect(agents[0]?.working).toHaveLength(1);
  expect(agents.some(({ name }) => name === "agent 0")).toBe(false);
  expect(calls).toHaveLength(MAX_AGENT_CALLS);
  expect(calls[0]?.failure?.message).toHaveLength(MAX_AGENT_MESSAGE_LENGTH);
  const server = { state: "on", url: "http://127.0.0.1:1/mcp", remote: false } as const;
  const report = {
    server,
    bridge: "/mcp.mjs",
    client: "codex" as const,
    agents,
    calls,
    work: a.log.work([]),
    setup: null,
  };
  expect(readAgentsReport(structuredClone(report))).toEqual(report);
});
