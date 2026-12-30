import type { AgentsActivity, AgentWork } from "@opendesign/core";
import { type AgentSetups, type AgentSetupDeps, createAgentSetups } from "./agent-setup.ts";
import { createLatestReport } from "./latest-report.ts";
import type { PageRequests } from "./page-requests.ts";

/** How long the Agents panel waits to show that a call began or ended: one report for a burst. */
const AGENTS_REPORT_MS = 100;

/**
 * What the Agents panel shows of one place (#172): what its server says of the agents that call it, and the
 * client being connected to it (#32). Nothing of it is told of another place.
 */
export type PlaceAgents = {
  readonly activity: AgentsActivity;
  /** `null`: the server does not tell it, or not now. What it said before may no longer hold. */
  readonly work: AgentWork | null;
  readonly setups: AgentSetups;
  /** Asks the server again shortly, if somebody looks. */
  askSoon(): void;
  /** Nobody looks any more: what is done meanwhile is not news the next time. */
  forget(): void;
  /** The place was left for good. */
  close(): void;
};

export type PlaceAgentsOptions = {
  requests: Pick<PageRequests, "agents" | "work">;
  setup: Omit<AgentSetupDeps, "activity">;
  /** The panel is open, on this place. */
  isShown(): boolean;
  /** There is something new to show. */
  onReport(): void;
};

export function createPlaceAgents(options: PlaceAgentsOptions): PlaceAgents {
  const { requests, isShown } = options;
  let activity: AgentsActivity = { agents: [], calls: [] };
  let work: AgentWork | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const reports = createLatestReport();
  const setups = createAgentSetups({ ...options.setup, activity: requests.agents });

  async function ask(): Promise<void> {
    timer = undefined;
    const isLatest = reports.ask();
    const tellSetup = setups.ask();
    // The calls first: the work names none the list lacks, unless it was made since.
    const calls = await requests.agents();
    const latest = await requests.work();
    if (closed || !isLatest()) return;
    tellSetup(calls, latest);
    if (!isShown()) return;
    activity = calls ?? activity;
    work = latest;
    options.onReport();
  }

  return {
    get activity() {
      return activity;
    },
    get work() {
      return work;
    },
    setups,
    askSoon() {
      if (closed || !(isShown() || setups.active)) return;
      timer ??= setTimeout(() => void ask(), AGENTS_REPORT_MS);
    },
    forget() {
      work = null;
      reports.forget();
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
