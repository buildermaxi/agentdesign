import {
  type AgentClient,
  type AgentRead,
  type AgentsActivity,
  type AgentSetup,
  type AgentWork,
  isNameOf,
  MAX_SETUP_CANDIDATES,
  projectName,
  type SetupMiss,
} from "@opendesign/core";
import type { Tab } from "./tabs.ts";

/**
 * The client the person connects (#32), one at a time: from the copy of its snippet to the first read
 * of the design they had in front of them, told from the server's own lists (`AgentRead`). In memory
 * alone, and of one server's place.
 *
 * On this machine a client only says its name, and on a server elsewhere its name is that of its access,
 * which the app does not know. So a read ends it by itself only when the name is the client's and had
 * called nothing before the copy. For any other, the person says whether it is the one.
 */
export type AgentSetups = {
  /** One is followed, and not at its end: the server's lists are of use, whatever shows. */
  readonly active: boolean;
  begin(client: AgentClient): void;
  /** The tabs changed: when the design closes, only what is read from then on is of the next one. */
  follow(): void;
  /** The lists are asked now. What it gives takes the answer; `null`: there is none. */
  ask(): (activity: AgentsActivity | null, work: AgentWork | null) => void;
  /** `agent`, which read the design, is the one, or with `null`, nothing is followed any more. */
  end(agent: string | null): void;
  /** What to show. */
  report(): AgentSetup | null;
};

export type AgentSetupDeps = {
  tabs(): readonly Pick<Tab, "id" | "document" | "path">[];
  /** The tab the window shows; `null`: Home. */
  front(): number | null;
  /** Another at each start of the server; `null` while there is none. */
  environment(): string | null;
  /** Where the server is, in words, and whether its agents' names are verified. */
  place(): { project: string; remote: boolean };
  now(): number;
};

/** Where what counts starts. */
type Since = { time: number; call: number };
/** What a server said last: its last call, and who called. */
type Known = { environment: string | null; call: number; agents: ReadonlySet<string> };

type Setup = {
  client: AgentClient;
  place: ReturnType<AgentSetupDeps["place"]>;
  /** The tab of the design; `null` until one shows. */
  tab: number | null;
  /** What counts was done since the copy, or since the design before this one closed. */
  since: Since;
  /** Who called before the copy. `null`: not known yet. */
  before: ReadonlySet<string> | null;
  /** The server `since` is of: a new one counts its calls from 1. */
  environment: string | null;
  tells: boolean;
  /** The last read of the design by each agent, the first to come first: a new read moves none. */
  reads: AgentRead[];
  missed: SetupMiss | null;
  /** Its end, as it was then. */
  done: Pick<AgentSetup, "read" | "design"> | null;
};

export function createAgentSetups(deps: AgentSetupDeps): AgentSetups {
  let setup: Setup | null = null;
  let known: Known | null = null;

  /**
   * From now on. The servers of this machine have its clock, so nothing need be asked of them first. One
   * elsewhere has its own: there it is what it said last, which the panel had open to be copied from.
   */
  function fromNow({ remote }: Setup["place"]): Since {
    if (!remote) return { time: deps.now(), call: 0 };
    const call = known?.environment === deps.environment() ? known.call : 0;
    return { time: -Infinity, call };
  }

  /** The tab of the design to read: that of the copy, else the first one shown since. */
  function target(of: Setup) {
    const tabs = deps.tabs();
    const same = tabs.find(({ id }) => id === of.tab);
    if (same !== undefined) return same;
    if (of.tab !== null) {
      of.since = fromNow(of.place);
      of.reads = [];
    }
    of.tab = deps.front();
    return tabs.find(({ id }) => id === of.tab);
  }

  const designOf = (of: Setup) => {
    const tab = target(of);
    return tab === undefined ? null : { name: projectName(tab.path), path: tab.path };
  };

  function hear(of: Setup, { agents, calls }: AgentsActivity, work: AgentWork | null): void {
    of.tells = work !== null;
    const design = target(of);
    const { since, client } = of;
    const counts = (call: number, time: string) =>
      call > since.call && Date.parse(time) >= since.time;
    of.before ??= new Set([
      ...agents.filter(({ lastCall }) => Date.parse(lastCall) < since.time).map(({ name }) => name),
      ...calls.filter(({ id, time }) => !counts(id, time)).map(({ agent }) => agent),
    ]);
    const { before } = of;
    const reads = (work ?? []).map((each) => ({
      of: each.document,
      reads: each.reads.filter(({ call, time }) => counts(call, time)),
    }));
    const now = reads.flatMap((each) => (each.of === design?.document ? each.reads : []));
    const listed = of.reads.map(({ agent }) => agent);
    of.reads = [
      ...listed.flatMap((agent) => now.find((each) => each.agent === agent) ?? []),
      ...now.filter(({ agent }) => !listed.includes(agent)).toSorted((a, b) => a.call - b.call),
    ];

    const isNew = (agent: string) => !before.has(agent);
    const own = of.place.remote
      ? undefined
      : of.reads.find(({ agent }) => isNameOf(client, agent) && isNew(agent));
    if (own !== undefined) return finish(of, own);

    // What others do meanwhile is theirs: only one that may be the new agent is told of.
    const isIt = (agent: string) => isNew(agent) || isNameOf(client, agent);
    const made = calls.filter((each) => counts(each.id, each.time) && isIt(each.agent));
    const failed = made.find(({ failure }) => failure !== null);
    const [elsewhere] = reads
      .filter((each) => each.of !== design?.document)
      .flatMap((each) => each.reads.map((read) => ({ of: each.of, read })))
      .filter(({ read }) => isIt(read.agent))
      .toSorted((a, b) => b.read.call - a.read.call);
    const [called] = made;
    if (failed?.failure && failed.id > (elsewhere?.read.call ?? 0)) {
      of.missed = { kind: "failed", agent: failed.agent, message: failed.failure.message };
    } else if (elsewhere !== undefined) {
      const tab = deps.tabs().find(({ document }) => document === elsewhere.of);
      const name = tab === undefined ? null : projectName(tab.path);
      of.missed = { kind: "elsewhere", agent: elsewhere.read.agent, name };
    } else of.missed = called === undefined ? null : { kind: "called", agent: called.agent };
  }

  function finish(of: Setup, read: AgentRead): void {
    of.done = { read, design: designOf(of) };
  }

  return {
    get active() {
      return setup !== null && setup.done === null;
    },
    begin(client) {
      const [place, environment] = [deps.place(), deps.environment()];
      setup = {
        client,
        place,
        tab: deps.front(),
        since: fromNow(place),
        before: place.remote && known?.environment === environment ? known.agents : null,
        environment,
        tells: true,
        reads: [],
        missed: null,
        done: null,
      };
    },
    follow() {
      if (setup?.done === null) target(setup);
    },
    ask() {
      const asked = setup;
      const environment = deps.environment();
      return (activity, work) => {
        if (activity === null || environment !== deps.environment()) return;
        const { agents, calls } = activity;
        const call = Math.max(0, ...calls.map(({ id }) => id));
        known = { environment, call, agents: new Set(agents.map(({ name }) => name)) };
        // Asked before the copy, it may lack what was done since.
        if (asked === null || asked !== setup || asked.done !== null) return;
        if (asked.environment !== environment) {
          asked.environment = environment;
          // It started since: all it was called for came after.
          asked.since = { ...asked.since, call: 0 };
        }
        hear(asked, activity, work);
      };
    },
    end(agent) {
      if (agent === null) setup = null;
      if (setup === null || setup.done !== null) return;
      // Its reads go with the design they are of.
      target(setup);
      const found = setup.reads.find((read) => read.agent === agent);
      if (found !== undefined) finish(setup, found);
    },
    report() {
      if (setup === null) return null;
      const design = setup.done === null ? designOf(setup) : null;
      const { client, tells, reads, missed, done } = setup;
      const { project } = setup.place;
      if (done !== null) return { client, project, tells, candidates: [], missed: null, ...done };
      const candidates = reads.slice(-MAX_SETUP_CANDIDATES);
      return { client, project, design, tells, read: null, candidates, missed };
    },
  };
}
