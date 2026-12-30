import type { Account, PlaceAway, ServerEntry, ServerState, Timers } from "@opendesign/core";
import type { lookAtServer } from "@opendesign/server";
import type { Credentials } from "./credentials.ts";
import type { PlacesStore } from "./places-store.ts";
import { awayOf } from "./remote-link.ts";

/** Between two looks at a server that has a problem: longer each time, up to the most. */
const RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
/** Between two looks at one that has none. */
const FINE_MS = 60_000;

/** What to do about a secret that could not be taken off the disk. */
export const CANNOT_WRITE =
  "Check that agentdesign can read and write in its data folder, then try again.";

export type ServersOptions = {
  store: PlacesStore;
  credentials: Credentials;
  look: typeof lookAtServer;
  /** Who is signed in on a server, and their projects there; `null`: nobody is let in. */
  onAccount(origin: string, account: Account | null): void;
  onChange(): void;
  /** One that had a problem answers again. */
  onBack?(origin: string): void;
  /** Tests give a shorter one, or a clock of their own. */
  retryMs?: number;
  timers?: Timers;
  now?: () => number;
};

/**
 * The servers of the Settings screen: what each answers, looked at while somebody sees it. A problem
 * goes away by itself once its cause did.
 */
export type Servers = {
  list(): ServerEntry[];
  /** Starts looking at them all, at once then from time to time, or stops. */
  watch(on: boolean): void;
  /** Looks at one now, because the person asks. Ends a `pause`. */
  tryNow(origin: string): Promise<void>;
  /** Looks at once at each that has a problem: the machine woke, or has a network again. */
  wake(): void;
  /** Looks at one no more until `tryNow` or a sign-in: a look on its way says nothing. */
  pause(origin: string): void;
  /** It let this app in until now. */
  seen(origin: string): void;
  /** It refused the access there was, which is kept no more. */
  ended(origin: string): void;
  /** The person signed in there: a new one is added to the list. */
  signedIn(origin: string, account: Account): void;
  /** Forgets a server and its token. False, the server still listed, when it stays on the disk. */
  remove(origin: string): boolean;
};

type Watched = {
  state: ServerState;
  busy: boolean;
  problem: PlaceAway | null;
  nextTry: number | null;
  /** Since when, ISO 8601. */
  paused: string | null;
  failures: number;
  timer: unknown;
  /** The last look: an earlier one that answers after it says nothing. */
  looks: number;
};

export function createServers(options: ServersOptions): Servers {
  const { store, credentials, look, onChange, retryMs = RETRY_MS } = options;
  const now = () => (options.now ?? Date.now)();
  const isoNow = () => new Date(now()).toISOString();
  const timers: Timers = options.timers ?? {
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  const watched = new Map<string, Watched>();
  let watching = false;

  const of = (origin: string): Watched => {
    const there = watched.get(origin) ?? {
      state: { is: "unknown" },
      busy: false,
      problem: null,
      nextTry: null,
      paused: null,
      failures: 0,
      timer: null,
      looks: 0,
    };
    watched.set(origin, there);
    return there;
  };
  const isKept = (origin: string) => store.servers.some((server) => server.origin === origin);

  function found(origin: string, account: Account): void {
    const { name, expiresAt: until, projects } = account;
    Object.assign(of(origin), { state: { is: "in", name, until }, problem: null });
    store.keep({ origin, projects, seen: isoNow() });
    options.onAccount(origin, account);
  }

  function stop(one: Watched): void {
    timers.clearTimeout(one.timer);
    one.timer = one.nextTry = null;
  }

  async function lookAt(origin: string): Promise<void> {
    const one = of(origin);
    stop(one);
    const looks = ++one.looks;
    const token = credentials.of(origin);
    const hadProblem = one.problem !== null;
    if (token.read() === null) {
      if (one.state.is !== "signed-out") one.state = { is: "signed-out" };
      one.problem = null;
      options.onAccount(origin, null);
    } else {
      const there = await look(origin, token.read);
      if (one.looks !== looks || !isKept(origin)) return;
      if (there.ok) found(origin, there.account);
      else {
        one.state = stateOf(there);
        const isOut = there.reason === "signed-out";
        one.problem = isOut ? null : { ...awayOf(there), since: one.problem?.since ?? isoNow() };
        // It lets nobody in any more: the person gives another.
        if (isOut) {
          token.forget();
          options.onAccount(origin, null);
        }
      }
    }
    one.failures = one.state.is === "in" ? 0 : one.failures + 1;
    one.busy = false;
    again(origin, one);
    onChange();
    if (hadProblem && one.state.is === "in") options.onBack?.(origin);
  }

  function again(origin: string, one: Watched): void {
    // Nothing to ask without a credential: a person gives the next one.
    if (!watching || one.paused !== null || one.state.is === "signed-out") return;
    const wait =
      one.state.is === "in"
        ? FINE_MS
        : Math.min(retryMs * 2 ** Math.min(one.failures - 1, 10), MAX_RETRY_MS);
    one.nextTry = now() + wait;
    one.timer = timers.setTimeout(() => void lookAt(origin), wait);
  }

  async function lookBusy(origin: string): Promise<void> {
    Object.assign(of(origin), { busy: true, paused: null });
    onChange();
    await lookAt(origin);
  }

  return {
    list: () =>
      store.servers.map(({ origin, projects, seen, label, pinned }) => {
        const { state, busy, problem, nextTry, paused } = of(origin);
        const link = {
          lastSeen: seen ?? null,
          problem,
          nextTry: problem === null || nextTry === null ? null : new Date(nextTry).toISOString(),
          paused,
        };
        return { origin, projects, state, busy, link, label, pinned };
      }),
    watch(on) {
      if (watching === on) return;
      watching = on;
      for (const { origin } of store.servers) {
        stop(of(origin));
        if (on && of(origin).paused === null) void lookAt(origin);
      }
    },
    async tryNow(origin) {
      if (isKept(origin)) await lookBusy(origin);
    },
    wake() {
      if (!watching) return;
      for (const { origin } of store.servers) {
        const { problem, paused } = of(origin);
        if (problem !== null && paused === null) void lookAt(origin);
      }
    },
    signedIn(origin, account) {
      const one = of(origin);
      one.looks++;
      stop(one);
      one.paused = null;
      found(origin, account);
      one.failures = 0;
      one.busy = false;
      again(origin, one);
      onChange();
    },
    pause(origin) {
      if (!isKept(origin)) return;
      const one = of(origin);
      one.looks++;
      stop(one);
      Object.assign(one, { busy: false, paused: one.paused ?? isoNow() });
      onChange();
    },
    seen(origin) {
      const server = store.servers.find((kept) => kept.origin === origin);
      if (server !== undefined) store.keep({ ...server, seen: isoNow() });
    },
    ended(origin) {
      const one = of(origin);
      one.looks++;
      stop(one);
      const state = { is: "signed-out", ended: true };
      Object.assign(one, { state, busy: false, problem: null, paused: null });
      options.onAccount(origin, null);
      onChange();
    },
    remove(origin) {
      const one = of(origin);
      one.looks++;
      stop(one);
      const gone = credentials.of(origin).forget();
      if (gone) {
        watched.delete(origin);
        store.remove(origin);
      } else {
        const state = { is: "signed-out" };
        Object.assign(one, { state, busy: false, problem: null, paused: null });
      }
      onChange();
      return gone;
    },
  };
}

function stateOf({
  reason,
  message,
}: Exclude<Awaited<ReturnType<typeof lookAtServer>>, { ok: true }>): ServerState {
  if (reason === "nothing") return { is: "away" };
  if (reason === "signed-out") return { is: "signed-out", ended: true };
  return { is: "refused", message };
}
