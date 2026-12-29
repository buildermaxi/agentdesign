import {
  type Account,
  type CodeAnswer,
  type GivenCode,
  MAX_SERVERS,
  type PlacesReport,
  type RemotePlace,
} from "@opendesign/core";
import {
  type createInvitationClient,
  type lookAtServer,
  remoteAddress,
  type RemoteAddress,
} from "@opendesign/server";
import type { Credentials } from "./credentials.ts";
import { createInvitations } from "./invitations.ts";
import type { PlacesStore } from "./places-store.ts";
import type { RemoteLink, RemoteLinkOptions } from "./remote-link.ts";
import type { ServerLink, ServerLinkOptions } from "./server-link.ts";
import { CANNOT_WRITE, createServers, type Servers } from "./servers.ts";

/** What the link of a place says, while the window is there. */
export type LinkEvents = Pick<
  ServerLinkOptions,
  "onReached" | "onChanged" | "onFailed" | "report" | "withdraw"
>;

export type PlacesOptions = {
  store: PlacesStore;
  credentials: Credentials;
  look: typeof lookAtServer;
  invitation: typeof createInvitationClient;
  /**
   * Where the window starts: a project of a server elsewhere, or why the one asked for is none;
   * `null` for this machine, on the server `join` names or one of its own.
   */
  first: RemoteAddress | string | null;
  /** The link of this machine. `join`: of the first start alone. */
  local(events: LinkEvents, first: boolean): ServerLink;
  remote(options: RemoteLinkOptions): RemoteLink;
  events: LinkEvents;
  /** Asks the person to sign in at `place`, or no longer does (`null`). */
  ask(place: string, asked: { message: string | null; busy: boolean } | null): void;
  onAccount(account: { name: string; project: string; writes: boolean }): void;
  /** Saves and closes all that is open, and ends or leaves the server. False: something stays. */
  leave(): Promise<boolean>;
  /** The window is in another place, where nothing is open: what was known of the former goes. */
  onArrived(): void;
  /** `report` gives another one. */
  onChange(): void;
};

/**
 * Where the window works, one place at a time, and the servers it may go to. Its link is another at
 * each place: what the former one still says is heard by nobody, and what was asked of it goes to
 * no other.
 */
export type Places = {
  readonly link: ServerLink;
  /** Why the server of the place cannot be used now. */
  readonly away: PlacesReport["away"];
  /** It is going to another. */
  readonly leaving: boolean;
  readonly servers: Servers;
  report(): PlacesReport;
  start(): Promise<void>;
  /** Goes to `at`, `null` for this machine. False: the window stays where it is, or it is there. */
  goTo(at: RemotePlace | null): Promise<boolean>;
  /** Looks at a server now, for the window too when it is on it. */
  tryNow(origin: string): Promise<void>;
  /** The machine slept: the window looks at its server again, wherever that is but here. */
  wake(): void;
  /** Signs in where the window is, with a code or a token. */
  signIn(typed: string): void;
  /** Says what a one-time code is for, or with `use`, signs in with it and keeps its server. */
  code(given: GivenCode, use: boolean): Promise<CodeAnswer>;
  /** Goes back to this machine, and forgets who the person is there. */
  signOut(): Promise<void>;
  /** Forgets a server, the window back on this machine first when it is there. */
  remove(origin: string): Promise<void>;
};

type Place = {
  at: RemotePlace | null;
  link: ServerLink;
  /** The same, on a server elsewhere. */
  remote: RemoteLink | null;
  away: PlacesReport["away"];
};

export function createPlaces(options: PlacesOptions): Places {
  const { store, credentials, events, onChange } = options;
  let leaving = false;
  const servers = createServers({
    store,
    credentials,
    look: options.look,
    onChange,
    onAccess(origin) {
      if (current.at?.origin === origin) current.remote?.tryNow();
    },
  });

  const invitations = createInvitations({
    credentials,
    client: options.invitation,
    isListed: (origin) => store.servers.some((server) => server.origin === origin),
    full: () =>
      store.servers.length < MAX_SERVERS
        ? null
        : `This app keeps ${MAX_SERVERS} servers at most: remove one first.`,
    onEntered(origin, account) {
      servers.signedIn(origin, account);
      // It may be waiting there for just that.
      if (current.at?.origin === origin) current.remote?.tryNow();
    },
  });
  /** Something is about to be kept: whether the system can is worth asking it. */
  let keeping = false;

  function placeOf(where: RemoteAddress | string | null, first: boolean): Place {
    /** Said to the window while it is there. */
    const here =
      <A extends unknown[]>(say: (...args: A) => void) =>
      (...args: A) => {
        if (current === place) say(...args);
      };
    const heard: LinkEvents = {
      onReached: here(events.onReached),
      onChanged: here(events.onChanged),
      onFailed: here(events.onFailed),
      report: here(events.report),
      withdraw: here(events.withdraw),
    };
    const place: Place =
      where === null
        ? { at: null, link: options.local(heard, first), remote: null, away: null }
        : elsewhere(where);
    return place;

    function elsewhere(address: RemoteAddress | string): Place {
      const isNone = typeof address === "string";
      const { headers, tokens } = credentials.of(isNone ? "" : address.origin);
      const remote = options.remote({
        address,
        headers,
        tokens,
        enter: (code) =>
          invitations.use({
            origin: isNone ? "" : address.origin,
            code,
            clientId: "",
            clientSecret: "",
          }),
        ask: here((asked) => options.ask(isNone ? address : address.place, asked)),
        onAccount: here(({ account, project, writes }: SignedIn) => {
          if (!isNone) servers.signedIn(address.origin, account);
          options.onAccount({ name: account.name, project, writes });
        }),
        onAway: here((away: Place["away"]) => {
          const before = place.away;
          place.away = away;
          if (before !== null) events.withdraw(before.message);
          if (away !== null) events.report(away.message);
          onChange();
        }),
        onReached: heard.onReached,
        onChanged: heard.onChanged,
      });
      const at = isNone ? null : { origin: address.origin, project: address.project };
      return { at, link: remote, remote, away: null };
    }
  }
  let current = placeOf(options.first, true);

  const isHere = (at: RemotePlace | null) =>
    at === null
      ? current.remote === null
      : current.at?.origin === at.origin && current.at.project === at.project;

  async function goTo(at: RemotePlace | null): Promise<boolean> {
    if (leaving || isHere(at) || (at !== null && !URL.canParse(at.origin))) return false;
    leaving = true;
    onChange();
    const left = await options.leave().finally(() => (leaving = false));
    if (left) {
      current.link.drop();
      current = placeOf(at && remoteAddress(at.origin, at.project), false);
      store.open(at);
      options.onArrived();
    }
    onChange();
    // Its own words say how it went.
    if (left) void current.link.start();
    return left;
  }

  return {
    get link() {
      return current.link;
    },
    get away() {
      return current.away;
    },
    get leaving() {
      return leaving;
    },
    servers,
    report() {
      const { at, away, link } = current;
      const list = servers.list();
      const project = list
        .find(({ origin }) => origin === at?.origin)
        ?.projects.find(({ id }) => id === at?.project);
      return {
        here: at && { ...at, name: project?.name ?? null },
        away,
        ends: link.now?.owned === true,
        leaving,
        // Asking the system may ask the person: not before there is something to keep.
        keeps: list.length === 0 && !keeping ? null : credentials.kept,
        servers: list,
      };
    },
    start: () => current.link.start(),
    goTo,
    async tryNow(origin) {
      if (current.at?.origin === origin) current.remote?.tryNow();
      await servers.tryNow(origin);
    },
    wake: () => current.remote?.wake(),
    signIn: (typed) => void current.remote?.signIn(typed),
    code(given, use) {
      if (!keeping) {
        keeping = true;
        onChange();
      }
      return use ? invitations.use(given) : invitations.look(given);
    },
    async signOut() {
      const { at } = current;
      if (at === null || !(await goTo(null))) return;
      if (!credentials.of(at.origin).tokens.forget()) {
        events.report(`Your access to ${hostOf(at.origin)} is still on the disk. ${CANNOT_WRITE}`);
      }
      await servers.tryNow(at.origin);
    },
    async remove(origin) {
      if (current.at?.origin === origin && !(await goTo(null))) return;
      if (servers.remove(origin)) return;
      events.report(
        `${hostOf(origin)} was not removed: what this app keeps to enter it is still on the disk. ` +
          CANNOT_WRITE,
      );
    },
  };
}

const hostOf = (origin: string) => new URL(origin).host;

type SignedIn = { account: Account; project: string; writes: boolean };
