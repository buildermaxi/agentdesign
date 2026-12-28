import {
  type AgentCall,
  type AgentCallFailure,
  type AgentDocument,
  type AgentEntry,
  MAX_AGENT_CALLS,
  MAX_AGENT_MESSAGE_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENTS,
  projectName,
} from "@opendesign/core";
import type { CallObserver, CallSubject } from "@opendesign/mcp";

/**
 * Who called the app's tools since it started, and their last calls, for the Agents panel (#172).
 * In memory only: it ends with the app.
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
};

/** An open document, and the agents with working marks in it. */
export type DocumentMarks = { path: string; agents: readonly string[] };

export type AgentActivityDeps = {
  /** The open document it is, or of the file at a path; `undefined` once it is closed. */
  documentOf(on: CallSubject): { id: string; path: string } | undefined;
  /** A call began or ended, or an agent's document moved. */
  onChange(): void;
  now?: () => number;
};

type Agent = { lastCall: number; document: { id: string; path: string } | null };

export function createAgentActivity(deps: AgentActivityDeps): AgentActivity {
  const now = deps.now ?? (() => Date.now());
  /** By name. The one that called last is the last. */
  const agents = new Map<string, Agent>();
  /** Oldest first. */
  const calls: AgentCall[] = [];
  let lastId = 0;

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
      deps.onChange();
      return {
        reached(on) {
          const reached = deps.documentOf(on);
          // Its latest entry: it may have called again since.
          const latest = agents.get(name);
          if (reached === undefined || latest === undefined) return;
          latest.document = reached;
          deps.onChange();
        },
        ended(outcome) {
          // A clock set back meanwhile is no negative time.
          call.duration = Math.max(0, now() - began);
          call.failure = outcome.ok ? null : failureOf(outcome);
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
  };
}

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
