import type { AgentCall, AgentDocument, McpReport } from "@opendesign/core";

export const MCP_URL = "http://127.0.0.1:50123/mcp";

/** This machine's MCP server, on and called by nobody. */
export const MCP: McpReport = {
  origin: null,
  server: { state: "on", url: MCP_URL, remote: false },
  bridge: "/opt/agentdesign/mcp.mjs",
  client: "claude-code",
  logs: [{ project: null, agents: [], calls: [] }],
  setup: null,
};

export const callOf = (partial: Partial<AgentCall> = {}): AgentCall => ({
  id: 1,
  tool: "get_tree",
  agent: "claude-code",
  time: new Date(0).toISOString(),
  duration: 12,
  failure: null,
  ...partial,
});

/** The same with an agent at work in `document`. */
export const busyIn = (document: AgentDocument): McpReport => ({
  ...MCP,
  logs: [
    {
      project: null,
      agents: [
        { name: "claude", lastCall: new Date(0).toISOString(), document, working: [document] },
      ],
      calls: [callOf({ agent: "claude", duration: null })],
    },
  ],
});
