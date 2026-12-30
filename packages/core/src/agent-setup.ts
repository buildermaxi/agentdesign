import {
  type AgentClient,
  type AgentDocument,
  hasExactly,
  isAgentClient,
  isName,
  MAX_AGENT_MESSAGE_LENGTH,
  readDocument,
  readItems,
} from "./agent-fields.ts";
import { type AgentRead, readRead } from "./agent-reads.ts";

/**
 * A client being connected (#32): from the copy of its snippet to the first read it makes of one
 * design. The app's main process keeps it in memory, and the dialog that connects it shows it. Being listed, a
 * call that failed and what is done elsewhere are told as such, and end nothing.
 */
export type AgentSetup = {
  client: AgentClient;
  /** Where its server is, in words: this computer, a folder, a project. */
  project: string;
  /** The design it is to read; `null` until one shows. */
  design: AgentDocument | null;
  /** The server says what agents read: one of before that never does. */
  tells: boolean;
  /** The read that ended it. */
  read: AgentRead | null;
  /** Reads of that design by an agent that may be another one: only the person knows. */
  candidates: AgentRead[];
  /** The last thing an agent did that is no read of that design. */
  missed: SetupMiss | null;
};

/** `elsewhere`: it read another design, `name`, or one with no tab. `called`: it only looked around. */
export type SetupMiss =
  | { kind: "failed"; agent: string; message: string }
  | { kind: "elsewhere"; agent: string; name: string | null }
  | { kind: "called"; agent: string };

export const MAX_SETUP_CANDIDATES = 5;
/** The longest name of a project, with its server. */
const MAX_PROJECT_LENGTH = 1000;

/** What each client calls itself. A name proves nothing: any program may give it. */
const CLIENT_NAMES: Readonly<Record<AgentClient, RegExp | null>> = {
  "claude-code": /^claude-code\b/,
  codex: /^codex\b/,
  cursor: /^cursor\b/i,
  other: null,
};

/** Whether `name` is how `client` names itself. For `other`, nothing says so. */
export const isNameOf = (client: AgentClient, name: string): boolean =>
  CLIENT_NAMES[client]?.test(name) === true;

/** What to ask a new agent first: it reads, changes nothing, and says what the person can compare. */
export const firstRequest = ({ name, path }: AgentDocument): string =>
  `With the agentdesign MCP server, look at the design "${name}" (file: ${path}). ` +
  "Which board is selected there, and what size is it? If none is, name its boards. Change nothing.";

/** Validates one; `undefined` when it is not one. */
export function readAgentSetup(value: unknown): AgentSetup | undefined {
  const keys = ["client", "project", "design", "tells", "read", "candidates", "missed"];
  if (!hasExactly(value, keys)) return undefined;
  const { client, project, tells } = value;
  if (!isAgentClient(client) || typeof tells !== "boolean") return undefined;
  if (typeof project !== "string" || project.length > MAX_PROJECT_LENGTH) return undefined;
  const design = value.design === null ? null : readDocument(value.design);
  const read = value.read === null ? null : readRead(value.read);
  const candidates = readItems(value.candidates, MAX_SETUP_CANDIDATES, readRead);
  const missed = value.missed === null ? null : readMiss(value.missed);
  if (design === undefined || read === undefined) return undefined;
  if (candidates === undefined || missed === undefined) return undefined;
  return { client, project, design, tells, read, candidates, missed };
}

function readMiss(value: unknown): SetupMiss | undefined {
  if (hasExactly(value, ["kind", "agent"])) {
    const { kind, agent } = value;
    return kind === "called" && isName(agent) ? { kind, agent } : undefined;
  }
  if (hasExactly(value, ["kind", "agent", "message"])) {
    const { kind, agent, message } = value;
    if (kind !== "failed" || !isName(agent) || typeof message !== "string") return undefined;
    return message.length > MAX_AGENT_MESSAGE_LENGTH ? undefined : { kind, agent, message };
  }
  if (!hasExactly(value, ["kind", "agent", "name"])) return undefined;
  const { kind, agent, name } = value;
  if (kind !== "elsewhere" || !isName(agent)) return undefined;
  return name === null || typeof name === "string" ? { kind, agent, name } : undefined;
}
