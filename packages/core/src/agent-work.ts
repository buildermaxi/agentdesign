import { hasExactly, isName, isTime, MAX_AGENT_CALLS, readItems } from "./agent-fields.ts";
import { MAX_TABS } from "./tabs.ts";

/**
 * What agents did to each open document, by request, for the person who reviews it in the Agents
 * panel. A host keeps it in memory with the document's history and it ends with it: nothing of it is
 * saved. It holds IDs and counts alone, never what a call was given or answered: the page finds the
 * names in the document it shows.
 */
export type AgentWork = DocumentWork[];

/** The work on one opening of a document. */
export type DocumentWork = {
  /** The document's ID on its host, and which opening of it: opened again, it is another history. */
  document: string;
  generation: number;
  /** The last change this tells of. */
  revision: number;
  /** The one changed last first. */
  requests: AgentRequest[];
  /** Those that still hold: no change since could show on their board. The newest first. */
  checks: AgentCheck[];
  /** Calls that failed and are for none of `requests`. The newest first. */
  failures: AgentFailure[];
  /** The last read each agent made of it. The newest first. */
  reads: AgentRead[];
};

/**
 * A call that was allowed, succeeded, changed nothing and gave the agent something of the design
 * (`readsDesign` in `packages/mcp/src/calls.ts`): not a list of files, nor a selection of nothing.
 */
export type AgentRead = {
  /** `AgentCall.id`: it rises with each call, so it says what was read since another one. */
  call: number;
  agent: string;
  tool: string;
  time: string;
};

/**
 * What the changes of one request share: the comment they were made for, the transaction they were
 * applied in, or else the call that made them, by its first change. Never that they were close in time.
 */
export type RequestKey =
  | { kind: "comment"; id: string }
  | { kind: "transaction"; id: string }
  | { kind: "change"; revision: number };

/** What `agent` changed on one board for one request. */
export type AgentRequest = {
  agent: string;
  /** The artboard; `null` for what is on none: pages, tokens and their modes, the project notes. */
  board: string | null;
  key: RequestKey;
  /** When it last changed something there (ISO 8601). */
  time: string;
  /** Its last change there. */
  revision: number;
  /** How many changes it made there, and how many of them are undone now. */
  changes: number;
  undone: number;
  /** The nodes it wrote that are still there, a node inside another one left out. */
  nodeIds: string[];
  saved: WorkSave;
  /** Its calls among those the host still lists (`AgentCall.id`), oldest first. */
  calls: number[];
};

/**
 * Whether the changes are in the file: `pending` until the host wrote them, `failed` when it tried
 * and could not.
 */
export type WorkSave = "saved" | "pending" | "failed";

/** The tools that look at a board as it renders. */
export const CHECK_TOOLS = [
  "screenshot",
  "lint",
  "render_breakpoints",
  "render_modes",
  "get_accessibility_tree",
] as const;
export type CheckTool = (typeof CHECK_TOOLS)[number];

/** One look at a board, of the document as it was at `revision`. */
export type AgentCheck = {
  /** The call that made it (`AgentCall.id`). */
  call: number;
  agent: string;
  board: string;
  tool: CheckTool;
  time: string;
  revision: number;
  /** What it was asked to look at: the board, or nodes inside it. */
  nodeIds: string[];
  /** The token modes it was rendered in; none: the first one of the document. */
  modes: string[];
  /** The widths it was rendered at, in px; none: the board's own. */
  widths: number[];
  result: CheckResult;
};

export type CheckResult =
  | {
      state: "done";
      /** How many findings it listed or counted; `null` when it ran no rule. */
      findings: number | null;
      /** How many more it was asked not to list (`minSeverity`). */
      filtered: number;
      /** The rules it was not asked to run. */
      skipped: string[];
      /** The rules it was asked for and could not run. */
      notChecked: string[];
      /** A font was still being downloaded: another one stood for it. */
      fontsLate: boolean;
    }
  /** It could not look: `reason` is the tool's own. */
  | { state: "unavailable"; reason: string };

export type AgentFailure = {
  /** `AgentCall.id`: that call says why. */
  call: number;
  agent: string;
  /** The board of what it named, or `null` when it named nothing on one. */
  board: string | null;
};

/** The most documents a host tells the work of: as many as may be open, so none is left out. */
export const MAX_WORK_DOCUMENTS = MAX_TABS;
/** The most requests, and the most checks, of one document: the oldest are forgotten. */
export const MAX_WORK_REQUESTS = 100;
export const MAX_WORK_CHECKS = 100;
/** The most agents a document tells the last read of. */
export const MAX_WORK_READS = 20;
/** The most nodes a request or a check names. */
export const MAX_WORK_NODES = 50;
/** The most modes, widths or rules a check names. */
export const MAX_CHECK_TERMS = 50;

export function isCheckTool(tool: unknown): tool is CheckTool {
  return (CHECK_TOOLS as readonly unknown[]).includes(tool);
}

/** Validates what a host tells of the agents' work; `undefined` when it is not that. */
export function readAgentWork(value: unknown): AgentWork | undefined {
  return readItems(value, MAX_WORK_DOCUMENTS, readDocumentWork);
}

function readDocumentWork(value: unknown): DocumentWork | undefined {
  const keys = ["document", "generation", "revision", "requests", "checks", "failures", "reads"];
  if (!hasExactly(value, keys)) return undefined;
  const { document, generation, revision } = value;
  if (!isName(document) || !isCount(generation) || !isCount(revision)) return undefined;
  const requests = readItems(value.requests, MAX_WORK_REQUESTS, readRequest);
  const checks = readItems(value.checks, MAX_WORK_CHECKS, readCheck);
  const failures = readItems(value.failures, MAX_AGENT_CALLS, readFailure);
  const reads = readItems(value.reads, MAX_WORK_READS, readRead);
  if (requests === undefined || checks === undefined) return undefined;
  if (failures === undefined || reads === undefined) return undefined;
  return { document, generation, revision, requests, checks, failures, reads };
}

/** Validates one read; `undefined` when it is not one. */
export function readRead(value: unknown): AgentRead | undefined {
  if (!hasExactly(value, ["call", "agent", "tool", "time"])) return undefined;
  const { call, agent, tool, time } = value;
  if (!isCount(call) || !isName(agent) || !isName(tool) || !isTime(time)) return undefined;
  return { call, agent, tool, time };
}

function readRequest(value: unknown): AgentRequest | undefined {
  const keys = ["agent", "board", "key", "time", "revision", "changes", "undone", "nodeIds"];
  if (!hasExactly(value, [...keys, "saved", "calls"])) return undefined;
  const { agent, board, time, revision, changes, undone, saved } = value;
  if (!isName(agent) || !isBoard(board) || !isTime(time) || !isCount(revision)) return undefined;
  if (!isCount(changes) || !isCount(undone) || undone > changes) return undefined;
  if (saved !== "saved" && saved !== "pending" && saved !== "failed") return undefined;
  const key = readKey(value.key);
  const nodeIds = readItems(value.nodeIds, MAX_WORK_NODES, readName);
  const calls = readItems(value.calls, MAX_AGENT_CALLS, readCount);
  if (key === undefined || nodeIds === undefined || calls === undefined) return undefined;
  return { agent, board, key, time, revision, changes, undone, nodeIds, saved, calls };
}

function readKey(value: unknown): RequestKey | undefined {
  if (hasExactly(value, ["kind", "revision"])) {
    return value.kind === "change" && isCount(value.revision)
      ? { kind: "change", revision: value.revision }
      : undefined;
  }
  if (!hasExactly(value, ["kind", "id"]) || !isName(value.id)) return undefined;
  const { kind, id } = value;
  return kind === "comment" || kind === "transaction" ? { kind, id } : undefined;
}

function readCheck(value: unknown): AgentCheck | undefined {
  const keys = ["call", "agent", "board", "tool", "time", "revision", "nodeIds", "modes"];
  if (!hasExactly(value, [...keys, "widths", "result"])) return undefined;
  const { call, agent, board, tool, time, revision } = value;
  if (!isCount(call) || !isName(agent) || !isName(board) || !isCheckTool(tool)) return undefined;
  if (!isTime(time) || !isCount(revision)) return undefined;
  const nodeIds = readItems(value.nodeIds, MAX_WORK_NODES, readName);
  const modes = readItems(value.modes, MAX_CHECK_TERMS, readName);
  const widths = readItems(value.widths, MAX_CHECK_TERMS, readCount);
  const result = readResult(value.result);
  if (nodeIds === undefined || modes === undefined) return undefined;
  if (widths === undefined || result === undefined) return undefined;
  return { call, agent, board, tool, time, revision, nodeIds, modes, widths, result };
}

function readResult(value: unknown): CheckResult | undefined {
  if (hasExactly(value, ["state", "reason"])) {
    const { state, reason } = value;
    return state === "unavailable" && isName(reason) ? { state, reason } : undefined;
  }
  const keys = ["state", "findings", "filtered", "skipped", "notChecked", "fontsLate"];
  if (!hasExactly(value, keys) || value.state !== "done") return undefined;
  const { findings, filtered, fontsLate } = value;
  if ((findings !== null && !isCount(findings)) || !isCount(filtered)) return undefined;
  const skipped = readItems(value.skipped, MAX_CHECK_TERMS, readName);
  const notChecked = readItems(value.notChecked, MAX_CHECK_TERMS, readName);
  if (skipped === undefined || notChecked === undefined) return undefined;
  if (typeof fontsLate !== "boolean") return undefined;
  return { state: "done", findings, filtered, skipped, notChecked, fontsLate };
}

function readFailure(value: unknown): AgentFailure | undefined {
  if (!hasExactly(value, ["call", "agent", "board"])) return undefined;
  const { call, agent, board } = value;
  return isCount(call) && isName(agent) && isBoard(board) ? { call, agent, board } : undefined;
}

const readName = (value: unknown) => (isName(value) ? value : undefined);
const readCount = (value: unknown) => (isCount(value) ? value : undefined);
const isBoard = (value: unknown): value is string | null => value === null || isName(value);

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
