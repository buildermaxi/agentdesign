import type { Account, ServerEntry, ServerState } from "@opendesign/core";
import { type lookAtServer, readHeaders } from "@opendesign/server";
import type { Credentials } from "./credentials.ts";
import type { PlacesStore } from "./places-store.ts";

/** Between two looks at a server that has a problem: longer each time, up to the most. */
const RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
/** Between two looks at one that has none. */
const FINE_MS = 60_000;

export type ServersOptions = {
  store: PlacesStore;
  credentials: Credentials;
  look: typeof lookAtServer;
  onChange(): void;
  /** What stands in front of the server of this origin was given something new. */
  onAccess(origin: string): void;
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
  /** The window signed in there. */
  signedIn(origin: string, account: Account): void;
  /**
   * What to show Cloudflare Access; two empty texts forget it. Gives why it is refused: it is tried
   * first, and nothing is kept of one that does not pass.
   */
  setAccess(origin: string, id: string, secret: string): Promise<string | null>;
  remove(origin: string): void;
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
  }

  async function lookAt(origin: string): Promise<void> {
    const one = of(origin);
    clearTimeout(one.timer);
    const looks = ++one.looks;
    const access = credentials.of(origin);
    if (access.token() === null) one.state = { is: "signed-out" };
    else {
      const there = await look(origin, access);
      if (one.looks !== looks || !isKept(origin)) return;
      if (there.ok) found(origin, there.account);
      else one.state = stateOf(there);
      // It lets nobody in any more: the person gives another.
      if (!there.ok && there.reason === "signed-out") access.tokens.forget();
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
      store.servers.map(({ origin, projects }) => {
        const { state, busy } = of(origin);
        return { origin, projects, state, busy, access: credentials.of(origin).passes };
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
    async setAccess(origin, id, secret) {
      if (!isKept(origin)) return "This server is no longer in the list.";
      const access = credentials.of(origin);
      if (id === "" && secret === "") {
        access.keepHeaders(null);
        options.onAccess(origin);
        await lookBusy(origin);
        return null;
      }
      const read = readHeaders(`CF-Access-Client-Id: ${id}\nCF-Access-Client-Secret: ${secret}`);
      if (!read.ok || id === "" || secret === "") {
        return "The client ID and the client secret are each one line of plain characters.";
      }
      const tried = await look(origin, { token: access.token, headers: () => read.headers });
      if (!isKept(origin)) return "This server is no longer in the list.";
      if (!tried.ok && tried.reason === "elsewhere") {
        return "Cloudflare Access did not let this app in with them. Check that the service token is allowed for this server, and has not ended.";
      }
      if (!tried.ok && (tried.reason === "nothing" || tried.reason === "other")) {
        return tried.message;
      }
      access.keepHeaders(read.headers);
      options.onAccess(origin);
      await lookBusy(origin);
      return null;
    },
    remove(origin) {
      const one = of(origin);
      one.looks++;
      clearTimeout(one.timer);
      watched.delete(origin);
      credentials.of(origin).forget();
      store.remove(origin);
      onChange();
    },
  };
}

function stateOf({
  reason,
  message,
}: Exclude<Awaited<ReturnType<typeof lookAtServer>>, { ok: true }>): ServerState {
  if (reason === "nothing") return { is: "away" };
  if (reason === "signed-out") return { is: "signed-out" };
  return reason === "elsewhere" ? { is: "stopped" } : { is: "refused", message };
}
