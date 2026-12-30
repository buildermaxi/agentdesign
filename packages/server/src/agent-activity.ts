import {
  type AgentCall,
  type AgentCallFailure,
  type AgentDocument,
  type AgentEntry,
  type AgentRead,
  type AgentReads,
  type DocumentReads,
  MAX_AGENT_CALLS,
  MAX_AGENT_MESSAGE_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENTS,
  MAX_DOCUMENT_READS,
  MAX_READ_DOCUMENTS,
  projectName,
} from "@opendesign/core";
import type { CallObserver, CallSubject } from "@opendesign/mcp";
import type { ServedDocument } from "./document.ts";

/**
 * Who called the tools since the host started, their last calls (#172), and what each last read of
 * the open documents (#32). In memory only: it ends with the host.
 */
export type AgentActivity = {
  /** What the MCP server tells of each call. */
  observe: CallObserver;
  /** The file of document `id` is at `path` now: the agents that worked in it did there. */
  moved(id: string, path: string): void;
  /** The clients, the one that called last first. `marks` has the open documents' working marks. */
  agents(marks: readonly DocumentMarks[]): AgentEntry[];
  /** The last calls, newest first. One that still runs changes once it ends. */
  calls(): AgentCall[];
  /** What agents last read of `documents`, those the reader may know of. */
  reads(documents: readonly Opening[]): AgentReads;
};

/** An opening of a document. Never the document itself, which would outlive its closing here. */
type Opening = Pick<ServedDocument, "documentId" | "generation">;

/** An open document, and the agents with working marks in it. */
export type DocumentMarks = { path: string; agents: readonly string[] };

export type AgentActivityDeps = {
  /** The open document it is, or of the file at a path; `undefined` once it is closed. */
  documentOf(on: CallSubject): ReachedDocument | undefined;
  /** A call began or ended, or an agent's document moved. */
  onChange(): void;
  /** An agent read one of the documents. */
  onRead?(): void;
  now?: () => number;
};

/** `served`: the opening of it that the call reached. */
export type ReachedDocument = { id: string; path: string; served?: Opening };

/** A read, with the opening it was made of. */
type Read = { on: Opening; read: AgentRead };
/** The most reads kept, of all documents: the oldest go first. */
const MAX_READS = 200;

type Agent = { lastCall: number; document: { id: string; path: string } | null };

export function createAgentActivity(deps: AgentActivityDeps): AgentActivity {
  const now = deps.now ?? (() => Date.now());
  /** By name. The one that called last is the last. */
  const agents = new Map<string, Agent>();
  /** Oldest first. */
  const calls: AgentCall[] = [];
  /** The last read of each agent in each opening, oldest first. */
  let made: Read[] = [];
  let lastId = 0;

  function addRead({ id, agent, tool }: AgentCall, on: Opening): void {
    const read: AgentRead = { call: id, agent, tool, time: new Date(now()).toISOString() };
    const isFormer = (other: Read) => isSame(other.on, on) && other.read.agent === agent;
    // One that began before it and ended after is not the last.
    if (made.some((other) => isFormer(other) && other.read.call > id)) return;
    made = [...made.filter((other) => !isFormer(other)), { on, read }];
    if (made.length > MAX_READS) made.shift();
  }

  return {
    observe({ tool, agent: declared }) {
      const name = cut(declared, MAX_AGENT_NAME_LENGTH);
      const began = now();
      const agent: Agent = { lastCall: began, document: agents.get(name)?.document ?? null };
      agents.delete(name);
      agents.set(name, agent);
      if (agents.size > MAX_AGENTS) agents.delete(agents.keys().next().value as string);
      const call: AgentCall = {
        id: ++lastId,
        tool: cut(tool, MAX_AGENT_NAME_LENGTH),
        agent: name,
        time: new Date(began).toISOString(),
        duration: null,
        failure: null,
      };
      calls.push(call);
      if (calls.length > MAX_AGENT_CALLS) calls.shift();
      let served: Opening | null = null;
      let hasRead = false;
      deps.onChange();
      return {
        reached(on) {
          const reached = deps.documentOf(on);
          if (reached === undefined) return;
          served = reached.served === undefined ? null : openingOf(reached.served);
          // Its latest entry: it may have called again since.
          const latest = agents.get(name);
          if (latest === undefined) return;
          latest.document = { id: reached.id, path: reached.path };
          deps.onChange();
        },
        witness: { read: () => void (hasRead = true) },
        ended(outcome, reads) {
          // A clock set back meanwhile is no negative time.
          call.duration = Math.max(0, now() - began);
          call.failure = outcome.ok ? null : failureOf(outcome);
          // Set by `reached` meanwhile, which the compiler cannot see.
          const on = served as Opening | null;
          if (outcome.ok && reads && hasRead && on !== null) {
            addRead(call, on);
            deps.onRead?.();
          }
          deps.onChange();
        },
      };
    },
    moved(id, path) {
      for (const agent of agents.values()) {
        if (agent.document?.id === id) agent.document = { id, path };
      }
      deps.onChange();
    },
    agents(marks) {
      return [...agents]
        .map(([name, { lastCall, document }]) => ({
          name,
          lastCall: new Date(lastCall).toISOString(),
          document: document === null ? null : documentAt(document.path),
          working: marks
            .filter((tab) => tab.agents.some((each) => cut(each, MAX_AGENT_NAME_LENGTH) === name))
            .map((tab) => documentAt(tab.path)),
        }))
        .toReversed();
    },
    calls: () => calls.toReversed(),
    reads: (documents) =>
      documents
        .map(({ documentId, generation }) => ({
          document: documentId,
          generation,
          reads: made
            .filter(({ on }) => isSame(on, { documentId, generation }))
            .map(({ read }) => read)
            .toReversed()
            .slice(0, MAX_DOCUMENT_READS),
        }))
        .filter((each) => each.reads.length > 0)
        .toSorted((a, b) => lastOf(b) - lastOf(a))
        .slice(0, MAX_READ_DOCUMENTS),
  };
}

/** Whether both are the same opening of the same document. */
const isSame = (one: Opening, other: Opening) =>
  one.documentId === other.documentId && one.generation === other.generation;

const openingOf = ({ documentId, generation }: Opening): Opening => ({
  documentId,
  generation,
});

/** When it was last read. */
const lastOf = ({ reads }: DocumentReads): number =>
  Math.max(...reads.map(({ time }) => Date.parse(time)));

function documentAt(path: string): AgentDocument {
  return { name: projectName(path), path };
}

function failureOf({ reason, message }: AgentCallFailure): AgentCallFailure {
  return {
    reason: reason === null ? null : cut(reason, MAX_AGENT_NAME_LENGTH),
    message: cut(message, MAX_AGENT_MESSAGE_LENGTH),
  };
}

/** `text`, its end left out past `max` characters. */
function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
