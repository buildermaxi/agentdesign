import { describe, expect, test } from "bun:test";
import {
  type AgentSetup,
  firstRequest,
  isNameOf,
  MAX_SETUP_CANDIDATES,
  AGENT_CLIENTS,
  type AgentCall,
  connectSnippet,
  MAX_AGENT_CALLS,
  MAX_AGENT_MESSAGE_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  type McpReport,
  parseMainMessage,
  parseRendererMessage,
  readMcpReport,
  SNIPPET_FORMS,
} from "../src/index.ts";

const AT = { url: "http://127.0.0.1:50123/mcp", bridge: "/opt/agentdesign/mcp.mjs", remote: false };
const ON = { state: "on", url: AT.url, remote: false } as const;
const OFF = { state: "off", reason: "port-taken", message: "Port 7431 is taken." } as const;
const CALL: AgentCall = {
  id: 1,
  tool: "get_tree",
  agent: "claude-code",
  time: "2026-12-15T10:00:00.000Z",
  duration: 12.5,
  failure: null,
};
const WALLET = { name: "Wallet", path: "/d/Wallet.opendesign" };
const AGENT = {
  name: "claude-code",
  lastCall: "2026-12-15T10:00:00.000Z",
  document: WALLET,
  working: [WALLET],
};
const LOG = { project: null, agents: [AGENT], calls: [CALL] };
const REPORT: McpReport = {
  origin: null,
  server: ON,
  bridge: AT.bridge,
  client: "cursor",
  logs: [LOG],
  setup: null,
};

const READ = { call: 3, agent: "codex", tool: "get_tree", time: CALL.time };
const SETUP: AgentSetup = {
  client: "codex",
  project: "This computer",
  design: { name: "Card", path: "/d/Card.opendesign" },
  tells: true,
  read: null,
  candidates: [],
  missed: { kind: "elsewhere", agent: "codex", name: null },
};

describe("a client being connected", () => {
  test("its first request names the design, and asks to change nothing", () => {
    const text = firstRequest(SETUP.design!);
    expect(text).toContain('"Card"');
    expect(text).toContain("/d/Card.opendesign");
    expect(text).toContain("Change nothing");
  });

  test("a client is known by how it names itself, and `other` by nothing", () => {
    expect(isNameOf("claude-code", "claude-code")).toBe(true);
    expect(isNameOf("codex", "codex-mcp-client")).toBe(true);
    expect(isNameOf("codex", "claude-code")).toBe(false);
    expect(isNameOf("claude-code", "claude-codex")).toBe(false);
    expect(isNameOf("other", "claude-code")).toBe(false);
  });

  test.each([
    { client: "emacs" },
    { project: 1 },
    { design: { name: "Card" } },
    { read: { ...READ, call: -1 } },
    { candidates: Array.from({ length: MAX_SETUP_CANDIDATES + 1 }, () => READ) },
    { missed: { kind: "called", agent: "a", name: "b" } },
    { missed: { kind: "failed", agent: "a" } },
    { more: true },
  ])("a report with a setup of %j is refused", (partial) => {
    expect(readMcpReport({ ...REPORT, setup: SETUP })).toEqual({ ...REPORT, setup: SETUP });
    expect(readMcpReport({ ...REPORT, setup: { ...SETUP, ...partial } })).toBeUndefined();
  });
});

describe("connectSnippet", () => {
  test("Claude Code and Codex get a command, Cursor its configuration, any other the bare form", () => {
    const of = (client: (typeof AGENT_CLIENTS)[number]) =>
      SNIPPET_FORMS.map((form) => connectSnippet(client, form, AT));
    expect(of("claude-code")).toEqual([
      "claude mcp add --transport http agentdesign http://127.0.0.1:50123/mcp",
      "claude mcp add agentdesign -- node /opt/agentdesign/mcp.mjs --url http://127.0.0.1:50123/mcp",
    ]);
    expect(of("codex")).toEqual([
      "codex mcp add agentdesign --url http://127.0.0.1:50123/mcp",
      "codex mcp add agentdesign -- node /opt/agentdesign/mcp.mjs --url http://127.0.0.1:50123/mcp",
    ]);
    expect(of("cursor").map((text) => JSON.parse(text))).toEqual([
      { mcpServers: { agentdesign: { url: AT.url } } },
      {
        mcpServers: {
          agentdesign: { command: "node", args: [AT.bridge, "--url", AT.url] },
        },
      },
    ]);
    expect(of("other")).toEqual([
      AT.url,
      "node /opt/agentdesign/mcp.mjs --url http://127.0.0.1:50123/mcp",
    ]);
  });

  test.each([
    ["/Applications/Open Design.app/mcp.mjs", "'/Applications/Open Design.app/mcp.mjs'"],
    ["/home/o'neil/$x/mcp.mjs", String.raw`'/home/o'\''neil/$x/mcp.mjs'`],
    ["/home/a;b/mcp.mjs", "'/home/a;b/mcp.mjs'"],
    [String.raw`C:\apps\mcp.mjs`, String.raw`C:\apps\mcp.mjs`],
    [String.raw`C:\Program Files\mcp.mjs`, String.raw`"C:\Program Files\mcp.mjs"`],
    [String.raw`\\share\my files\mcp.mjs`, String.raw`"\\share\my files\mcp.mjs"`],
  ])("the bridge at %s is one argument of the command", (bridge, word) => {
    expect(connectSnippet("other", "stdio", { ...AT, bridge })).toBe(
      `node ${word} --url ${AT.url}`,
    );
    const cursor = JSON.parse(connectSnippet("cursor", "stdio", { ...AT, bridge }));
    expect(cursor.mcpServers.agentdesign.args[0]).toBe(bridge);
  });

  test("every snippet names the address given, so it follows the server", () => {
    for (const client of AGENT_CLIENTS) {
      for (const form of SNIPPET_FORMS) {
        expect(connectSnippet(client, form, AT)).toContain(AT.url);
      }
    }
  });
});

describe("connectSnippet for a server elsewhere", () => {
  const FAR = { ...AT, url: "https://design.example.com/mcp", remote: true };

  test("says where the agent's token goes, and holds none", () => {
    expect(connectSnippet("claude-code", "http", FAR)).toBe(
      `claude mcp add --transport http agentdesign ${FAR.url} --header 'Authorization: Bearer \${AGENTDESIGN_TOKEN}'`,
    );
    expect(connectSnippet("codex", "http", FAR)).toBe(
      `codex mcp add agentdesign --url ${FAR.url} --bearer-token-env-var AGENTDESIGN_TOKEN`,
    );
    expect(JSON.parse(connectSnippet("cursor", "http", FAR))).toEqual({
      mcpServers: {
        agentdesign: {
          url: FAR.url,
          headers: { Authorization: "Bearer ${env:AGENTDESIGN_TOKEN}" },
        },
      },
    });
    for (const client of AGENT_CLIENTS) {
      expect(connectSnippet(client, "stdio", FAR)).toContain("HEADERS_FILE");
    }
  });
});

describe("the messages of the MCP server", () => {
  const FAR = "https://design.example.com";
  test.each([
    { type: "mcp", report: REPORT },
    {
      type: "mcp",
      report: {
        ...REPORT,
        origin: FAR,
        server: OFF,
        logs: [
          {
            project: "Shop",
            agents: [{ ...AGENT, name: "", document: null, working: [] }],
            calls: [
              { ...CALL, id: 3, duration: null },
              { ...CALL, id: 2, failure: { reason: null, message: "Tool x not found" } },
              { ...CALL, failure: { reason: "file-required", message: "Which file?" } },
            ],
          },
          { ...LOG, project: "Bank" },
        ],
        setup: SETUP,
      },
    },
    { type: "mcp", report: { ...REPORT, logs: [], setup: { ...SETUP, design: null } } },
    {
      type: "mcp",
      report: {
        ...REPORT,
        setup: { ...SETUP, read: READ, candidates: [READ], missed: { kind: "called", agent: "a" } },
      },
    },
    { type: "connect-agent" },
    { type: "snippet-copied", client: "cursor", form: "stdio", ok: true },
  ])("accepts %j", (message) => {
    expect<unknown>(parseMainMessage(message)).toEqual({ ok: true, value: message });
  });

  test.each([
    { type: "mcp", report: null },
    { type: "mcp", report: {} },
    { type: "mcp", report: REPORT, focus: true },
    { type: "connect-agent", report: REPORT },
    { type: "snippet-copied", client: "emacs", form: "http", ok: true },
    { type: "snippet-copied", client: "codex", form: "http", ok: "yes" },
  ])("rejects %j", (message) => {
    expect(parseMainMessage(message).ok).toBe(false);
  });

  test("a page watches the server of what it shows, one by its origin, or none", () => {
    for (const of of ["here", { origin: null }, { origin: FAR }, null]) {
      const message = { type: "mcp-watch", of };
      expect<unknown>(parseRendererMessage(message)).toEqual({ ok: true, value: message });
    }
    for (const of of ["there", {}, { origin: `${FAR}/mcp` }, { origin: FAR, project: "x" }]) {
      expect(parseRendererMessage({ type: "mcp-watch", of }).ok).toBe(false);
    }
    expect(parseRendererMessage({ type: "choose-design" }).ok).toBe(true);
    expect(parseRendererMessage({ type: "choose-design", path: "/a" }).ok).toBe(false);
  });

  test("the address of an MCP server is copied by whose it is, never as a text", () => {
    for (const mcp of [null, FAR]) {
      const message = { type: "place-copy", what: { mcp } };
      expect<unknown>(parseRendererMessage(message)).toEqual({ ok: true, value: message });
    }
    for (const what of [{ mcp: "rm -rf /" }, { mcp: null, origin: FAR }]) {
      expect(parseRendererMessage({ type: "place-copy", what }).ok).toBe(false);
    }
  });

  test("copy-snippet names a client and a form, never a text", () => {
    const message = { type: "copy-snippet", client: "codex", form: "http" };
    expect<unknown>(parseRendererMessage(message)).toEqual({ ok: true, value: message });
    for (const bad of [{ client: "emacs" }, { form: "tcp" }, { text: "rm -rf /" }]) {
      expect(parseRendererMessage({ ...message, ...bad }).ok).toBe(false);
    }
  });

  test("agents-client names a client", () => {
    const message = { type: "agents-client", client: "codex" };
    expect<unknown>(parseRendererMessage(message)).toEqual({ ok: true, value: message });
    for (const bad of [{ client: "emacs" }, { client: 1 }, { form: "http" }]) {
      expect(parseRendererMessage({ ...message, ...bad }).ok).toBe(false);
    }
  });

  test.each([
    { bridge: "" },
    { client: "emacs" },
    { origin: "design.example.com" },
    { server: null },
    { server: { state: "on" } },
    { server: { ...ON, extra: 1 } },
    { server: { ...ON, remote: "no" } },
    { server: { state: "off", url: AT.url } },
    { server: { ...OFF, reason: "bored" } },
    { server: { ...OFF, message: 1 } },
    { logs: null },
    { logs: [{ ...LOG, project: 1 }] },
    { logs: [{ ...LOG, work: [] }] },
  ])("a report with %j is none", (partial) => {
    expect(readMcpReport(REPORT)).toEqual(REPORT);
    expect(readMcpReport({ ...REPORT, ...partial })).toBeUndefined();
  });

  test.each([
    { agents: [{ ...AGENT, lastCall: "yesterday" }] },
    { agents: [{ ...AGENT, document: { name: "x", path: "" } }] },
    { agents: [{ ...AGENT, working: [null] }] },
    { agents: [{ ...AGENT, name: "x".repeat(MAX_AGENT_NAME_LENGTH + 1) }] },
    { calls: [{ ...CALL, id: 0 }] },
    { calls: [{ ...CALL, duration: -1 }] },
    { calls: [{ ...CALL, tool: 1 }] },
    { calls: [{ ...CALL, failure: { reason: 1, message: "" } }] },
    // A call that runs has not failed yet.
    { calls: [{ ...CALL, duration: null, failure: { reason: null, message: "" } }] },
    {
      calls: [
        { ...CALL, failure: { reason: null, message: "x".repeat(MAX_AGENT_MESSAGE_LENGTH + 1) } },
      ],
    },
    { calls: Array.from({ length: MAX_AGENT_CALLS + 1 }, () => CALL) },
  ])("a log with %j makes no report", (partial) => {
    expect(readMcpReport({ ...REPORT, logs: [{ ...LOG, ...partial }] })).toBeUndefined();
  });
});
