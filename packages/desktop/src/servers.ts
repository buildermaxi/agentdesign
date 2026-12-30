import type { Account, ServerEntry, ServerState } from "@opendesign/core";
import type { lookAtServer } from "@opendesign/server";
import type { Credentials } from "./credentials.ts";
import type { PlacesStore } from "./places-store.ts";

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
  /** Tests give a shorter one. */
  retryMs?: number;
};

/**
 * The servers of the Settings screen: what each answers, looked at while somebody sees it. A problem
 * goes away by itself once its cause did.
 */
export type Servers = {
  list(): ServerEntry[];
  /** Starts looking at them all, at once then from time to time, or stops. */
  watch(on: boolean): void;
  /** Looks at one now, because the person asks. */
  tryNow(origin: string): Promise<void>;
  /** Looks at one now if somebody sees them: something of it stopped answering. */
  lookSoon(origin: string): Promise<void>;
  /** The person signed in there: a new one is added to the list. */
  signedIn(origin: string, account: Account): void;
  /** Forgets a server and its token. False, the server still listed, when it stays on the disk. */
  remove(origin: string): boolean;
};

type Watched = {
  state: ServerState;
  busy: boolean;
  failures: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The last look: an earlier one that answers after it says nothing. */
  looks: number;
};

export function createServers(options: ServersOptions): Servers {
  const { store, credentials, look, onChange, retryMs = RETRY_MS } = options;
  const watched = new Map<string, Watched>();
  let watching = false;

  const of = (origin: string): Watched => {
    const there = watched.get(origin) ?? {
      state: { is: "unknown" },
      busy: false,
      failures: 0,
      timer: undefined,
      looks: 0,
    };
    watched.set(origin, there);
    return there;
  };
  const isKept = (origin: string) => store.servers.some((server) => server.origin === origin);

  function found(origin: string, account: Account): void {
    const { name, expiresAt: until, projects } = account;
    of(origin).state = { is: "in", name, until };
    store.keep({ origin, projects });
    options.onAccount(origin, account);
  }

  async function lookAt(origin: string): Promise<void> {
    const one = of(origin);
    clearTimeout(one.timer);
    const looks = ++one.looks;
    const token = credentials.of(origin);
    if (token.read() === null) {
      one.state = { is: "signed-out" };
      options.onAccount(origin, null);
    } else {
      const there = await look(origin, token.read);
      if (one.looks !== looks || !isKept(origin)) return;
      if (there.ok) found(origin, there.account);
      else one.state = stateOf(there);
      // It lets nobody in any more: the person gives another.
      if (!there.ok && there.reason === "signed-out") {
        token.forget();
        options.onAccount(origin, null);
      }
    }
    one.failures = one.state.is === "in" ? 0 : one.failures + 1;
    one.busy = false;
    again(origin, one);
    onChange();
  }

  function again(origin: string, one: Watched): void {
    // Nothing to ask without a credential: a person gives the next one.
    if (!watching || one.state.is === "signed-out") return;
    const wait =
      one.state.is === "in"
        ? FINE_MS
        : Math.min(retryMs * 2 ** Math.min(one.failures - 1, 10), MAX_RETRY_MS);
    one.timer = setTimeout(() => void lookAt(origin), wait);
  }

  async function lookBusy(origin: string): Promise<void> {
    of(origin).busy = true;
    onChange();
    await lookAt(origin);
  }

  return {
    list: () =>
      store.servers.map(({ origin, projects, label, pinned }) => {
        const { state, busy } = of(origin);
        return { origin, projects, state, busy, label, pinned };
      }),
    watch(on) {
      if (watching === on) return;
      watching = on;
      for (const { origin } of store.servers) {
        clearTimeout(of(origin).timer);
        if (on) void lookAt(origin);
      }
    },
    async tryNow(origin) {
      if (isKept(origin)) await lookBusy(origin);
    },
    async lookSoon(origin) {
      const one = of(origin);
      if (!watching || !isKept(origin) || one.busy) return;
      await lookAt(origin);
      // A server that ends may still have answered that.
      if (!watching || one.state.is !== "in") return;
      clearTimeout(one.timer);
      one.timer = setTimeout(() => void lookAt(origin), retryMs);
    },
    signedIn(origin, account) {
      const one = of(origin);
      one.looks++;
      clearTimeout(one.timer);
      found(origin, account);
      one.failures = 0;
      one.busy = false;
      again(origin, one);
      onChange();
    },
    remove(origin) {
      const one = of(origin);
      one.looks++;
      clearTimeout(one.timer);
      const gone = credentials.of(origin).forget();
      if (gone) {
        watched.delete(origin);
        store.remove(origin);
      } else Object.assign(one, { state: { is: "signed-out" }, busy: false });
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
  if (reason === "signed-out") return { is: "signed-out" };
  return { is: "refused", message };
}
