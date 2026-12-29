import type { Account, ServerEntry, ServerState } from "@opendesign/core";
import { type lookAtServer, readHeaders } from "@opendesign/server";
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
  /** The person signed in there: a new one is added to the list. */
  signedIn(origin: string, account: Account): void;
  /**
   * What to show Cloudflare Access; two empty texts forget it. Gives why it is refused: it is tried
   * first, and nothing is kept of one that does not pass. `undefined`: something else was given for
   * this server meanwhile, and nothing came of this.
   */
  setAccess(origin: string, id: string, secret: string): Promise<string | null | undefined>;
  /** Forgets a server and its secrets. False, the server still listed, when they stay on the disk. */
  remove(origin: string): boolean;
};

type Watched = {
  state: ServerState;
  busy: boolean;
  failures: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The last look: an earlier one that answers after it says nothing. */
  looks: number;
  /** The last thing given to show what is in front of it, or taken back. */
  accesses: number;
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
      accesses: 0,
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
      const one = of(origin);
      const accesses = ++one.accesses;
      if (id === "" && secret === "") {
        const gone = access.keepHeaders(null);
        options.onAccess(origin);
        await lookBusy(origin);
        if (one.accesses !== accesses) return undefined;
        return gone ? null : `The service token is still on the disk. ${CANNOT_WRITE}`;
      }
      const headers = readAccess(id, secret);
      if (typeof headers === "string") return headers;
      const tried = await look(origin, { token: access.token, headers: () => headers });
      if (!isKept(origin)) return "This server is no longer in the list.";
      if (one.accesses !== accesses) return undefined;
      if (!tried.ok && tried.reason === "elsewhere") return ACCESS_REFUSED;
      if (!tried.ok && (tried.reason === "nothing" || tried.reason === "other")) {
        return tried.message;
      }
      access.keepHeaders(headers);
      options.onAccess(origin);
      await lookBusy(origin);
      // Another one was given meanwhile: its answer is the one waited for.
      if (one.accesses !== accesses) return undefined;
      return null;
    },
    remove(origin) {
      const one = of(origin);
      one.looks++;
      one.accesses++;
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

/** The headers Cloudflare Access reads a service token from, or why what was typed is none. */
export function readAccess(id: string, secret: string): Readonly<Record<string, string>> | string {
  // One line each: a second would be another header.
  const plain = id !== "" && secret !== "" && !/[\r\n]/.test(id + secret);
  const read = readHeaders(`CF-Access-Client-Id: ${id}\nCF-Access-Client-Secret: ${secret}`);
  return read.ok && plain
    ? read.headers
    : "The client ID and the client secret are each one line of plain characters.";
}

/** What to do about a service token that did not pass. */
export const ACCESS_REFUSED =
  "Cloudflare Access did not let this app in with them. Check that the service token is allowed for this server, and has not ended.";

function stateOf({
  reason,
  message,
}: Exclude<Awaited<ReturnType<typeof lookAtServer>>, { ok: true }>): ServerState {
  if (reason === "nothing") return { is: "away" };
  if (reason === "signed-out") return { is: "signed-out" };
  return reason === "elsewhere" ? { is: "stopped" } : { is: "refused", message };
}
