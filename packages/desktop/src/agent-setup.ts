import {
  type AgentClient,
  type AgentRead,
  type AgentReads,
  type AgentsActivity,
  type AgentSetup,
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
  /**
   * Its snippet was copied. A server elsewhere is asked first what it was called for until now: it is
   * followed from the moment this ends, and only then is the copy to be said.
   */
  begin(client: AgentClient): Promise<void>;
  /** The tabs changed: when the design closes, only what is read from then on is of the next one. */
  follow(): void;
  /** The lists are asked now. What it gives takes the answer; `null`: there is none. */
  ask(): (activity: AgentsActivity | null, reads: AgentReads | null) => void;
  /** `agent`, which read the design, is the one, or with `null`, nothing is followed any more. */
  end(agent: string | null): void;
  /** What to show. */
  report(): AgentSetup | null;
};

export type AgentSetupDeps = {
  tabs(): readonly Pick<Tab, "id" | "document" | "path">[];
  /** The tab the window shows, or showed before Settings; `null`: Home. */
  front(): number | null;
  /** Another at each start of the server; `null` while there is none. */
  environment(): string | null;
  /** Where the server is, in words, and whether its agents' names are verified. */
  place(): { project: string; remote: boolean };
  now(): number;
  /** What the server was called for until now; `null`: it does not say. */
  activity(): Promise<AgentsActivity | null>;
  /** How long a copy waits for that. */
  answerMs?: number;
};

/**
 * After what a read counts. A server of this machine has its clock: `time`. One elsewhere has its own, so
 * there it is the last `call` it had, `null` until it says.
 */
type Since = { time: number; call: number | null };

type Setup = {
  client: AgentClient;
  place: ReturnType<AgentSetupDeps["place"]>;
  /** The tab of the design; `null` until one shows. */
  tab: number | null;
  /** What counts was done since the copy, or since the design before this one closed. */
  since: Since;
  /** Who called before the copy. */
  before: Set<string>;
  /** Up to which call `before` is known, until the first answer after the copy ends it: `null`. */
  known: number | null;
  /** The server `since` is of: a new one counts its calls from 1. */
  environment: string | null;
  tells: boolean;
  /** The last read of the design by each agent, the first to come first: a new read moves none. */
  reads: AgentRead[];
  missed: SetupMiss | null;
  /** Its end, as it was then. */
  done: Pick<AgentSetup, "read" | "design"> | null;
};

/** How long a copy waits for a server elsewhere: one that is slower is asked again after. */
const ANSWER_MS = 2000;

const lastOf = (calls: AgentsActivity["calls"]) => Math.max(0, ...calls.map(({ id }) => id));

/** What `answer` gives, or `null` past `ms`. */
async function soon<T>(answer: Promise<T | null>, ms = ANSWER_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(resolve, ms, null)));
  try {
    return await Promise.race([answer.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createAgentSetups(deps: AgentSetupDeps): AgentSetups {
  let setup: Setup | null = null;
  /** Who was ever heard of, of any server: such a one is not new. */
  const heard = new Set<string>();
  /** The last call a server told of. */
  let last: { environment: string | null; call: number } = { environment: null, call: 0 };
  /** How many times one was begun, or ended: the last has the last word. */
  let turns = 0;

  const fromNow = ({ remote }: Setup["place"]): Since =>
    remote ? { time: -Infinity, call: null } : { time: deps.now(), call: 0 };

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

  function hear(of: Setup, { agents, calls }: AgentsActivity, told: AgentReads | null): void {
    of.tells = told !== null;
    const design = target(of);
    const { since, client, before } = of;
    // What it has already may be of before: one more read is asked for rather than an old one offered.
    const from = (since.call ??= Math.max(
      lastOf(calls),
      ...(told ?? []).flatMap((each) => each.reads.map(({ call }) => call)),
    ));
    const counts = (call: number, time: string) => call > from && Date.parse(time) >= since.time;
    if (of.known !== null) {
      // Calls left the list unseen: who made them is not known, so nobody is known to be new.
      const lost = Math.min(...calls.map(({ id }) => id)) > of.known + 1 && calls.length > 0;
      for (const { name, lastCall } of agents) {
        if (lost || Date.parse(lastCall) < since.time) before.add(name);
      }
      for (const { id, agent, time } of calls) if (!counts(id, time)) before.add(agent);
      of.known = null;
    }
    const reads = (told ?? []).map((each) => ({
      of: each.document,
      reads: each.reads.filter(({ call, time }) => counts(call, time)),
    }));
    const now = reads.flatMap((each) => (each.of === design?.document ? each.reads : []));
    // Who reads again keeps its place, unless it did not show: it then comes last, which does.
    const again = of.reads
      .slice(0, -MAX_SETUP_CANDIDATES)
      .filter(({ agent, call }) => now.some((each) => each.agent === agent && each.call > call));
    const listed = [...of.reads.filter((each) => !again.includes(each)), ...again].map(
      ({ agent }) => agent,
    );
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
    async begin(client) {
      const turn = ++turns;
      const [place, asked] = [deps.place(), deps.environment()];
      const told = place.remote ? await soon(deps.activity(), deps.answerMs) : null;
      // Another was copied meanwhile, or the window left that server.
      if (turn !== turns) return;
      const environment = deps.environment();
      const since = fromNow(place);
      if (told !== null && asked === environment) since.call = lastOf(told.calls);
      setup = {
        client,
        place,
        tab: deps.front(),
        since,
        before: new Set([...heard, ...(told?.agents ?? []).map(({ name }) => name)]),
        known: last.environment === environment ? last.call : 0,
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
      const [asked, since] = [setup, setup?.since];
      const environment = deps.environment();
      return (activity, reads) => {
        if (activity === null || environment !== deps.environment()) return;
        for (const { name } of activity.agents) heard.add(name);
        last = { environment, call: lastOf(activity.calls) };
        // Asked before the copy, or before the design closed, it may lack what was done until then.
        if (asked === null || asked !== setup || asked.done !== null) return;
        if (since !== asked.since) return;
        if (asked.environment !== environment) {
          asked.environment = environment;
          // It started since: all it was called for came after. Unless it was never asked from where.
          if (asked.since.call !== null) asked.since.call = 0;
          if (asked.known !== null) asked.known = 0;
        }
        hear(asked, activity, reads);
      };
    },
    end(agent) {
      if (agent === null) {
        setup = null;
        turns++;
      }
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
