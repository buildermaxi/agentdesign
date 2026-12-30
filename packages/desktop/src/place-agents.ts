import type { AgentsActivity } from "@opendesign/core";
import { type AgentSetups, type AgentSetupDeps, createAgentSetups } from "./agent-setup.ts";
import { createLatestReport } from "./latest-report.ts";
import type { PageRequests } from "./page-requests.ts";

/** How long a call that began or ended waits to be shown: one report for a burst. */
const AGENTS_REPORT_MS = 100;

/**
 * The agents of one place (#172): what its server says of those that call it, for Settings → MCP, and the
 * client being connected to it (#32). Nothing of it is told of another place.
 */
export type PlaceAgents = {
  readonly activity: AgentsActivity;
  readonly setups: AgentSetups;
  /** Asks the server again shortly, if somebody looks. */
  askSoon(): void;
  /** The person may no longer see it: nothing of it is kept, nor what is on its way. */
  forget(): void;
  /** The place was left for good. */
  close(): void;
};

export type PlaceAgentsOptions = {
  requests: Pick<PageRequests, "agents" | "reads">;
  setup: Omit<AgentSetupDeps, "activity">;
  /** What shows tells of this place's server. */
  isShown(): boolean;
  /** There is something new to show. */
  onReport(): void;
};

export function createPlaceAgents(options: PlaceAgentsOptions): PlaceAgents {
  const { requests, isShown } = options;
  let activity: AgentsActivity = { agents: [], calls: [] };
  /** How many times it was forgotten: an answer asked for before is of then. */
  let forgotten = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const reports = createLatestReport();
  const setups = createAgentSetups({ ...options.setup, activity: requests.agents });

  async function ask(): Promise<void> {
    timer = undefined;
    const isLatest = reports.ask();
    const before = forgotten;
    const tellSetup = setups.ask();
    // The calls first: a read is of none the list lacks, unless it was made since.
    const calls = await requests.agents();
    const reads = await requests.reads();
    if (closed || before !== forgotten || !isLatest()) return;
    tellSetup(calls, reads);
    activity = calls ?? activity;
    if (isShown()) options.onReport();
  }

  return {
    get activity() {
      return activity;
    },
    setups,
    askSoon() {
      if (closed || !(isShown() || setups.active)) return;
      timer ??= setTimeout(() => void ask(), AGENTS_REPORT_MS);
    },
    forget() {
      forgotten += 1;
      activity = { agents: [], calls: [] };
      setups.end(null);
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
