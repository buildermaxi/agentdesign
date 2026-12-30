import { isName, isTime, readItems } from "./agent-fields.ts";
import { MAX_TABS } from "./tabs.ts";

/**
 * The last read each agent made of each open document: what says that an agent being connected has
 * read the design (`agent-setup.ts`). A host keeps it in memory, and it ends with the document.
 */
export type AgentReads = DocumentReads[];

/** The reads of one opening of a document. */
export type DocumentReads = {
  /** The document's ID on its host, and which opening of it: opened again, nothing was read of it yet. */
  document: string;
  generation: number;
  /** The newest first. */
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

/** The most documents a host tells the reads of: as many as may be open, so none is left out. */
export const MAX_READ_DOCUMENTS = MAX_TABS;
/** The most agents a document tells the last read of. */
export const MAX_DOCUMENT_READS = 20;

/**
 * The reads as the list `work` gives them. An app of 0.3.0 or before refuses the list without the rest of
 * what it held then, the agents' changes by request: empty, that app still knows a first read.
 */
export const agentReadsAnswer = (reads: AgentReads): object[] =>
  reads.map((each) => ({ ...each, revision: 0, requests: [], checks: [], failures: [] }));

/**
 * Validates what a host tells of the agents' reads; `undefined` when it is not that. What else a
 * document has is of a host of 0.3.0 or before (`agentReadsAnswer`), and is left out.
 */
export function readAgentReads(value: unknown): AgentReads | undefined {
  return readItems(value, MAX_READ_DOCUMENTS, readDocumentReads);
}

function readDocumentReads(value: unknown): DocumentReads | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { document, generation, reads: made } = value as Record<string, unknown>;
  const reads = readItems(made, MAX_DOCUMENT_READS, readRead);
  if (!isName(document) || !isCount(generation) || reads === undefined) return undefined;
  return { document, generation, reads };
}

/** Validates one read; `undefined` when it is not one. */
export function readRead(value: unknown): AgentRead | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { call, agent, tool, time } = value as Record<string, unknown>;
  if (!isCount(call) || !isName(agent) || !isName(tool) || !isTime(time)) return undefined;
  return { call, agent, tool, time };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
