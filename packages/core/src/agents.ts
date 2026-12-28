import { isLibraryPath } from "./library.ts";
import { MAX_TABS } from "./tabs.ts";

/**
 * The Agents panel (#172): whether the MCP server runs, the clients that
 * called a tool since the app started, their last calls, and what to copy to connect one. The main
 * process keeps it in memory and sends it to the page in front while the panel is open.
 */

/** The app's MCP server: at `url`, or off, `message` saying why and what to do. */
export type AgentServerStatus =
  | { state: "on"; url: string }
  | { state: "off"; reason: AgentServerOffReason; message: string };

/** `port-taken`: another program holds the port, and no other is tried. */
export type AgentServerOffReason = "port-taken" | "failed";

/** An open document, or one that was: its name without `.opendesign`, and its path. */
export type AgentDocument = { name: string; path: string };

/** A client, by its self-reported name: clients of the same name are one. */
export type AgentEntry = {
  name: string;
  /** When it last called a tool (ISO 8601). */
  lastCall: string;
  /** The last document one of its calls reached, at its path now; `null` when none did. */
  document: AgentDocument | null;
  /** The open documents in which it has working marks. */
  working: AgentDocument[];
};

/** A tool call. */
export type AgentCall = {
  /** Rises with each call. */
  id: number;
  tool: string;
  agent: string;
  /** When it began (ISO 8601). */
  time: string;
  /** How long it took, in milliseconds; `null` while it runs. */
  duration: number | null;
  /** Why it failed; `null` when it did not, or still runs. */
  failure: AgentCallFailure | null;
};

/** `reason` is the tool's own error reason; `null` for a call refused before it ran. */
export type AgentCallFailure = { reason: string | null; message: string };

/** What a host tells of the agents that called it. */
export type AgentsActivity = {
  /** The one that called last first. */
  agents: AgentEntry[];
  /** The last `MAX_AGENT_CALLS`, newest first. */
  calls: AgentCall[];
};

export type AgentsReport = AgentsActivity & {
  server: AgentServerStatus;
  /** The absolute path of the stdio bridge's script, which Node runs. */
  bridge: string;
  /** The client whose snippets show: the window's, so it stays when the panel follows a tab. */
  client: AgentClient;
};

/** What the top bar's "Agents" item shows. */
export type AgentsStatus = {
  server: AgentServerStatus;
  /** The panel is open. */
  open: boolean;
};

/** The most calls the app keeps. */
export const MAX_AGENT_CALLS = 100;
/** The most clients the app keeps: past it, those that called longest ago are forgotten. */
export const MAX_AGENTS = 100;
/** The longest name of a client or a tool the panel gets: both are the client's own words. */
export const MAX_AGENT_NAME_LENGTH = 200;
/** The longest failure message the panel gets. */
export const MAX_AGENT_MESSAGE_LENGTH = 2000;

/** The MCP clients the panel has instructions for; `other` is any of them. */
export const AGENT_CLIENTS = ["claude-code", "codex", "cursor", "other"] as const;
export type AgentClient = (typeof AGENT_CLIENTS)[number];
/** How a client reaches the app: its HTTP server, or the stdio bridge the client launches. */
export const SNIPPET_FORMS = ["http", "stdio"] as const;
export type SnippetForm = (typeof SNIPPET_FORMS)[number];

export function isAgentClient(value: unknown): value is AgentClient {
  return (AGENT_CLIENTS as readonly unknown[]).includes(value);
}

export function isSnippetForm(value: unknown): value is SnippetForm {
  return (SNIPPET_FORMS as readonly unknown[]).includes(value);
}

/** The name the clients know the server by. */
const SERVER_NAME = "agentdesign";

/** Stands for the agent's token, which its server's owner gives: the app knows only the person's. */
export const AGENT_TOKEN = "AGENT_TOKEN";
/** The variable Codex reads the token from. */
const TOKEN_VARIABLE = "AGENTDESIGN_TOKEN";
/** Stands for the file the bridge reads the token from (`packages/mcp/src/stdio-main.ts`). */
const HEADERS_FILE = "HEADERS_FILE";

/** Whether the MCP server at `url` is a project of a server elsewhere: it asks for a token. */
export const isRemoteServer = (url: string): boolean => /\/projects\/[0-9a-f]+\/mcp$/.test(url);

/**
 * What a person copies to connect `client` to the app's MCP server, whose address is `url`, through
 * `form`: a command to run, a configuration to add, or, for `other`, the bare address or command.
 * `bridge` is the absolute path of the bridge's script.
 */
export function connectSnippet(
  client: AgentClient,
  form: SnippetForm,
  at: { url: string; bridge: string },
): string {
  const { url, bridge } = at;
  const remote = isRemoteServer(url);
  const launch = ["node", bridge, "--url", url, ...(remote ? ["--headers", HEADERS_FILE] : [])];
  const command = launch.map(shellWord).join(" ");
  switch (client) {
    case "claude-code":
      return form === "http"
        ? `claude mcp add --transport http ${SERVER_NAME} ${shellWord(url)}${remote ? ` --header "Authorization: Bearer ${AGENT_TOKEN}"` : ""}`
        : `claude mcp add ${SERVER_NAME} -- ${command}`;
    case "codex":
      return form === "http"
        ? `codex mcp add ${SERVER_NAME} --url ${shellWord(url)}${remote ? ` --bearer-token-env-var ${TOKEN_VARIABLE}` : ""}`
        : `codex mcp add ${SERVER_NAME} -- ${command}`;
    case "cursor": {
      const [program, ...args] = launch;
      const server =
        form === "stdio"
          ? { command: program, args }
          : { url, ...(remote ? { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } } : {}) };
      return JSON.stringify({ mcpServers: { [SERVER_NAME]: server } }, null, 2);
    }
    case "other":
      return form === "http" ? url : command;
  }
}

/** `word` as one argument of a command line: as is when no shell reads anything in it. */
function shellWord(word: string): string {
  // A Windows path: its shells take double quotes, and no path there holds one.
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(word)) {
    return /^[\w:\\/.-]+$/.test(word) ? word : `"${word}"`;
  }
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

/** Validates what the top bar shows; `undefined` when it is not one. */
export function readAgentsStatus(value: unknown): AgentsStatus | undefined {
  if (!hasExactly(value, ["server", "open"]) || typeof value.open !== "boolean") return undefined;
  const server = readServer(value.server);
  return server === undefined ? undefined : { server, open: value.open };
}

/** Validates what a host tells of its agents; `undefined` when it is not that. */
export function readAgentsActivity(value: unknown): AgentsActivity | undefined {
  if (!hasExactly(value, ["agents", "calls"])) return undefined;
  const agents = readItems(value.agents, MAX_AGENTS, readAgent);
  const calls = readItems(value.calls, MAX_AGENT_CALLS, readCall);
  return agents === undefined || calls === undefined ? undefined : { agents, calls };
}

/** Validates a report from the main process; `undefined` when it is not one. */
export function readAgentsReport(value: unknown): AgentsReport | undefined {
  if (!hasExactly(value, ["server", "bridge", "client", "agents", "calls"])) return undefined;
  const server = readServer(value.server);
  const activity = readAgentsActivity({ agents: value.agents, calls: value.calls });
  if (server === undefined || activity === undefined) return undefined;
  if (!isLibraryPath(value.bridge) || !isAgentClient(value.client)) return undefined;
  return { server, bridge: value.bridge, client: value.client, ...activity };
}

function readServer(value: unknown): AgentServerStatus | undefined {
  if (hasExactly(value, ["state", "url"])) {
    return value.state === "on" && typeof value.url === "string"
      ? { state: "on", url: value.url }
      : undefined;
  }
  if (!hasExactly(value, ["state", "reason", "message"]) || value.state !== "off") return undefined;
  const { reason, message } = value;
  if ((reason !== "port-taken" && reason !== "failed") || typeof message !== "string") {
    return undefined;
  }
  return { state: "off", reason, message };
}

function readAgent(value: unknown): AgentEntry | undefined {
  if (!hasExactly(value, ["name", "lastCall", "document", "working"])) return undefined;
  const { name, lastCall } = value;
  const document = value.document === null ? null : readDocument(value.document);
  const working = readItems(value.working, MAX_TABS, readDocument);
  if (!isName(name) || !isTime(lastCall)) return undefined;
  if (document === undefined || working === undefined) return undefined;
  return { name, lastCall, document, working };
}

function readDocument(value: unknown): AgentDocument | undefined {
  if (!hasExactly(value, ["name", "path"])) return undefined;
  const { name, path } = value;
  return typeof name === "string" && isLibraryPath(path) ? { name, path } : undefined;
}

function readCall(value: unknown): AgentCall | undefined {
  const keys = ["id", "tool", "agent", "time", "duration", "failure"];
  if (!hasExactly(value, keys)) return undefined;
  const { id, tool, agent, time, duration } = value;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
  if (!isName(tool) || !isName(agent) || !isTime(time)) return undefined;
  if (duration !== null && !(typeof duration === "number" && duration >= 0)) return undefined;
  const failure = value.failure === null ? null : readFailure(value.failure);
  if (failure === undefined || (failure !== null && duration === null)) return undefined;
  return { id, tool, agent, time, duration, failure };
}

function readFailure(value: unknown): AgentCallFailure | undefined {
  if (!hasExactly(value, ["reason", "message"])) return undefined;
  const { reason, message } = value;
  if (reason !== null && !isName(reason)) return undefined;
  if (typeof message !== "string" || message.length > MAX_AGENT_MESSAGE_LENGTH) return undefined;
  return { reason, message };
}

function readItems<T>(
  value: unknown,
  max: number,
  read: (item: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const items: T[] = [];
  for (const item of value as unknown[]) {
    const one = read(item);
    if (one === undefined) return undefined;
    items.push(one);
  }
  return items;
}

/** A client names itself and its tools: anything but too long a text. */
function isName(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_AGENT_NAME_LENGTH;
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
